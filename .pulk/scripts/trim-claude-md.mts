#!/usr/bin/env node
import { sharedTemplateBaseAgentsMdPath } from './paths/util.mts'
/**
 * @file Trim the CLAUDE.md pulk-canonical block under its byte cap by dropping
 *   the last `; `-clause of the fattest doc-linked bullet (its detail lives in
 *   the linked docs/pulk/agents.md page). Report-only by default; `--apply`
 *   writes.
 *   Operates on the live CLAUDE.md and, in the pulk, the template source.
 *   Deterministic. Backs the `claude-md-section-size-guard` remediation and the
 *   `pnpm run fix` auto-trim. Usage: node .pulk/scripts/trim-claude-md.mts #
 *   report what it would trim node .pulk/scripts/trim-claude-md.mts --apply #
 *   trim in place.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { getScriptLogger } from './process/script-output.mts'

import { REPO_ROOT } from './paths.mts'
import {
  applyClaudeMdTrim,
  pulkBlockBytes,
  pulkBlockCapFor,
  trimPulkBlockToFit,
} from './lib/claude-md-trim.mts'
import { isMainModule } from './process/is-main-module.mts'
import { runMain } from './process/main/run.mts'

import type { ScriptMeta } from './process/main/run.mts'

const logger = getScriptLogger()

/**
 * The CLAUDE.md files this repo owns: the live root file and, in the
 * pulk, the sync-source template copy.
 */
export function claudeMdFiles(repoRoot: string): string[] {
  return [
    path.join(repoRoot, 'AGENTS.md'),
    sharedTemplateBaseAgentsMdPath(repoRoot),
  ]
}

export function reportFile(file: string): boolean {
  if (!existsSync(file)) {
    return false
  }
  const content = readFileSync(file, 'utf8')
  const bytes = pulkBlockBytes(content)
  if (bytes === undefined) {
    return false
  }
  const rel = path.relative(REPO_ROOT, file)
  const cap = pulkBlockCapFor(content)
  if (bytes <= cap) {
    logger.log(`${rel}: pulk block ${bytes}/${cap} bytes (ok).`)
    return false
  }
  const { trims } = trimPulkBlockToFit(content, cap)
  logger.warn(
    `${rel}: pulk block ${bytes}/${cap} bytes — over by ${bytes - cap}; ` +
      `${trims.length} clause-trim(s) would fit it. Run ` +
      `\`node .pulk/scripts/trim-claude-md.mts --apply\`.`,
  )
  return true
}

export function main(): void {
  const files = claudeMdFiles(REPO_ROOT)
  if (process.argv.includes('--apply')) {
    const results = applyClaudeMdTrim(files)
    if (results.length === 0) {
      logger.log('trim-claude-md: nothing to trim (every block under cap).')
      return
    }
    for (let i = 0, { length } = results; i < length; i += 1) {
      const r = results[i]!
      const rel = path.relative(REPO_ROOT, r.file)
      if (r.normalized) {
        logger.info(
          `${rel}: normalized (non-lossy — trailing whitespace / blank-line runs)`,
        )
      }
      for (let j = 0, jl = r.trims.length; j < jl; j += 1) {
        logger.info(
          `${rel} L${r.trims[j]!.line + 1}: trimmed last clause of the fattest bullet`,
        )
      }
    }
    return
  }
  let anyOver = false
  for (let i = 0, { length } = files; i < length; i += 1) {
    if (reportFile(files[i]!)) {
      anyOver = true
    }
  }
  if (anyOver) {
    process.exitCode = 1
  }
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'trims the CLAUDE.md pulk-canonical block under its byte cap by dropping bullet clauses',
  help: `Usage: node .pulk/scripts/trim-claude-md.mts [flags]

  (no flags)  report what it would trim; exit 1 when a block is over cap
  --apply     trim in place`,
  json: 'result',
  intents: ['trim claude md'],
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

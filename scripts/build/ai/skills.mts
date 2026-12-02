#!/usr/bin/env node
/**
 * @file Bundle `@pulk/ai` skill scripts into self-contained `.mjs` files under
 *   `packages/ai/dist/skills/pulk/`, inlining `.pulk/scripts/*` and
 *   `shared/scripts/*` dependencies at build time.
 */

import { existsSync, readdirSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import path from 'node:path'
import { rolldown } from 'rolldown'

import { REPO_ROOT } from '../../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../../.pulk/scripts/process/main/run.mts'
import {
  getScriptArgs,
  getScriptLogger,
} from '../../../.pulk/scripts/process/script-output.mts'

const SKILLS_REL_ROOT = 'packages/ai/catalog/skills/pulk'
const SKIP_DIRS = new Set(['shared', 'node_modules', 'dist'])
const TEST_OR_DECL_RE = /\.(?:test|spec|d)\.mts$/u
const NODE_BUILTINS = new Set(
  builtinModules.flatMap(specifier => [specifier, `node:${specifier}`]),
)

const logger = getScriptLogger()

function walkSkillScripts(
  dirAbs: string,
  relBase: string,
  out: string[],
): void {
  const entries = readdirSync(dirAbs, { withFileTypes: true }).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (let i = 0, { length } = entries; i < length; i += 1) {
    const entry = entries[i]!
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue
      }
      walkSkillScripts(path.join(dirAbs, entry.name), rel, out)
      continue
    }
    if (
      entry.isFile() &&
      entry.name.endsWith('.mts') &&
      !TEST_OR_DECL_RE.test(entry.name)
    ) {
      out.push(rel)
    }
  }
}

export function discoverSkillScripts(repoRoot: string = REPO_ROOT): string[] {
  const rootAbs = path.join(repoRoot, SKILLS_REL_ROOT)
  if (!existsSync(rootAbs)) {
    return []
  }
  const results: string[] = []
  walkSkillScripts(rootAbs, '', results)
  return results
}

export async function buildAiSkills(options?: {
  readonly repoRoot?: string | undefined
  readonly outDir?: string | undefined
  readonly only?: readonly string[] | undefined
}): Promise<{ readonly built: readonly string[] }> {
  const repoRoot = options?.repoRoot ?? REPO_ROOT
  const outDir =
    options?.outDir ?? path.join(repoRoot, 'packages/ai/dist/skills/pulk')
  const discovered = discoverSkillScripts(repoRoot)
  const selected =
    options?.only && options.only.length > 0
      ? discovered.filter(rel => options.only!.includes(rel))
      : discovered

  const built: string[] = []
  for (let i = 0, { length } = selected; i < length; i += 1) {
    const rel = selected[i]!
    const inputAbs = path.join(repoRoot, SKILLS_REL_ROOT, rel)
    const outRel = rel.replace(/\.mts$/u, '.mjs')
    const outAbs = path.join(outDir, outRel)

    const bundle = await rolldown({
      input: inputAbs,
      platform: 'node',
      external: id =>
        NODE_BUILTINS.has(id) ||
        id.endsWith('.node') ||
        id.startsWith('@napi-rs/') ||
        id.startsWith('@resvg/'),
    })
    let code: string
    let imports: readonly string[] = []
    try {
      const { output } = await bundle.generate({
        charset: 'ascii',
        comments: {
          annotation: true,
          jsdoc: false,
          legal: true,
        },
        format: 'esm',
        codeSplitting: false,
        sourcemap: false,
        minify: false,
      })
      const chunk = output[0]
      code = chunk?.type === 'chunk' ? chunk.code : ''
      imports = chunk?.type === 'chunk' ? chunk.imports : []
    } finally {
      await bundle.close()
    }

    if (imports.some(spec => spec.includes('.pulk/scripts/'))) {
      throw new Error(
        `Built skill ${outRel} still references .pulk/scripts/ at runtime.`,
      )
    }

    await mkdir(path.dirname(outAbs), { recursive: true })
    await writeFile(outAbs, code, 'utf8')
    built.push(outRel)
  }

  return { built }
}

async function main(): Promise<number> {
  const args = getScriptArgs()
  const only: string[] = []
  for (let i = 0, { length } = args; i < length; i += 1) {
    if (args[i] === '--only' && args[i + 1]) {
      only.push(args[i + 1]!)
      i += 1
    }
  }
  const { built } = await buildAiSkills({
    only: only.length > 0 ? only : undefined,
  })
  logger.info(`Built ${built.length} self-contained @pulk/ai skill script(s).`)
  return 0
}

const SCRIPT_META: ScriptMeta = {
  describe: 'Bundle @pulk/ai skill scripts into self-contained .mjs files',
  help: 'Usage: node scripts/build/ai/skills.mts [--only <rel>]',
  intents: ['build self-contained ai skill scripts'],
  json: 'none',
  mutates: true,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  void runMain(() => main(), SCRIPT_META)
}

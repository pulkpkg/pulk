#!/usr/bin/env node
/**
 * @file Enforce machine-readable lock-step integrity under `.pulk/canon.json`
 *   and `.pulk/canon/*.json`: valid JSON structure, valid row statuses, and
 *   rejection of reintroduced `category: "rejected"` entries (must stay
 *   `status: "opt-out"`).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'

export interface CanonViolation {
  file: string
  rule:
    | 'invalid-canon-json'
    | 'invalid-canon-status'
    | 'rejected-row-reintroduced'
    | 'canon-mirror-drift'
    | 'canon-mirror-missing'
  target?: string
  message: string
}

export interface CanonMirrorPair {
  readonly source: string
  readonly target: string
}

export const BUILTIN_CANON_MIRRORS: readonly CanonMirrorPair[] = [
  {
    source: '.github/workflows/node-security-bot.yml',
    target: 'packages/ship/github/workflows/node-security-bot.yml',
  },
]

export interface CanonCheckSummary {
  ok: boolean
  checkedFiles: number
  checkedRows: number
  violations: CanonViolation[]
}

const VALID_CANON_STATUSES = new Set([
  'implemented',
  'planned',
  'in-progress',
  'partial',
  'opt-out',
  'deferred',
  'not-applicable',
  'gap',
  'diverged',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function extractRows(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) {
    return parsed
  }
  if (!isRecord(parsed)) {
    return null
  }
  for (const key of ['entries', 'rows', 'items', 'features']) {
    if (Array.isArray(parsed[key])) {
      return parsed[key] as unknown[]
    }
  }
  return []
}

export function validateCanonText(
  relPath: string,
  rawText: string,
): { checkedRows: number; violations: CanonViolation[] } {
  const violations: CanonViolation[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    violations.push({
      file: relPath,
      rule: 'invalid-canon-json',
      message: `Invalid JSON in "${relPath}": ${String(error)}`,
    })
    return { checkedRows: 0, violations }
  }

  const rows = extractRows(parsed)
  if (rows === null) {
    violations.push({
      file: relPath,
      rule: 'invalid-canon-json',
      message: `Canon file "${relPath}" must be a JSON object or array of entries.`,
    })
    return { checkedRows: 0, violations }
  }

  let checkedRows = 0
  for (let index = 0, { length } = rows; index < length; index += 1) {
    const row = rows[index]
    if (!isRecord(row)) {
      continue
    }
    checkedRows += 1
    const id =
      typeof row['id'] === 'string'
        ? row['id']
        : typeof row['name'] === 'string'
          ? row['name']
          : `row[${index}]`
    const status = typeof row['status'] === 'string' ? row['status'] : ''
    const category = typeof row['category'] === 'string' ? row['category'] : ''

    if (status && !VALID_CANON_STATUSES.has(status)) {
      violations.push({
        file: relPath,
        rule: 'invalid-canon-status',
        target: id,
        message: `Canon entry "${id}" has unknown status "${status}".`,
      })
    }
    if (category === 'rejected' && status !== 'opt-out') {
      violations.push({
        file: relPath,
        rule: 'rejected-row-reintroduced',
        target: id,
        message: `Rejected canon entry "${id}" must keep status "opt-out" (saw "${status || '(missing)'}").`,
      })
    }
  }

  return { checkedRows, violations }
}

export function checkCanon(rootDir = REPO_ROOT): CanonCheckSummary {
  const candidates: string[] = []
  for (const singleRel of ['.pulk/canon.json']) {
    if (existsSync(path.resolve(rootDir, singleRel))) {
      candidates.push(singleRel)
    }
  }
  for (const dirRel of ['.pulk/canon']) {
    const absDir = path.resolve(rootDir, dirRel)
    if (existsSync(absDir)) {
      for (const entry of readdirSync(absDir).toSorted()) {
        if (entry.endsWith('.json')) {
          candidates.push(`${dirRel}/${entry}`)
        }
      }
    }
  }

  const violations: CanonViolation[] = []
  let checkedRows = 0
  const mirrorPairs: CanonMirrorPair[] = [...BUILTIN_CANON_MIRRORS]
  for (const relPath of candidates) {
    const rawText = readFileSync(path.resolve(rootDir, relPath), 'utf8')
    const res = validateCanonText(relPath, rawText)
    checkedRows += res.checkedRows
    violations.push(...res.violations)
    try {
      const parsed = JSON.parse(rawText) as { mirrors?: unknown }
      if (Array.isArray(parsed?.mirrors)) {
        for (const entry of parsed.mirrors) {
          if (
            isRecord(entry) &&
            typeof entry['source'] === 'string' &&
            typeof entry['target'] === 'string'
          ) {
            mirrorPairs.push({
              source: entry['source'],
              target: entry['target'],
            })
          }
        }
      }
    } catch {
      // Invalid JSON already reported by validateCanonText.
    }
  }

  let checkedMirrors = 0
  for (const pair of mirrorPairs) {
    const srcAbs = path.resolve(rootDir, pair.source)
    const dstAbs = path.resolve(rootDir, pair.target)
    const srcExists = existsSync(srcAbs)
    const dstExists = existsSync(dstAbs)
    if (!srcExists && !dstExists) {
      continue
    }
    checkedMirrors += 1
    if (!srcExists || !dstExists) {
      violations.push({
        file: pair.target,
        rule: 'canon-mirror-missing',
        target: pair.source,
        message: `Canon mirror pair incomplete: "${pair.source}" (${srcExists ? 'present' : 'missing'}) vs "${pair.target}" (${dstExists ? 'present' : 'missing'}).`,
      })
      continue
    }
    const srcText = readFileSync(srcAbs, 'utf8')
    const dstText = readFileSync(dstAbs, 'utf8')
    if (srcText !== dstText) {
      violations.push({
        file: pair.target,
        rule: 'canon-mirror-drift',
        target: pair.source,
        message: `Canon mirror drift between "${pair.source}" and "${pair.target}"; sync both files to be byte-identical.`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: candidates.length + checkedMirrors,
    checkedRows,
    violations: violations.map(v => ({
      fixCommand: 'node .pulk/scripts/canon.mts',
      ...v,
    })),
  }
}

export function runCheckCanonCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkCanon(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Canon check passed (${summary.checkedFiles} file(s), ${summary.checkedRows} row(s) verified).`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Validate .pulk/canon.json and .pulk/canon/*.json schema, statuses, and rejected opt-out invariants',
  help: 'Usage: node check-canon.mts [--json]',
  json: 'native',
  intents: ['check canon', 'validate canon'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckCanonCli, meta)
}

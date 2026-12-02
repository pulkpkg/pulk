#!/usr/bin/env node
/**
 * @file Enforce Pulk weekly upstream watch hygiene under codify: keep
 *   `backlog.json` and `budget.json` under `data/upstream/` (never `.config/`),
 *   validate `.config/upstream.json`, `data/upstream/backlog.json`, and
 *   `data/upstream/budget.json` schemas, and fail when untried perf counts
 *   exceed the ratcheted `data/upstream/budget.json` ceiling.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { getGitTrackedFiles, toPosix } from '../shared.mts'

export const DEFAULT_UPSTREAM_CONFIG_REL = '.config/upstream.json'
export const DEFAULT_UPSTREAM_BACKLOG_REL = 'data/upstream/backlog.json'
export const DEFAULT_UPSTREAM_BUDGET_REL = 'data/upstream/budget.json'

export type UpstreamCheckRule =
  | 'misplaced-upstream-data'
  | 'invalid-upstream-config'
  | 'invalid-upstream-backlog'
  | 'invalid-upstream-budget'
  | 'upstream-budget-exceeded'

export interface UpstreamViolation {
  file: string
  rule: UpstreamCheckRule
  message: string
  fixCommand?: string
}

export interface UpstreamCheckSummary {
  ok: boolean
  checkedFiles: number
  violations: UpstreamViolation[]
}

const UPSTREAM_STATUS_SET = new Set([
  'untried',
  'adopted',
  'adapted',
  'beaten',
  'rejected',
  'not-applicable',
])
const UPSTREAM_LENS_SET = new Set(['perf', 'features', 'issues'])
const UPSTREAM_TIER_SET = new Set(['P0', 'P1', 'P2', 'P3'])

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function tierForScore(score: number): string {
  if (score >= 82) {
    return 'P0'
  }
  if (score >= 68) {
    return 'P1'
  }
  if (score >= 50) {
    return 'P2'
  }
  return 'P3'
}

function validateConfigSources(
  relPath: string,
  sources: unknown,
  violations: UpstreamViolation[],
): void {
  if (!Array.isArray(sources)) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-config',
      message: `Config "${relPath}" must define a "sources" array.`,
    })
    return
  }
  for (const src of sources) {
    if (
      !isObj(src) ||
      typeof src['key'] !== 'string' ||
      !src['key'].trim() ||
      typeof src['repo'] !== 'string' ||
      !/^[^/\s]+\/[^/\s]+$/u.test(src['repo'])
    ) {
      violations.push({
        file: relPath,
        rule: 'invalid-upstream-config',
        message: `Config "${relPath}" has an invalid source entry (expected key and owner/repo).`,
      })
    }
  }
}

function validateConfigRouting(
  relPath: string,
  routing: unknown,
  violations: UpstreamViolation[],
): void {
  if (!Array.isArray(routing)) {
    return
  }
  for (const rule of routing) {
    if (!isObj(rule) || typeof rule['pattern'] !== 'string') {
      violations.push({
        file: relPath,
        rule: 'invalid-upstream-config',
        message: `Config "${relPath}" routing rule must include a string pattern.`,
      })
      continue
    }
    try {
      if (!rule['pattern'].trim()) {
        violations.push({
          file: relPath,
          rule: 'invalid-upstream-config',
          message: `Config "${relPath}" routing pattern must be non-empty.`,
        })
        continue
      }
      RegExp(rule['pattern'], 'iu')
    } catch (error) {
      violations.push({
        file: relPath,
        rule: 'invalid-upstream-config',
        message: `Config "${relPath}" has invalid routing regex "${rule['pattern']}": ${String(error)}`,
      })
    }
  }
}

export function validateUpstreamConfigText(
  relPath: string,
  rawText: string,
): {
  violations: UpstreamViolation[]
  backlogPath: string
  budgetPath: string
} {
  const violations: UpstreamViolation[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-config',
      message: `Invalid JSON in "${relPath}": ${String(error)}`,
    })
    return {
      violations,
      backlogPath: DEFAULT_UPSTREAM_BACKLOG_REL,
      budgetPath: DEFAULT_UPSTREAM_BUDGET_REL,
    }
  }
  if (!isObj(parsed) || parsed['schemaVersion'] !== 1) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-config',
      message: `Config "${relPath}" must be an object with schemaVersion: 1.`,
    })
    return {
      violations,
      backlogPath: DEFAULT_UPSTREAM_BACKLOG_REL,
      budgetPath: DEFAULT_UPSTREAM_BUDGET_REL,
    }
  }
  if (parsed['cadence'] !== undefined && parsed['cadence'] !== 'weekly') {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-config',
      message: `Config "${relPath}" cadence must be "weekly".`,
    })
  }
  if (
    parsed['defaultWindowDays'] !== undefined &&
    (typeof parsed['defaultWindowDays'] !== 'number' ||
      !Number.isInteger(parsed['defaultWindowDays']) ||
      parsed['defaultWindowDays'] <= 0)
  ) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-config',
      message: `Config "${relPath}" defaultWindowDays must be a positive integer.`,
    })
  }
  validateConfigSources(relPath, parsed['sources'], violations)
  validateConfigRouting(relPath, parsed['routing'], violations)
  const backlogPath =
    typeof parsed['backlogPath'] === 'string' && parsed['backlogPath'].trim()
      ? toPosix(parsed['backlogPath'])
      : DEFAULT_UPSTREAM_BACKLOG_REL
  const budgetPath =
    typeof parsed['budgetPath'] === 'string' && parsed['budgetPath'].trim()
      ? toPosix(parsed['budgetPath'])
      : DEFAULT_UPSTREAM_BUDGET_REL
  return { violations, backlogPath, budgetPath }
}

function tallyUntriedPerf(
  status: string,
  tier: string,
  lenses: readonly unknown[],
  untriedPerf: { p0: number; p1: number; p2: number; total: number },
): void {
  if (status !== 'untried' || !lenses.includes('perf')) {
    return
  }
  untriedPerf.total += 1
  if (tier === 'P0') {
    untriedPerf.p0 += 1
  } else if (tier === 'P1') {
    untriedPerf.p1 += 1
  } else if (tier === 'P2') {
    untriedPerf.p2 += 1
  }
}

function validateBacklogStatusAndLenses(
  relPath: string,
  id: string,
  status: string,
  lenses: readonly unknown[],
  violations: UpstreamViolation[],
): void {
  if (
    !UPSTREAM_STATUS_SET.has(status) ||
    lenses.length === 0 ||
    lenses.some(l => !UPSTREAM_LENS_SET.has(String(l)))
  ) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-backlog',
      message: `Backlog "${relPath}" item "${id}" has invalid status or lenses.`,
    })
  }
}

function validateBacklogEntry(
  relPath: string,
  rawItem: Record<string, unknown>,
  seenIds: Set<string>,
  prevScore: number,
  violations: UpstreamViolation[],
  untriedPerf: { p0: number; p1: number; p2: number; total: number },
): number {
  const id = String(rawItem['id'] ?? '')
  const repo = String(rawItem['repo'] ?? '')
  const num = Number(rawItem['number'])
  if (id !== `${repo}#${num}` || seenIds.has(id)) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-backlog',
      message: `Backlog "${relPath}" has invalid or duplicate item id "${id}".`,
    })
  }
  seenIds.add(id)
  const score = Number(rawItem['rankScore'])
  const tier = String(rawItem['tier'] ?? '')
  const status = String(rawItem['status'] ?? '')
  const lenses = Array.isArray(rawItem['lenses']) ? rawItem['lenses'] : []
  if (
    !Number.isFinite(score) ||
    score < 0 ||
    score > 100 ||
    !UPSTREAM_TIER_SET.has(tier) ||
    tier !== tierForScore(score)
  ) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-backlog',
      message: `Backlog "${relPath}" item "${id}" has invalid rankScore/tier (${String(score)}/${tier}).`,
    })
  }
  if (score > prevScore) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-backlog',
      message: `Backlog "${relPath}" is not sorted by rankScore descending at "${id}".`,
    })
  }
  validateBacklogStatusAndLenses(relPath, id, status, lenses, violations)
  tallyUntriedPerf(status, tier, lenses, untriedPerf)
  return score
}

export function validateUpstreamBacklogText(
  relPath: string,
  rawText: string,
): {
  violations: UpstreamViolation[]
  untriedPerf: { p0: number; p1: number; p2: number; total: number }
} {
  const violations: UpstreamViolation[] = []
  const untriedPerf = { p0: 0, p1: 0, p2: 0, total: 0 }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-backlog',
      message: `Invalid JSON in "${relPath}": ${String(error)}`,
    })
    return { violations, untriedPerf }
  }
  if (
    !isObj(parsed) ||
    parsed['schemaVersion'] !== 1 ||
    !Array.isArray(parsed['items'])
  ) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-backlog',
      message: `Backlog "${relPath}" must be an object with schemaVersion: 1 and an "items" array.`,
    })
    return { violations, untriedPerf }
  }
  const seenIds = new Set<string>()
  let prevScore = Number.POSITIVE_INFINITY
  for (const rawItem of parsed['items']) {
    if (!isObj(rawItem)) {
      violations.push({
        file: relPath,
        rule: 'invalid-upstream-backlog',
        message: `Backlog "${relPath}" contains a non-object item.`,
      })
      continue
    }
    prevScore = validateBacklogEntry(
      relPath,
      rawItem,
      seenIds,
      prevScore,
      violations,
      untriedPerf,
    )
  }
  return { violations, untriedPerf }
}

export function validateUpstreamBudgetText(
  relPath: string,
  rawText: string,
  untriedPerf?: { p0: number; p1: number; p2: number; total: number },
): UpstreamViolation[] {
  const violations: UpstreamViolation[] = []
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-budget',
      message: `Invalid JSON in "${relPath}": ${String(error)}`,
    })
    return violations
  }
  if (!isObj(parsed) || parsed['schemaVersion'] !== 1) {
    violations.push({
      file: relPath,
      rule: 'invalid-upstream-budget',
      message: `Budget "${relPath}" must be an object with schemaVersion: 1.`,
    })
    return violations
  }
  const fields = [
    ['maxUntriedPerfP0', untriedPerf?.p0, 'Untried P0 perf'],
    ['maxUntriedPerfP1', untriedPerf?.p1, 'Untried P1 perf'],
    ['maxUntriedPerfP2', untriedPerf?.p2, 'Untried P2 perf'],
    ['maxUntriedPerfTotal', untriedPerf?.total, 'Untried perf total'],
  ] as const
  for (const [key, actual, label] of fields) {
    const val = parsed[key]
    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0) {
      violations.push({
        file: relPath,
        rule: 'invalid-upstream-budget',
        message: `Budget "${relPath}" field "${key}" must be a non-negative integer.`,
      })
    } else if (actual !== undefined && actual > val) {
      violations.push({
        file: relPath,
        rule: 'upstream-budget-exceeded',
        message: `${label} (${actual}) exceeds "${relPath}" ceiling (${val}).`,
      })
    }
  }
  return violations
}

export function checkUpstream(rootDir = REPO_ROOT): UpstreamCheckSummary {
  const violations: UpstreamViolation[] = []
  let checkedFiles = 0
  const tracked = getGitTrackedFiles(rootDir) ?? []
  for (const rel of tracked) {
    const posix = toPosix(rel)
    if (
      posix.startsWith('.config/upstream/') &&
      (posix.endsWith('/backlog.json') || posix.endsWith('/budget.json'))
    ) {
      violations.push({
        file: posix,
        rule: 'misplaced-upstream-data',
        message: `Move upstream data "${posix}" out of .config/ into data/upstream/.`,
      })
    }
  }
  let backlogRel = DEFAULT_UPSTREAM_BACKLOG_REL
  let budgetRel = DEFAULT_UPSTREAM_BUDGET_REL
  const cfgAbs = path.resolve(rootDir, DEFAULT_UPSTREAM_CONFIG_REL)
  if (existsSync(cfgAbs)) {
    checkedFiles += 1
    const cfgRes = validateUpstreamConfigText(
      DEFAULT_UPSTREAM_CONFIG_REL,
      readFileSync(cfgAbs, 'utf8'),
    )
    violations.push(...cfgRes.violations)
    backlogRel = cfgRes.backlogPath
    budgetRel = cfgRes.budgetPath
  }
  let untriedPerf:
    | { p0: number; p1: number; p2: number; total: number }
    | undefined
  const backlogAbs = path.resolve(rootDir, backlogRel)
  if (existsSync(backlogAbs)) {
    checkedFiles += 1
    const backlogRes = validateUpstreamBacklogText(
      backlogRel,
      readFileSync(backlogAbs, 'utf8'),
    )
    violations.push(...backlogRes.violations)
    untriedPerf = backlogRes.untriedPerf
  }
  const budgetAbs = path.resolve(rootDir, budgetRel)
  if (existsSync(budgetAbs)) {
    checkedFiles += 1
    violations.push(
      ...validateUpstreamBudgetText(
        budgetRel,
        readFileSync(budgetAbs, 'utf8'),
        untriedPerf,
      ),
    )
  }
  return {
    ok: violations.length === 0,
    checkedFiles,
    violations: violations.map(v => ({
      fixCommand: 'node packages/check/codify/checks/upstream.mts --json',
      ...v,
    })),
  }
}

export function runCheckUpstreamCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkUpstream(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Upstream codify check passed (${summary.checkedFiles} file(s) verified).`,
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
    'Validate .config/upstream.json, data/upstream/backlog.json, and data/upstream/budget.json placement, schema, and floor ceilings',
  help: 'Usage: node check-upstream.mts [--json]',
  json: 'native',
  intents: ['check upstream watch codify', 'validate upstream backlog and floor budget'],
  mutates: false,
}

export function maybeRunMain(moduleUrl: string = import.meta.url, runner: typeof runMain = runMain): boolean {
  if (!isMainModule(moduleUrl)) return false
  runner(runCheckUpstreamCli, meta)
  return true
}

maybeRunMain()

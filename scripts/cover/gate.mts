#!/usr/bin/env node
/**
 * @file Run all repository Node coverage lanes and badge verification in one
 *   unified gate, failing if any lane exits non-zero or drops below 99% lines.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { REPO_ROOT } from '../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import {
  isJsonRequested,
  runMain,
} from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'
import { getScriptArgs } from '../../.pulk/scripts/process/script-output.mts'
import {
  defaultCoverConcurrency,
  runCommandAsync,
  runWithConcurrency,
} from './badges-planner.mts'
import type { AsyncCommandRunner } from './badges-planner.mts'
import { MIN_COVERAGE_PCT, parseAllFilesLineCoverage } from './badges.mts'

export interface CoverGateLane {
  readonly name: string
  readonly script: string
  readonly args: readonly string[]
}

export interface CoverGateLaneResult {
  readonly name: string
  readonly script: string
  readonly ok: boolean
  readonly status: number
  readonly pct?: number | undefined
  readonly planned?: boolean | undefined
  readonly detail?: string | undefined
  readonly output?: string | undefined
}

export interface CoverGateReport {
  readonly ok: boolean
  readonly minCoveragePct: number
  readonly results: CoverGateLaneResult[]
}

export const COVER_GATE_LANES: readonly CoverGateLane[] = Object.freeze([
  { name: 'audit', script: 'scripts/cover/audit.mts', args: [] },
  { name: 'bin', script: 'scripts/cover/bin.mts', args: [] },
  { name: 'domains', script: 'scripts/cover/domains.mts', args: [] },
  { name: 'hooks', script: 'scripts/cover/hooks.mts', args: [] },
  { name: 'inlinables', script: 'scripts/cover/inlinables.mts', args: [] },
  {
    name: 'oxlint-plugins',
    script: 'scripts/cover/oxlint-plugins.mts',
    args: [],
  },
  { name: 'prim', script: 'scripts/cover/prim.mts', args: [] },
  {
    name: 'rolldown-plugins',
    script: 'scripts/cover/rolldown-plugins.mts',
    args: [],
  },
  { name: 'scanners', script: 'scripts/cover/scanners.mts', args: [] },
  {
    name: 'scripts-floor',
    script: 'scripts/cover/scripts-floor.mts',
    args: [],
  },
  { name: 'setup', script: 'scripts/cover/setup.mts', args: [] },
  { name: 'badges', script: 'scripts/cover/badges.mts', args: ['--check'] },
])

function evaluateLaneOutcome(
  lane: CoverGateLane,
  res: {
    status: number | null
    stdout?: string | Buffer | null | undefined
    stderr?: string | Buffer | null | undefined
    error?: Error | undefined
  },
): CoverGateLaneResult {
  const status = res.status ?? 1
  const combined = `${String(res.stdout ?? '')}\n${String(res.stderr ?? '')}`
  const pct = parseAllFilesLineCoverage(combined)
  const belowFloor =
    lane.name !== 'badges' && pct !== undefined && pct < MIN_COVERAGE_PCT
  const ok = status === 0 && !belowFloor
  let detail: string | undefined
  if (belowFloor) {
    detail = `line coverage ${pct}% is below ${MIN_COVERAGE_PCT}%`
  } else if (status !== 0) {
    detail = res.error?.message ?? `exited with status ${String(status)}`
  }
  const trimmedOutput = ok ? '' : combined.trim().slice(-4000)
  return {
    name: lane.name,
    script: lane.script,
    ok,
    status,
    ...(pct !== undefined ? { pct } : {}),
    ...(detail !== undefined ? { detail } : {}),
    ...(trimmedOutput ? { output: trimmedOutput } : {}),
  }
}

export function runCoverGate(options?: {
  repoRoot?: string | undefined
  dryRun?: boolean | undefined
  spawn?: typeof spawnSync | undefined
}): CoverGateReport {
  const repoRoot = options?.repoRoot ?? REPO_ROOT
  const dryRun = options?.dryRun ?? false
  const spawn = options?.spawn ?? spawnSync
  const results: CoverGateLaneResult[] = []

  for (let i = 0, { length } = COVER_GATE_LANES; i < length; i += 1) {
    const lane = COVER_GATE_LANES[i]!
    if (dryRun) {
      results.push({
        name: lane.name,
        script: lane.script,
        ok: true,
        status: 0,
        planned: true,
      })
      continue
    }
    const res = spawn(process.execPath, [lane.script, ...lane.args], {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    })
    results.push(evaluateLaneOutcome(lane, res))
  }

  return {
    ok: results.every(result => result.ok),
    minCoveragePct: MIN_COVERAGE_PCT,
    results,
  }
}

const PHASE1_PRIORITY_ORDER: readonly string[] = Object.freeze([
  'setup',
  'hooks',
  'oxlint-plugins',
  'audit',
])

const PHASE2_EXCLUSIVE_LANES: ReadonlySet<string> = new Set([
  'scripts-floor',
  'badges',
])

function phase1PriorityRank(laneName: string): number {
  const rank = PHASE1_PRIORITY_ORDER.indexOf(laneName)
  return rank === -1 ? PHASE1_PRIORITY_ORDER.length : rank
}

export async function runCoverGateAsync(options?: {
  repoRoot?: string | undefined
  dryRun?: boolean | undefined
  concurrency?: number | undefined
  runner?: AsyncCommandRunner | undefined
}): Promise<CoverGateReport> {
  const repoRoot = options?.repoRoot ?? REPO_ROOT
  const dryRun = options?.dryRun ?? false
  if (dryRun) {
    return runCoverGate({ repoRoot, dryRun: true })
  }
  const runner = options?.runner ?? runCommandAsync
  const concurrency = options?.concurrency ?? defaultCoverConcurrency()
  const focusedLanes: Array<{ lane: CoverGateLane; index: number }> = []
  const exclusiveLanes: Array<{ lane: CoverGateLane; index: number }> = []
  for (let i = 0, { length } = COVER_GATE_LANES; i < length; i += 1) {
    const entry = { lane: COVER_GATE_LANES[i]!, index: i }
    if (PHASE2_EXCLUSIVE_LANES.has(entry.lane.name)) {
      exclusiveLanes.push(entry)
    } else {
      focusedLanes.push(entry)
    }
  }
  // Schedule heavy focused lanes first (LPT) so slow suites such as `setup`
  // overlap with lighter lanes instead of creating a tail before phase 2.
  const orderedFocusedLanes = focusedLanes.toSorted((a, b) => {
    const rankDiff =
      phase1PriorityRank(a.lane.name) - phase1PriorityRank(b.lane.name)
    return rankDiff !== 0 ? rankDiff : a.index - b.index
  })
  const results = Array.from<CoverGateLaneResult>({
    length: COVER_GATE_LANES.length,
  })
  const runLane = async ({
    lane,
    index,
  }: {
    lane: CoverGateLane
    index: number
  }): Promise<void> => {
    const res = await runner(process.execPath, [lane.script, ...lane.args], {
      cwd: repoRoot,
      maxBuffer: 32 * 1024 * 1024,
    })
    results[index] = evaluateLaneOutcome(lane, res)
  }
  // Phase 1: run focused lanes with bounded concurrency.
  await runWithConcurrency(orderedFocusedLanes, concurrency, runLane)
  // Phase 2: run exclusive lanes (`scripts-floor`, which spans all of
  // `test/scripts/**` including `setup`/`audit`/`dist`, and `badges`, which
  // manages its own bounded concurrency pool) sequentially after Phase 1.
  for (let i = 0, { length } = exclusiveLanes; i < length; i += 1) {
    await runLane(exclusiveLanes[i]!)
  }
  return {
    ok: results.every(result => result.ok),
    minCoveragePct: MIN_COVERAGE_PCT,
    results,
  }
}

export async function main(options?: {
  readonly argv?: readonly string[] | undefined
  readonly repoRoot?: string | undefined
  readonly concurrency?: number | undefined
  readonly runner?: AsyncCommandRunner | undefined
}): Promise<number> {
  const rawArgv = options?.argv ?? process.argv.slice(2)
  const args = getScriptArgs({ argv: rawArgv })
  const dryRun = args.includes('--dry-run')
  const json = isJsonRequested(rawArgv)
  const report = await runCoverGateAsync({
    dryRun,
    ...(options?.repoRoot !== undefined ? { repoRoot: options.repoRoot } : {}),
    ...(options?.concurrency !== undefined
      ? { concurrency: options.concurrency }
      : {}),
    ...(options?.runner !== undefined ? { runner: options.runner } : {}),
  })
  if (json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    for (let i = 0, { length } = report.results; i < length; i += 1) {
      const r = report.results[i]!
      const pctText = r.pct !== undefined ? ` (${r.pct.toFixed(2)}%)` : ''
      const modeText = r.planned ? ' [planned]' : ''
      const stateText = r.ok ? 'PASS' : 'FAIL'
      const detailText = r.detail ? ` — ${r.detail}` : ''
      console.log(`${r.name}: ${stateText}${pctText}${modeText}${detailText}`)
      if (!r.ok && r.output) {
        console.error(r.output)
      }
    }
  }
  return report.ok ? 0 : 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run all repository Node coverage lanes and badge checks, flagging any target below 99% line coverage',
  help: 'Usage: node scripts/cover/gate.mts [--dry-run] [--json]',
  json: 'native',
  intents: ['run full coverage gate', 'flag coverage below 99 percent'],
  mutates: false,
  recipes: [
    {
      intent: 'preview coverage gate lanes',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'List all coverage gate lanes without executing suites',
    },
    {
      intent: 'run full coverage gate as JSON',
      args: ['--json'],
      mutates: false,
      describe:
        'Execute all coverage lanes and badge checks and emit a JSON report',
    },
  ],
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  void runMain(main, SCRIPT_META)
}

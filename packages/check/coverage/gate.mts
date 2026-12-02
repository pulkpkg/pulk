import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  coverageBadge,
  coverageFailures,
  evaluateCoverageRatchet,
  floorCoverageRatio,
  mergeReceipts,
  sourceSnapshot,
  type CoverageRatchetEvaluation,
  type CoverageReceipt,
  type CoverageThresholds,
} from './accumulate.mts'

export interface CoverageGateEvaluation {
  readonly failures: string[]
  readonly ratchet: CoverageRatchetEvaluation
  readonly floorBreakerHint: string
}

function formatCoverageFloorBreakerHint(
  ratchet: CoverageRatchetEvaluation,
  planDisplay: string,
): string {
  if (!ratchet.canRatchet) {
    return ''
  }
  const parts: string[] = []
  if (ratchet.nextMinLinePct > ratchet.minLinePct) {
    parts.push(`lines ${ratchet.minLinePct}% -> ${ratchet.nextMinLinePct}%`)
  }
  if (ratchet.nextMinBranchPct > ratchet.minBranchPct) {
    parts.push(
      `branches ${ratchet.minBranchPct}% -> ${ratchet.nextMinBranchPct}%`,
    )
  }
  return `Floor breaker! Coverage exceeded .config/coverage.json floor (${parts.join(', ')}). Run: node .config/coverage/gate.mts ${planDisplay} --ratchet`
}

export function evaluateCoverageGate(
  root: string,
  planPath: string,
  threshold: number | CoverageThresholds = 99,
): CoverageGateEvaluation {
  const resolvedPlan = resolve(root, planPath)
  const plan = JSON.parse(readFileSync(resolvedPlan, 'utf8')) as {
    receipts: string[]
    expected: string[]
  }
  if (
    !Array.isArray(plan.receipts) ||
    !plan.receipts.length ||
    !Array.isArray(plan.expected) ||
    !plan.expected.length
  ) {
    throw new Error(
      'Coverage plan must list receipts and expected run/suite/shard identities',
    )
  }
  const receipts = plan.receipts.map(
    file =>
      JSON.parse(readFileSync(resolve(root, file), 'utf8')) as CoverageReceipt,
  )
  const result = mergeReceipts(receipts, plan.expected)
  const current = sourceSnapshot(root, Object.keys(receipts[0]!.sources))
  if (JSON.stringify(current) !== JSON.stringify(receipts[0]!.sources)) {
    throw new Error('Coverage evidence does not match current sources')
  }
  const output = resolve(
    root,
    '.cache/coverage',
    `${result.platform}-${result.arch}`,
    'combined',
  )
  mkdirSync(output, { recursive: true })
  writeFileSync(
    resolve(output, 'coverage-final.json'),
    JSON.stringify(result.report) + '\n',
  )
  writeFileSync(
    resolve(output, 'coverage-summary.json'),
    JSON.stringify({ total: result.total, runs: result.runs }) + '\n',
  )
  for (const metric of ['lines', 'branches'] as const) {
    const counts = result.total[metric]
    const { pct } = floorCoverageRatio(counts.covered, counts.total)
    writeFileSync(
      resolve(output, `${metric}.svg`),
      coverageBadge(`${result.platform} ${metric}`, pct),
    )
  }
  const failures = coverageFailures(result.total, threshold)
  const ratchet = evaluateCoverageRatchet(result.total, threshold)
  const relPlan = relative(root, resolvedPlan).replaceAll('\\', '/')
  const planDisplay = relPlan && !relPlan.startsWith('../') ? relPlan : planPath
  const floorBreakerHint =
    failures.length === 0
      ? formatCoverageFloorBreakerHint(ratchet, planDisplay)
      : ''
  return { failures, ratchet, floorBreakerHint }
}

export function gateCoverage(
  root: string,
  planPath: string,
  threshold: number | CoverageThresholds = 99,
): string[] {
  return evaluateCoverageGate(root, planPath, threshold).failures
}

export function ratchetCoverageConfig(
  root: string,
  ratchet: CoverageRatchetEvaluation,
  configRel = '.config/coverage.json',
): {
  readonly ok: boolean
  readonly updated: boolean
  readonly minLinePct: number
  readonly minBranchPct: number
  readonly message: string
} {
  const configAbs = resolve(root, configRel)
  const config = JSON.parse(readFileSync(configAbs, 'utf8')) as Record<
    string,
    unknown
  >
  const minLinePct = ratchet.nextMinLinePct
  const minBranchPct = ratchet.nextMinBranchPct
  const prevLine =
    typeof config['minLinePct'] === 'number' ? config['minLinePct'] : -1
  const prevBranch =
    typeof config['minBranchPct'] === 'number' ? config['minBranchPct'] : -1
  const updated =
    ratchet.canRatchet || prevLine !== minLinePct || prevBranch !== minBranchPct
  if (updated) {
    const nextConfig: Record<string, unknown> = {
      ...config,
      minLinePct,
      minBranchPct,
    }
    writeFileSync(configAbs, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8')
  }
  return {
    ok: true,
    updated,
    minLinePct,
    minBranchPct,
    message: updated
      ? `Ratcheted ${configRel} upward to minLinePct=${minLinePct}%, minBranchPct=${minBranchPct}%.`
      : `Coverage floor in ${configRel} is already locked at minLinePct=${minLinePct}%, minBranchPct=${minBranchPct}%.`,
  }
}

export function parseGateArgs(args: readonly string[]): {
  readonly planPath: string
  readonly ratchet: boolean
} {
  let planPath = ''
  let ratchet = false
  for (let i = 0, { length } = args; i < length; i += 1) {
    const arg = args[i]!
    if (arg === '--ratchet') {
      ratchet = true
    } else if (!arg.startsWith('-') && !planPath) {
      planPath = arg
    } else {
      throw new Error('Usage: coverage gate [--ratchet] <plan.json>')
    }
  }
  if (!planPath) {
    throw new Error('Usage: coverage gate [--ratchet] <plan.json>')
  }
  return { planPath, ratchet }
}

export function gateMain(args: string[], root = process.cwd()): number {
  const parsed = parseGateArgs(args)
  const config = JSON.parse(
    readFileSync(resolve(root, '.config/coverage.json'), 'utf8'),
  ) as CoverageThresholds
  const evaluated = evaluateCoverageGate(
    root,
    resolve(root, parsed.planPath),
    config,
  )
  for (const failure of evaluated.failures) {
    console.error(failure)
  }
  if (evaluated.failures.length > 0) {
    if (parsed.ratchet) {
      console.error(
        'Cannot ratchet .config/coverage.json while coverage is below floor.',
      )
    }
    return 1
  }
  if (parsed.ratchet) {
    const res = ratchetCoverageConfig(root, evaluated.ratchet)
    console.log(res.message)
    return 0
  }
  if (evaluated.floorBreakerHint) {
    console.log(evaluated.floorBreakerHint)
  }
  return 0
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = gateMain(process.argv.slice(2))
}

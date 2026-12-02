#!/usr/bin/env node
/**
 * @file Pulk Canon: unified 4-pillar floor & ratchet validator (`dry`,
 *   `parity`, `perf`, `cover`) plus shared directive/citation/ratchet
 *   primitives reused by consumer repositories.
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import v8 from 'node:v8'

import {
  DEFAULT_COVER_BUDGET_REL,
  extractCoverReasonRefs,
  ratchetCanonCoverBudget,
  runCanonCoverAudit,
  type CanonCoverConfig,
  type CanonCoverReport,
} from './cover.mts'
import { validateLockstepMatrices } from '../lockstep.mts'

export type CanonPillar = 'dry' | 'parity' | 'perf' | 'cover'

export const ALL_CANON_PILLARS: readonly CanonPillar[] = [
  'dry',
  'parity',
  'perf',
  'cover',
]

export const CANON_CONFIG_REL = '.config/canon.json'
export const DEFAULT_DRY_BUDGET_REL = 'data/dry/budget.json'
export const DEFAULT_PARITY_BUDGET_REL = 'data/parity/budget.json'
export const DEFAULT_PERF_BASELINES_REL = 'data/perf/baselines.json'
export const DEFAULT_ASM_BUDGET_REL = 'data/asm/budget.json'
export const DEFAULT_BINARY_BUDGET_REL = 'data/binary/budget.json'
export const DEFAULT_ASM_PROOFS_REL = 'data/asm/proofs.generated.json'
export const DEFAULT_DEOPT_CONFIG_REL = '.config/deopt.json'

export interface CanonDryConfig {
  readonly enabled?: boolean
  readonly budgetPath?: string
  readonly command?: readonly string[]
  readonly ratchetArgs?: readonly string[]
}

export interface CanonParityConfig {
  readonly enabled?: boolean
  readonly budgetPath?: string
  readonly matrixDir?: string
}

export interface CanonPerfConfig {
  readonly enabled?: boolean
  readonly baselinesPath?: string
  readonly asmBudgetPath?: string
  readonly binaryBudgetPath?: string
  readonly proofsPath?: string
  readonly deoptConfigPath?: string
  readonly commands?: ReadonlyArray<readonly string[]>
}

export interface CanonConfig {
  readonly schemaVersion?: 1
  readonly pillars?: {
    readonly dry?: CanonDryConfig
    readonly parity?: CanonParityConfig
    readonly perf?: CanonPerfConfig
    readonly cover?: CanonCoverConfig
  }
}

export interface CanonPillarResult {
  readonly pillar: CanonPillar
  readonly ok: boolean
  readonly summary: string
  readonly errors: readonly string[]
  readonly floorBreakerHint?: string
  readonly details?: Record<string, unknown>
}

export interface CanonSuiteReport {
  readonly ok: boolean
  readonly pillars: readonly CanonPillarResult[]
}

export interface CanonRunOptions {
  readonly pillars?: readonly CanonPillar[]
  readonly verbose?: boolean
  readonly ratchet?: boolean
  readonly json?: boolean
}

export function extractReasonFileRefs(reason: string): string[] {
  return extractCoverReasonRefs(reason)
}

export function loadCanonConfig(rootDir: string): CanonConfig {
  const cfgPath = path.resolve(rootDir, CANON_CONFIG_REL)
  if (!existsSync(cfgPath)) {
    return { schemaVersion: 1, pillars: {} }
  }
  return JSON.parse(readFileSync(cfgPath, 'utf8')) as CanonConfig
}

function runCommandChecked(
  rootDir: string,
  command: readonly string[],
): { ok: boolean; stdout: string; stderr: string } {
  const [bin, ...args] = command
  if (!bin) {
    return { ok: false, stdout: '', stderr: 'Empty command' }
  }
  const res = spawnSync(bin, args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    ok: res.status === 0,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function runDryBudgetFileCheck(
  rootDir: string,
  budgetRel: string,
): CanonPillarResult {
  const budgetAbs = path.resolve(rootDir, budgetRel)
  if (!existsSync(budgetAbs)) {
    return {
      pillar: 'dry',
      ok: true,
      summary: 'No DRY budget configured (skipped)',
      errors: [],
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(budgetAbs, 'utf8')) as Record<
      string,
      unknown
    >
    const valid =
      parsed.schemaVersion === 1 &&
      typeof parsed.maxExcusedSymbols === 'number' &&
      typeof parsed.maxExcusedDirectives === 'number' &&
      typeof parsed.maxExcusedLines === 'number'
    return {
      pillar: 'dry',
      ok: valid,
      summary: valid
        ? `DRY budget valid (${parsed.maxExcusedSymbols} symbols / ${parsed.maxExcusedDirectives} directives / ${parsed.maxExcusedLines} lines)`
        : `Invalid DRY budget schema in ${budgetRel}`,
      errors: valid ? [] : [`Invalid DRY budget schema in ${budgetRel}`],
    }
  } catch (err) {
    return {
      pillar: 'dry',
      ok: false,
      summary: `Failed to read ${budgetRel}`,
      errors: [String(err)],
    }
  }
}

function runDryPillar(
  rootDir: string,
  cfg: CanonDryConfig,
  ratchet: boolean,
): CanonPillarResult {
  if (!cfg.command || cfg.command.length === 0) {
    return runDryBudgetFileCheck(
      rootDir,
      cfg.budgetPath ?? DEFAULT_DRY_BUDGET_REL,
    )
  }
  const cmd = ratchet
    ? [...cfg.command, ...(cfg.ratchetArgs ?? ['--ratchet'])]
    : [...cfg.command]
  const res = runCommandChecked(rootDir, cmd)
  const lines = `${res.stdout}\n${res.stderr}`
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean)
  const floorLine = lines.find(l => l.startsWith('Floor breaker!'))
  const summaryLine =
    lines.find(l => l.startsWith('Canon Audit') || l.startsWith('Ratcheted')) ??
    (res.ok ? 'DRY Canon passed' : 'DRY Canon failed')
  return {
    pillar: 'dry',
    ok: res.ok,
    summary: summaryLine,
    errors: res.ok ? [] : lines.slice(0, 12),
    ...(floorLine ? { floorBreakerHint: floorLine } : {}),
  }
}

interface ParityBudget {
  readonly schemaVersion: 1
  readonly maxOptOuts: number
}

function collectParityOptOuts(
  rootDir: string,
  matrixDirRel: string,
): { optOutCount: number; brokenCitations: string[] } {
  const dirAbs = path.resolve(rootDir, matrixDirRel)
  if (!existsSync(dirAbs)) {
    return { optOutCount: 0, brokenCitations: [] }
  }
  let optOutCount = 0
  const brokenCitations: string[] = []
  const files = readdirSync(dirAbs)
    .filter(f => f.endsWith('.json'))
    .toSorted()

  for (const name of files) {
    let doc: { rows?: Array<Record<string, unknown>> }
    try {
      doc = JSON.parse(readFileSync(path.join(dirAbs, name), 'utf8')) as {
        rows?: Array<Record<string, unknown>>
      }
    } catch {
      continue
    }
    for (const row of doc.rows ?? []) {
      if (row.category === 'rejected') {
        continue
      }
      const ports = row.ports as
        | Record<string, { status?: string; reason?: string }>
        | undefined
      if (!ports) {
        continue
      }
      for (const [portName, entry] of Object.entries(ports)) {
        if (entry?.status !== 'opt-out') {
          continue
        }
        optOutCount += 1
        if (typeof entry.reason === 'string') {
          for (const ref of extractReasonFileRefs(entry.reason)) {
            if (!existsSync(path.resolve(rootDir, ref))) {
              brokenCitations.push(
                `${matrixDirRel}/${name} (${String(row.id ?? '?')}.${portName}): cited path "${ref}" no longer exists`,
              )
            }
          }
        }
      }
    }
  }
  return { optOutCount, brokenCitations }
}

function runParityPillar(
  rootDir: string,
  cfg: CanonParityConfig,
  ratchet: boolean,
): CanonPillarResult {
  const matrixDirRel = cfg.matrixDir ?? '.pulk/lockstep'
  const budgetRel = cfg.budgetPath ?? DEFAULT_PARITY_BUDGET_REL
  const hasMatrix =
    existsSync(path.resolve(rootDir, matrixDirRel)) ||
    existsSync(path.resolve(rootDir, '.pulk/lockstep.json'))

  if (!hasMatrix) {
    return {
      pillar: 'parity',
      ok: true,
      summary: 'No parity matrices present (skipped)',
      errors: [],
    }
  }

  const report = validateLockstepMatrices(rootDir)
  const errors: string[] = []
  for (const issue of [...report.errors, ...report.rejectedViolations]) {
    errors.push(`[${issue.kind}] ${issue.file}: ${issue.message}`)
  }

  const { optOutCount, brokenCitations } = collectParityOptOuts(
    rootDir,
    matrixDirRel,
  )
  for (const cited of brokenCitations) {
    errors.push(`[broken-citation] ${cited}`)
  }

  const budgetAbs = path.resolve(rootDir, budgetRel)
  let floorBreakerHint: string | undefined
  if (existsSync(budgetAbs)) {
    const budget = JSON.parse(readFileSync(budgetAbs, 'utf8')) as ParityBudget
    if (optOutCount > budget.maxOptOuts) {
      errors.push(
        `[parity-budget] Opt-out rows (${optOutCount}) exceed budget (${budget.maxOptOuts}) in ${budgetRel}`,
      )
    } else if (optOutCount < budget.maxOptOuts && errors.length === 0) {
      floorBreakerHint = `Floor breaker! Parity opt-outs dropped (${optOutCount} < ${budget.maxOptOuts}). Run: check:canon:parity --ratchet`
    }
  }

  if (ratchet && errors.length === 0) {
    const nextBudget: ParityBudget = {
      schemaVersion: 1,
      maxOptOuts: optOutCount,
    }
    mkdirSync(path.dirname(budgetAbs), { recursive: true })
    writeFileSync(budgetAbs, `${JSON.stringify(nextBudget, null, 2)}\n`, 'utf8')
  }

  return {
    pillar: 'parity',
    ok: errors.length === 0,
    summary: `Parity matrices=${report.filesChecked}, rows=${report.rowsChecked}, optOuts=${optOutCount}`,
    errors,
    ...(floorBreakerHint ? { floorBreakerHint } : {}),
    details: {
      filesChecked: report.filesChecked,
      rowsChecked: report.rowsChecked,
      optOutCount,
    },
  }
}

function validateJsonFile(
  rootDir: string,
  relPath: string,
  check: (parsed: Record<string, unknown>) => string | null,
  errors: string[],
): boolean {
  const abs = path.resolve(rootDir, relPath)
  if (!existsSync(abs)) {
    return false
  }
  try {
    const parsed = JSON.parse(readFileSync(abs, 'utf8')) as Record<
      string,
      unknown
    >
    const problem = check(parsed)
    if (problem) {
      errors.push(`${relPath}: ${problem}`)
    }
  } catch (err) {
    errors.push(`${relPath}: invalid JSON (${String(err)})`)
  }
  return true
}

function runPerfPillar(
  rootDir: string,
  cfg: CanonPerfConfig,
): CanonPillarResult {
  const errors: string[] = []
  const manifestSpecs: ReadonlyArray<
    readonly [string, (obj: Record<string, unknown>) => string | null]
  > = [
    [
      cfg.baselinesPath ?? DEFAULT_PERF_BASELINES_REL,
      obj => {
        const map = obj.metrics ?? obj.benchmarks
        return obj.schemaVersion === 1 &&
          typeof map === 'object' &&
          map !== null
          ? null
          : 'expected schemaVersion 1 and metrics/benchmarks map'
      },
    ],
    [
      cfg.asmBudgetPath ?? DEFAULT_ASM_BUDGET_REL,
      obj =>
        obj.schemaVersion === 1 && Array.isArray(obj.kernels)
          ? null
          : 'expected schemaVersion 1 and kernels array',
    ],
    [
      cfg.binaryBudgetPath ?? DEFAULT_BINARY_BUDGET_REL,
      obj => {
        const sizeObj = obj.size as { targets?: unknown } | undefined
        return obj.schemaVersion === 1 &&
          sizeObj &&
          Array.isArray(sizeObj.targets)
          ? null
          : 'expected schemaVersion 1 and size.targets array'
      },
    ],
    [
      cfg.proofsPath ?? DEFAULT_ASM_PROOFS_REL,
      obj =>
        obj.schemaVersion === 1 && Array.isArray(obj.receipts)
          ? null
          : 'expected schemaVersion 1 and receipts array',
    ],
    [
      cfg.deoptConfigPath ?? DEFAULT_DEOPT_CONFIG_REL,
      obj =>
        typeof obj === 'object' && obj !== null ? null : 'expected JSON object',
    ],
  ]

  let checkedManifests = 0
  for (const [relPath, check] of manifestSpecs) {
    if (validateJsonFile(rootDir, relPath, check, errors)) {
      checkedManifests += 1
    }
  }

  let checkedCommands = 0
  for (const cmd of cfg.commands ?? []) {
    checkedCommands += 1
    const res = runCommandChecked(rootDir, cmd)
    if (!res.ok) {
      const msg = (res.stderr || res.stdout).trim().split('\n')[0] ?? 'failed'
      errors.push(`Command "${cmd.join(' ')}" failed: ${msg}`)
    }
  }

  return {
    pillar: 'perf',
    ok: errors.length === 0,
    summary: `Perf floor verified (${checkedManifests} manifest(s), ${checkedCommands} live check(s))`,
    errors,
    details: { checkedManifests, checkedCommands },
  }
}

function runCoverPillar(
  rootDir: string,
  cfg: CanonCoverConfig,
  ratchet: boolean,
): CanonPillarResult {
  const report: CanonCoverReport = runCanonCoverAudit(rootDir, cfg)
  const errors: string[] = []
  for (const issue of report.issues) {
    errors.push(`[${issue.kind}] ${issue.file}:${issue.line}: ${issue.message}`)
  }
  for (const missing of report.missingSharedTestFiles) {
    errors.push(
      `[missing-shared-test] Required shared test suite not found: ${missing}`,
    )
  }
  for (const v of report.budgetCheck?.violations ?? []) {
    errors.push(`[cover-budget] ${v}`)
  }

  let floorBreakerHint: string | undefined
  if (report.budgetCheck?.canRatchet && errors.length === 0) {
    floorBreakerHint = `Floor breaker! Coverage ignores/duplicates dropped below ${report.budgetCheck.budgetPath}. Run: check:canon:cover --ratchet`
  }

  if (ratchet) {
    const budgetRel = cfg.budgetPath ?? DEFAULT_COVER_BUDGET_REL
    const res = ratchetCanonCoverBudget(rootDir, report, budgetRel)
    if (!res.ok) {
      errors.push(res.message)
    }
  }

  return {
    pillar: 'cover',
    ok: errors.length === 0,
    summary: `Cover ignores=${report.totalIgnores} (${report.ignoredFiles} file(s), ${report.unreasonedIgnores} unreasoned), sharedTests=${report.sharedTestFilesChecked - report.missingSharedTestFiles.length}/${report.sharedTestFilesChecked}, duplicatedPortTests=${report.duplicatedPortTests.length}`,
    errors,
    ...(floorBreakerHint ? { floorBreakerHint } : {}),
    details: {
      scannedFiles: report.scannedFiles,
      totalIgnores: report.totalIgnores,
      ignoredFiles: report.ignoredFiles,
      unreasonedIgnores: report.unreasonedIgnores,
      sharedTestFilesChecked: report.sharedTestFilesChecked,
      duplicatedPortTests: report.duplicatedPortTests.length,
    },
  }
}

function executePillar(
  pillar: CanonPillar,
  rootDir: string,
  config: CanonConfig,
  ratchet: boolean,
): CanonPillarResult | null {
  const pillarsCfg = config.pillars ?? {}
  if (pillar === 'dry') {
    const cfg = pillarsCfg.dry ?? {}
    return cfg.enabled === false ? null : runDryPillar(rootDir, cfg, ratchet)
  }
  if (pillar === 'parity') {
    const cfg = pillarsCfg.parity ?? {}
    return cfg.enabled === false ? null : runParityPillar(rootDir, cfg, ratchet)
  }
  if (pillar === 'perf') {
    const cfg = pillarsCfg.perf ?? {}
    return cfg.enabled === false ? null : runPerfPillar(rootDir, cfg)
  }
  const cfg = pillarsCfg.cover ?? {}
  return cfg.enabled === false ? null : runCoverPillar(rootDir, cfg, ratchet)
}

export function runCanonSuite(
  rootDir: string,
  options: CanonRunOptions = {},
): CanonSuiteReport {
  const config = loadCanonConfig(rootDir)
  const requested = options.pillars ?? ALL_CANON_PILLARS
  const ratchet = options.ratchet === true
  const results: CanonPillarResult[] = []

  for (const pillar of requested) {
    const res = executePillar(pillar, rootDir, config, ratchet)
    if (res) {
      results.push(res)
    }
  }

  return {
    ok: results.every(r => r.ok),
    pillars: results,
  }
}

export function formatCanonSuiteReport(report: CanonSuiteReport): string {
  const lines: string[] = [
    `Canon (${report.ok ? 'PASS' : 'FAIL'} · ${report.pillars.length} pillar(s))`,
  ]
  for (const p of report.pillars) {
    lines.push(
      `  [${p.ok ? 'PASS' : 'FAIL'}] ${p.pillar.padEnd(6)} ${p.summary}`,
    )
    for (const err of p.errors) {
      lines.push(`         ${err}`)
    }
    if (p.floorBreakerHint) {
      lines.push(`         ${p.floorBreakerHint}`)
    }
  }
  return lines.join('\n')
}

export function parseCanonCheckArgs(
  args: readonly string[],
  defaultPillar?: CanonPillar,
): CanonRunOptions {
  let pillars: CanonPillar[] | undefined = defaultPillar
    ? [defaultPillar]
    : undefined
  let verbose = false
  let ratchet = false
  let json = false

  for (const arg of args) {
    if (arg === '--verbose') {
      verbose = true
    } else if (arg === '--ratchet') {
      ratchet = true
    } else if (arg === '--json') {
      json = true
    } else if (arg.startsWith('--only=')) {
      const raw = arg
        .slice('--only='.length)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
      const invalid = raw.filter(
        p => !ALL_CANON_PILLARS.includes(p as CanonPillar),
      )
      if (invalid.length > 0 || raw.length === 0) {
        throw new Error(
          `Invalid --only pillar(s): ${invalid.join(', ') || '(empty)'} (valid: ${ALL_CANON_PILLARS.join(', ')})`,
        )
      }
      pillars = raw as CanonPillar[]
    } else {
      throw new Error(`Unknown option for check:canon: ${arg}`)
    }
  }

  return {
    ...(pillars ? { pillars } : {}),
    verbose,
    ratchet,
    json,
  }
}

export function runCanonCheck(
  rootDir: string,
  args: readonly string[] = [],
  opts: { pillar?: CanonPillar } = {},
): number {
  const parsed = parseCanonCheckArgs(args, opts.pillar)
  const report = runCanonSuite(rootDir, parsed)
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatCanonSuiteReport(report))
  }
  return report.ok ? 0 : 1
}

export const SCRIPT_META = {
  describe:
    'Run Pulk Canon 4-pillar floor and ratchet checks (dry, parity, perf, cover).',
  help: [
    'Usage: node packages/check/repo/canon/run.mts [options]',
    '',
    'Options:',
    '  --only=<pillars>  Comma-separated subset of dry,parity,perf,cover',
    '  --ratchet         Tighten floor budgets downward when counts drop',
    '  --verbose         Emit verbose diagnostics',
    '  --json            Emit machine-readable JSON report',
    '  --describe        Print script description',
    '  -h, --help        Show usage',
  ].join('\n'),
  json: 'native',
  mutates: false,
  intents: [
    'check canon',
    'run canon floor and ratchet checks',
    'check dry parity perf cover canon',
  ],
  recipes: [
    {
      intent: 'Run all Pulk Canon floor checks as JSON',
      args: ['--json'],
      mutates: false,
    },
  ],
} as const

function canonicalFilePath(filePath: string): string {
  const resolved = path.resolve(filePath)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

export function isMainModule(
  metaUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (v8.startupSnapshot.isBuildingSnapshot() || !argv1) {
    return false
  }
  if (
    metaUrl.endsWith('.generated.mjs') ||
    metaUrl.endsWith('.generated.cjs')
  ) {
    return false
  }
  return canonicalFilePath(argv1) === canonicalFilePath(fileURLToPath(metaUrl))
}

interface CanonScriptMeta {
  readonly describe: string
  readonly help: string
  readonly json?: string
  readonly mutates?: boolean
  readonly intents?: readonly string[]
  readonly recipes?: readonly {
    readonly intent: string
    readonly args: readonly string[]
    readonly mutates?: boolean
  }[]
}

function formatDescribeManifest(meta: CanonScriptMeta): string {
  return JSON.stringify({
    describe: meta.describe,
    help: meta.help,
    ...(meta.json !== undefined ? { json: meta.json } : {}),
    ...(meta.mutates !== undefined ? { mutates: meta.mutates } : {}),
    ...(meta.intents ? { intents: meta.intents } : {}),
    ...(meta.recipes ? { recipes: meta.recipes } : {}),
  })
}

export function runMain(
  fn: (args: readonly string[]) => number,
  meta: CanonScriptMeta = SCRIPT_META,
  args: readonly string[] = process.argv.slice(2),
  setExitCode: (code: number) => void = code => {
    process.exitCode = code
  },
): number {
  const wantsJson = args.includes('--json')
  if (args.includes('--describe')) {
    console.log(wantsJson ? formatDescribeManifest(meta) : meta.describe)
    setExitCode(0)
    return 0
  }
  if (args.includes('-h') || args.includes('--help')) {
    console.log(
      wantsJson
        ? formatDescribeManifest(meta)
        : `${meta.describe}\n\n${meta.help}`,
    )
    setExitCode(0)
    return 0
  }
  try {
    const code = fn(args)
    setExitCode(code)
    return code
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (wantsJson) {
      console.log(JSON.stringify({ ok: false, error: message }))
    } else {
      console.error(message)
    }
    setExitCode(1)
    return 1
  }
}

export function runCanonCliIfMain(
  argv: readonly string[] = process.argv,
  cwd = process.cwd(),
  metaUrl = import.meta.url,
  setExitCode: (code: number) => void = code => {
    process.exitCode = code
  },
): boolean {
  if (isMainModule(metaUrl, argv[1])) {
    runMain(
      args => runCanonCheck(cwd, args),
      SCRIPT_META,
      argv.slice(2),
      setExitCode,
    )
    return true
  }
  return false
}

if (isMainModule(import.meta.url)) {
  runMain(args => runCanonCheck(process.cwd(), args), SCRIPT_META)
}

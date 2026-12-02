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
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import v8 from 'node:v8'

import {
  DEFAULT_COVER_BUDGET_REL,
  createCanonScanCache,
  extractCoverReasonRefs,
  formatCanonCoverFloorAdvances,
  ratchetCanonCoverBudget,
  runCanonCoverAudit,
  type CanonCoverConfig,
  type CanonCoverReport,
  type CanonScanCache,
} from './cover.mts'
import type { CanonDryConfig, CanonDryReport } from './dry.mts'
import {
  DEFAULT_CANON_MATRIX_DIR,
  discoverCanonMatrixLayout,
  validateCanonMatrices,
  validateCanonPorts,
} from './parity.mts'

// canon: ignore-next(consumer-fallback) -- kept inline so run.mts works standalone if packages/check/canon/dry.mts is not yet synced
export const DEFAULT_DRY_BUDGET_REL = 'data/dry/budget.json'
export type { CanonDryConfig }

interface DryModuleApi {
  readonly formatCanonDryFloorBreakdown: (report: CanonDryReport) => string[]
  readonly ratchetCanonDryBudget: (
    rootDir: string,
    report: CanonDryReport,
    budgetRel?: string,
  ) => { ok: boolean; message: string }
  readonly runCanonDryAudit: (
    rootDir: string,
    config?: CanonDryConfig,
    cache?: CanonScanCache,
  ) => CanonDryReport
}

let cachedDryModule: DryModuleApi | null | undefined

export function loadDryModule(
  moduleUrl = import.meta.url,
): DryModuleApi | null {
  const isDefault = moduleUrl === import.meta.url
  if (isDefault && cachedDryModule !== undefined) {
    return cachedDryModule
  }
  const dryMtsPath = fileURLToPath(new URL('./dry.mts', moduleUrl))
  const dryCjsPath = fileURLToPath(new URL('./dry.cjs', moduleUrl))
  const targetSpec = existsSync(dryMtsPath)
    ? './dry.mts'
    : existsSync(dryCjsPath)
      ? './dry.cjs'
      : null
  if (!targetSpec) {
    if (isDefault) {
      cachedDryModule = null
    }
    return null
  }
  const req = createRequire(moduleUrl)
  const loaded = req(targetSpec) as DryModuleApi
  if (isDefault) {
    cachedDryModule = loaded
  }
  return loaded
}

export type CanonPillar = 'dry' | 'parity' | 'perf' | 'cover'
export type CanonCheckTarget = CanonPillar | 'ports' | 'compat'

export const ALL_CANON_PILLARS: readonly CanonPillar[] = [
  'dry',
  'parity',
  'perf',
  'cover',
]

export const ALL_CANON_TARGETS: readonly CanonCheckTarget[] = [
  'dry',
  'parity',
  'ports',
  'compat',
  'perf',
  'cover',
]

export const CANON_CONFIG_REL = '.config/canon.json'
export const DEFAULT_PARITY_BUDGET_REL = 'data/parity/budget.json'
export const DEFAULT_PERF_BASELINES_REL = 'data/perf/baselines.json'
export const DEFAULT_ASM_BUDGET_REL = 'data/asm/budget.json'
export const DEFAULT_BINARY_BUDGET_REL = 'data/binary/budget.json'
export const DEFAULT_ASM_PROOFS_REL = 'data/asm/proofs.generated.json'
export const DEFAULT_DEOPT_CONFIG_REL = '.config/deopt.json'

export interface CanonParityConfig {
  readonly enabled?: boolean
  readonly budgetPath?: string
  readonly matrixDir?: string
  readonly strict?: boolean
}

export interface CanonPortsConfig {
  readonly enabled?: boolean
  readonly matrixDir?: string
  readonly requiredPorts?: readonly string[]
  readonly command?: readonly string[]
  readonly syncCommand?: readonly string[]
}

export interface CanonCompatConfig {
  readonly enabled?: boolean
  readonly command?: readonly string[]
  readonly syncCommand?: readonly string[]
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
    readonly ports?: CanonPortsConfig
    readonly compat?: CanonCompatConfig
    readonly perf?: CanonPerfConfig
    readonly cover?: CanonCoverConfig
  }
}

export interface CanonPillarResult {
  readonly pillar: CanonCheckTarget
  readonly ok: boolean
  readonly exitCode?: number
  readonly summary: string
  readonly errors: readonly string[]
  readonly breakdownLines?: readonly string[]
  readonly floorBreakerHint?: string
  readonly details?: Record<string, unknown>
}

export interface CanonSuiteReport {
  readonly ok: boolean
  readonly exitCode?: number
  readonly pillars: readonly CanonPillarResult[]
}

export interface CanonRunOptions {
  readonly pillars?: readonly CanonCheckTarget[]
  readonly verbose?: boolean
  readonly ratchet?: boolean
  readonly strict?: boolean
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

function runExternalDryCommand(
  rootDir: string,
  cfg: CanonDryConfig,
  ratchet: boolean,
): CanonPillarResult {
  const cmd = ratchet
    ? [...(cfg.command ?? []), ...(cfg.ratchetArgs ?? ['--ratchet'])]
    : [...(cfg.command ?? [])]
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

export function runFallbackDryBudgetCheck(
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

function collectDryReportErrors(report: CanonDryReport): string[] {
  const errors: string[] = []
  for (const issue of report.issues) {
    errors.push(`[${issue.kind}] ${issue.file}:${issue.line}: ${issue.message}`)
  }
  for (const hit of report.ruleHits ?? []) {
    if (!hit.excuse) {
      errors.push(
        `[unexcused-rule:${hit.ruleId}] ${hit.file}:${hit.line} (${hit.match}) -> ${hit.snippet}`,
      )
    }
  }
  for (const v of report.budgetCheck?.violations ?? []) {
    errors.push(`[dry-budget] ${v}`)
  }
  return errors
}

function runNativeDryAuditPillar(
  dryMod: DryModuleApi,
  rootDir: string,
  cfg: CanonDryConfig,
  budgetRel: string,
  ratchet: boolean,
  cache?: CanonScanCache,
): CanonPillarResult {
  const budgetAbs = path.resolve(rootDir, budgetRel)
  if (existsSync(budgetAbs)) {
    try {
      JSON.parse(readFileSync(budgetAbs, 'utf8'))
    } catch (err) {
      return {
        pillar: 'dry',
        ok: false,
        summary: `Failed to read ${budgetRel}`,
        errors: [String(err)],
      }
    }
  }

  const report: CanonDryReport = dryMod.runCanonDryAudit(rootDir, cfg, cache)
  const errors = collectDryReportErrors(report)

  let floorBreakerHint: string | undefined
  if (report.budgetCheck?.canRatchet && errors.length === 0) {
    floorBreakerHint = `Floor breaker! DRY excuses/duplicates dropped below ${report.budgetCheck.budgetPath}. Run: canon:dry --ratchet`
  }

  if (ratchet) {
    const res = dryMod.ratchetCanonDryBudget(rootDir, report, budgetRel)
    if (!res.ok) {
      errors.push(res.message)
    }
  }

  const { floor } = report
  return {
    pillar: 'dry',
    ok: errors.length === 0,
    summary: `DRY floor=${floor.floorProximityPct}% (${floor.effectiveFloor}/${floor.handAuthoredConstants} at floor, +${floor.generatedConstants} gen, ${floor.unexcusedDuplicates} unexcused dup(s)), excused=${report.excusedSymbols} sym / ${report.excusedDirectives} dir / ${report.excusedLines} line(s)`,
    errors,
    breakdownLines: dryMod.formatCanonDryFloorBreakdown(report),
    ...(floorBreakerHint ? { floorBreakerHint } : {}),
    details: {
      scannedFiles: report.scannedFiles,
      generatedFiles: report.generatedFiles,
      excusedSymbols: report.excusedSymbols,
      excusedDirectives: report.excusedDirectives,
      excusedLines: report.excusedLines,
      floor: report.floor,
      topDuplicates: report.duplicateGroups.slice(0, 15),
    },
  }
}

function runDryPillar(
  rootDir: string,
  cfg: CanonDryConfig,
  ratchet: boolean,
  cache?: CanonScanCache,
): CanonPillarResult {
  if (cfg.command && cfg.command.length > 0) {
    return runExternalDryCommand(rootDir, cfg, ratchet)
  }
  const budgetRel = cfg.budgetPath ?? DEFAULT_DRY_BUDGET_REL
  const dryMod = loadDryModule()
  if (!dryMod) {
    return runFallbackDryBudgetCheck(rootDir, budgetRel)
  }
  const hasScanScope = Boolean(cfg.scanRoots?.length || cfg.portRoots?.length)
  if (!hasScanScope && !existsSync(path.resolve(rootDir, budgetRel))) {
    return {
      pillar: 'dry',
      ok: true,
      summary: 'No DRY budget configured (skipped)',
      errors: [],
    }
  }
  return runNativeDryAuditPillar(
    dryMod,
    rootDir,
    cfg,
    budgetRel,
    ratchet,
    cache,
  )
}

interface ParityBudget {
  readonly schemaVersion: 1
  readonly maxOptOuts: number
}

function collectRowStatusCounts(
  rootDir: string,
  matrixLabel: string,
  row: Record<string, unknown>,
  brokenCitations: string[],
): { optOutCount: number; notApplicableCount: number } {
  if (row.category === 'rejected') {
    return { optOutCount: 0, notApplicableCount: 0 }
  }
  const ports = row.ports as
    | Record<string, { status?: string; reason?: string }>
    | undefined
  if (!ports) {
    return { optOutCount: 0, notApplicableCount: 0 }
  }
  let optOutCount = 0
  let notApplicableCount = 0
  for (const [portName, entry] of Object.entries(ports)) {
    const status = entry?.status
    if (status !== 'opt-out' && status !== 'not-applicable') {
      continue
    }
    if (status === 'opt-out') {
      optOutCount += 1
    } else {
      notApplicableCount += 1
    }
    if (typeof entry.reason !== 'string') {
      continue
    }
    for (const ref of extractReasonFileRefs(entry.reason)) {
      if (!existsSync(path.resolve(rootDir, ref))) {
        brokenCitations.push(
          `${matrixLabel} (${String(row.id ?? '?')}.${portName}): cited path "${ref}" no longer exists`,
        )
      }
    }
  }
  return { optOutCount, notApplicableCount }
}

function collectParityOptOuts(
  rootDir: string,
  matrixDirRel: string,
): {
  optOutCount: number
  notApplicableCount: number
  brokenCitations: string[]
} {
  const dirAbs = path.resolve(rootDir, matrixDirRel)
  if (!existsSync(dirAbs)) {
    return { optOutCount: 0, notApplicableCount: 0, brokenCitations: [] }
  }
  let optOutCount = 0
  let notApplicableCount = 0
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
    const label = `${matrixDirRel}/${name}`
    for (const row of doc.rows ?? []) {
      const counts = collectRowStatusCounts(
        rootDir,
        label,
        row,
        brokenCitations,
      )
      optOutCount += counts.optOutCount
      notApplicableCount += counts.notApplicableCount
    }
  }
  return { optOutCount, notApplicableCount, brokenCitations }
}

function runPortsCommandCheck(
  rootDir: string,
  portsCfg: CanonPortsConfig,
  ratchet: boolean,
  errors: string[],
): boolean {
  const cmd =
    ratchet && portsCfg.syncCommand && portsCfg.syncCommand.length > 0
      ? portsCfg.syncCommand
      : portsCfg.command
  if (!cmd || cmd.length === 0) {
    return false
  }
  const res = runCommandChecked(rootDir, cmd)
  if (!res.ok) {
    const lines = `${res.stderr}\n${res.stdout}`
      .split('\n')
      .map(l => l.trim())
      .filter(Boolean)
    errors.push(
      `[ports-sync] ${lines[0] ?? `Command "${cmd.join(' ')}" failed`}`,
    )
  }
  return true
}

function runPortsPillar(
  rootDir: string,
  cfg: CanonPortsConfig,
  parityCfg: CanonParityConfig,
  ratchet: boolean,
): CanonPillarResult {
  const matrixDir = cfg.matrixDir ?? parityCfg.matrixDir
  const errors: string[] = []
  const ranCommand = runPortsCommandCheck(rootDir, cfg, ratchet, errors)
  const report = validateCanonPorts(rootDir, {
    ...(matrixDir ? { matrixDir } : {}),
    ...(cfg.requiredPorts ? { requiredPorts: cfg.requiredPorts } : {}),
  })
  for (const issue of report.errors) {
    errors.push(`[${issue.kind}] ${issue.file}: ${issue.message}`)
  }

  if (report.filesChecked === 0 && !ranCommand && errors.length === 0) {
    return {
      pillar: 'ports',
      ok: true,
      summary: 'No Canon port matrices present (skipped)',
      errors: [],
    }
  }

  return {
    pillar: 'ports',
    ok: errors.length === 0,
    summary: `Ports verified (${report.ports.length} port(s) across ${report.filesChecked} matrices${report.hasCapabilities ? ', capabilities locked' : ''})`,
    errors,
    details: {
      filesChecked: report.filesChecked,
      rowsChecked: report.rowsChecked,
      ports: report.ports,
      hasCapabilities: report.hasCapabilities,
    },
  }
}

function evaluateParityBudget(
  rootDir: string,
  budgetRel: string,
  optOutCount: number,
  ratchet: boolean,
  errors: string[],
): string | undefined {
  const budgetAbs = path.resolve(rootDir, budgetRel)
  let floorBreakerHint: string | undefined
  if (existsSync(budgetAbs)) {
    const budget = JSON.parse(readFileSync(budgetAbs, 'utf8')) as ParityBudget
    if (optOutCount > budget.maxOptOuts) {
      errors.push(
        `[parity-budget] Opt-out rows (${optOutCount}) exceed budget (${budget.maxOptOuts}) in ${budgetRel}`,
      )
    } else if (optOutCount < budget.maxOptOuts && errors.length === 0) {
      floorBreakerHint = `Floor breaker! Parity opt-outs dropped (${optOutCount} < ${budget.maxOptOuts}). Run: canon:parity --ratchet`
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
  return floorBreakerHint
}

function collectParityMatrixErrors(
  rootDir: string,
  cfg: CanonParityConfig,
  portsCfg: CanonPortsConfig | undefined,
  discovered: { readonly singleFile: boolean; readonly matrixDirRel: string },
  ratchet: boolean,
  strict: boolean,
  errors: string[],
) {
  if (portsCfg && portsCfg.enabled !== false) {
    runPortsCommandCheck(rootDir, portsCfg, ratchet, errors)
  }
  const report = validateCanonMatrices(rootDir, {
    ...(cfg.matrixDir ? { matrixDir: cfg.matrixDir } : {}),
    ...(portsCfg?.requiredPorts
      ? { requiredPorts: portsCfg.requiredPorts }
      : {}),
    strictBucketA: strict || Boolean(cfg.strict),
  })
  for (const issue of report.errors) {
    errors.push(`[${issue.kind}] ${issue.file}: ${issue.message}`)
  }
  const matrixDirRel = discovered.matrixDirRel || DEFAULT_CANON_MATRIX_DIR
  const { optOutCount, notApplicableCount, brokenCitations } =
    discovered.singleFile
      ? {
          optOutCount: 0,
          notApplicableCount: 0,
          brokenCitations: [] as string[],
        }
      : collectParityOptOuts(rootDir, matrixDirRel)
  for (const cited of brokenCitations) {
    errors.push(`[broken-citation] ${cited}`)
  }
  return { report, optOutCount, notApplicableCount }
}

function runParityPillar(
  rootDir: string,
  cfg: CanonParityConfig,
  portsCfg: CanonPortsConfig | undefined,
  ratchet: boolean,
  strict = false,
): CanonPillarResult {
  const budgetRel = cfg.budgetPath ?? DEFAULT_PARITY_BUDGET_REL
  const preErrors: Parameters<typeof discoverCanonMatrixLayout>[1] = []
  const discovered = discoverCanonMatrixLayout(
    rootDir,
    preErrors,
    cfg.matrixDir,
    false,
  )

  if (!discovered.present && preErrors.length === 0) {
    return {
      pillar: 'parity',
      ok: true,
      summary: 'No parity matrices present (skipped)',
      errors: [],
    }
  }

  const errors: string[] = []
  const { report, optOutCount, notApplicableCount } = collectParityMatrixErrors(
    rootDir,
    cfg,
    portsCfg,
    discovered,
    ratchet,
    strict,
    errors,
  )
  const floorBreakerHint = evaluateParityBudget(
    rootDir,
    budgetRel,
    optOutCount,
    ratchet,
    errors,
  )
  const exitCode =
    report.rejectedViolations.length > 0 ? 2 : errors.length > 0 ? 1 : 0

  return {
    pillar: 'parity',
    ok: errors.length === 0,
    exitCode,
    summary: `Parity matrices=${report.filesChecked}, rows=${report.rowsChecked}, optOuts=${optOutCount}, notApplicable=${notApplicableCount}`,
    errors,
    ...(floorBreakerHint ? { floorBreakerHint } : {}),
    details: {
      filesChecked: report.filesChecked,
      rowsChecked: report.rowsChecked,
      ports: report.ports,
      optOutCount,
      notApplicableCount,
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

function buildCoverFloorBreakerHint(
  report: CanonCoverReport,
): string | undefined {
  const budgetCheck = report.budgetCheck
  if (!budgetCheck?.canRatchet) {
    return undefined
  }
  const advances = formatCanonCoverFloorAdvances(report.coverageFloors ?? [])
  if (budgetCheck.canRatchetUpward && advances.length > 0) {
    const debtSuffix = budgetCheck.canRatchetDownward
      ? ' (and ignores/duplicates dropped)'
      : ''
    return `Floor breaker! Coverage floor(s) exceeded ${budgetCheck.budgetPath} (${advances.join('; ')})${debtSuffix}. Run: canon:cover --ratchet`
  }
  return `Floor breaker! Coverage ignores/duplicates dropped below ${budgetCheck.budgetPath}. Run: canon:cover --ratchet`
}

function formatCoverFloorSummary(report: CanonCoverReport): string {
  const floors = report.coverageFloors
  if (!floors || floors.length === 0) {
    return ''
  }
  const liveCount = floors.filter(f => f.present).length
  return `, coverageFloors=${liveCount}/${floors.length}`
}

function runCoverPillar(
  rootDir: string,
  cfg: CanonCoverConfig,
  ratchet: boolean,
  cache?: CanonScanCache,
): CanonPillarResult {
  const report: CanonCoverReport = runCanonCoverAudit(rootDir, cfg, cache)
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

  const floorBreakerHint =
    errors.length === 0 ? buildCoverFloorBreakerHint(report) : undefined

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
    summary: `Cover ignores=${report.totalIgnores} (${report.ignoredFiles} file(s), ${report.unreasonedIgnores} unreasoned), sharedTests=${report.sharedTestFilesChecked - report.missingSharedTestFiles.length}/${report.sharedTestFilesChecked}, duplicatedPortTests=${report.duplicatedPortTests.length}${formatCoverFloorSummary(report)}`,
    errors,
    ...(floorBreakerHint ? { floorBreakerHint } : {}),
    details: {
      scannedFiles: report.scannedFiles,
      totalIgnores: report.totalIgnores,
      ignoredFiles: report.ignoredFiles,
      unreasonedIgnores: report.unreasonedIgnores,
      sharedTestFilesChecked: report.sharedTestFilesChecked,
      duplicatedPortTests: report.duplicatedPortTests.length,
      ...(report.coverageFloors
        ? { coverageFloors: report.coverageFloors }
        : {}),
    },
  }
}

function runCompatPillar(
  rootDir: string,
  cfg: CanonCompatConfig,
  sync: boolean,
): CanonPillarResult {
  const cmd = sync ? (cfg.syncCommand ?? cfg.command) : cfg.command
  if (!cmd || cmd.length === 0) {
    return {
      pillar: 'compat',
      ok: true,
      summary: 'No Canon compat command configured (skipped)',
      errors: [],
    }
  }
  const res = runCommandChecked(rootDir, cmd)
  const errors: string[] = []
  if (!res.ok) {
    const msg = (res.stderr || res.stdout).trim().split('\n')[0] ?? 'failed'
    errors.push(`Command "${cmd.join(' ')}" failed: ${msg}`)
  }
  return {
    pillar: 'compat',
    ok: errors.length === 0,
    summary:
      errors.length === 0
        ? 'Upstream drop-in compat verified'
        : 'Upstream drop-in compat failed',
    errors,
  }
}

function isPillarEnabled(
  cfg: { readonly enabled?: boolean } | undefined,
): boolean {
  return cfg?.enabled !== false
}

function dispatchEnabledPillar(
  pillar: CanonCheckTarget,
  rootDir: string,
  pillarsCfg: NonNullable<CanonConfig['pillars']>,
  ratchet: boolean,
  strict: boolean,
  sync: boolean,
  cache: CanonScanCache,
): CanonPillarResult {
  const empty = {}
  switch (pillar) {
    case 'dry':
      return runDryPillar(rootDir, pillarsCfg.dry ?? empty, ratchet, cache)
    case 'parity':
      return runParityPillar(
        rootDir,
        pillarsCfg.parity ?? empty,
        pillarsCfg.ports,
        ratchet,
        strict,
      )
    case 'ports':
      return runPortsPillar(
        rootDir,
        pillarsCfg.ports ?? empty,
        pillarsCfg.parity ?? empty,
        ratchet,
      )
    case 'compat':
      return runCompatPillar(rootDir, pillarsCfg.compat ?? empty, sync)
    case 'perf':
      return runPerfPillar(rootDir, pillarsCfg.perf ?? empty)
    case 'cover':
      return runCoverPillar(rootDir, pillarsCfg.cover ?? empty, ratchet, cache)
  }
}

function executePillar(
  pillar: CanonCheckTarget,
  rootDir: string,
  config: CanonConfig,
  ratchet: boolean,
  strict: boolean,
  sync: boolean,
  cache: CanonScanCache,
): CanonPillarResult | null {
  const pillarsCfg = config.pillars ?? {}
  if (!isPillarEnabled(pillarsCfg[pillar])) {
    return null
  }
  return dispatchEnabledPillar(
    pillar,
    rootDir,
    pillarsCfg,
    ratchet,
    strict,
    sync,
    cache,
  )
}

export function runCanonSuite(
  rootDir: string,
  options: CanonRunOptions & { readonly sync?: boolean } = {},
): CanonSuiteReport {
  const config = loadCanonConfig(rootDir)
  const requested = options.pillars ?? ALL_CANON_PILLARS
  const ratchet = options.ratchet === true
  const strict = options.strict === true
  const sync = options.sync === true
  const cache = createCanonScanCache()
  const results: CanonPillarResult[] = []

  for (const pillar of requested) {
    const res = executePillar(
      pillar,
      rootDir,
      config,
      ratchet,
      strict,
      sync,
      cache,
    )
    if (res) {
      results.push(res)
    }
  }

  const ok = results.every(r => r.ok)
  const hasExit2 = results.some(r => r.exitCode === 2)
  return {
    ok,
    exitCode: hasExit2 ? 2 : ok ? 0 : 1,
    pillars: results,
  }
}

export function formatCanonSuiteReport(
  report: CanonSuiteReport,
  options: { readonly verbose?: boolean } = {},
): string {
  const lines: string[] = [
    `Canon (${report.ok ? 'PASS' : 'FAIL'} · ${report.pillars.length} pillar(s))`,
  ]
  for (const p of report.pillars) {
    lines.push(
      `  [${p.ok ? 'PASS' : 'FAIL'}] ${p.pillar.padEnd(6)} ${p.summary}`,
    )
    if (options.verbose && p.breakdownLines) {
      for (const detailLine of p.breakdownLines) {
        lines.push(`         ${detailLine}`)
      }
    }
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
  defaultPillar?: CanonCheckTarget,
): CanonRunOptions {
  let pillars: CanonCheckTarget[] | undefined = defaultPillar
    ? [defaultPillar]
    : undefined
  let verbose = false
  let ratchet = false
  let strict = false
  let sync = false
  let json = false

  for (const arg of args) {
    if (arg === '--verbose') {
      verbose = true
    } else if (arg === '--ratchet') {
      ratchet = true
    } else if (arg === '--strict') {
      strict = true
    } else if (arg === '--sync') {
      sync = true
    } else if (arg === '--json') {
      json = true
    } else if (arg.startsWith('--only=')) {
      const raw = arg
        .slice('--only='.length)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
      const invalid = raw.filter(
        p => !ALL_CANON_TARGETS.includes(p as CanonCheckTarget),
      )
      if (invalid.length > 0 || raw.length === 0) {
        throw new Error(
          `Invalid --only pillar(s): ${invalid.join(', ') || '(empty)'} (valid: ${ALL_CANON_TARGETS.join(', ')})`,
        )
      }
      pillars = raw as CanonCheckTarget[]
    } else {
      throw new Error(`Unknown option for canon: ${arg}`)
    }
  }

  return {
    ...(pillars ? { pillars } : {}),
    verbose,
    ratchet,
    ...(strict ? { strict: true } : {}),
    ...(sync ? { sync: true } : {}),
    json,
  }
}

export function runCanonCheck(
  rootDir: string,
  args: readonly string[] = [],
  opts: { pillar?: CanonCheckTarget } = {},
): number {
  const parsed = parseCanonCheckArgs(args, opts.pillar)
  const report = runCanonSuite(rootDir, parsed)
  if (parsed.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatCanonSuiteReport(report, { verbose: parsed.verbose }))
  }
  return report.exitCode ?? (report.ok ? 0 : 1)
}

export const SCRIPT_META = {
  describe:
    'Run Pulk Canon 4-pillar floor and ratchet checks (dry, parity, perf, cover) plus the ports sub-check.',
  help: `Usage: node packages/check/canon/run.mts [options]

Options:
  --only=<targets>  Comma-separated subset of dry,parity,ports,compat,perf,cover
  --ratchet         Tighten debt ceilings downward and coverage-% floors upward
  --strict          Treat pending Bucket A symbol parity warnings as errors
  --sync            Run syncCommand for supported targets (ports, compat)
  --verbose         Emit verbose floor breakdown diagnostics
  --json            Emit machine-readable JSON report
  --describe        Print script description
  -h, --help        Show usage`,
  category: 'pulk',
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
  readonly category?: string
  readonly json?: string
  readonly mutates?: boolean
  readonly intents?: readonly string[]
  readonly recipes?: ReadonlyArray<{
    readonly intent: string
    readonly args: readonly string[]
    readonly mutates?: boolean
  }>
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

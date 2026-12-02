#!/usr/bin/env node
// max-file-lines: cli-orchestrator: cohesive coverage gate and README badge AST updater.
/**
 * @file Verify >= 99% line coverage for root `@pulk/cli` and all 18
 *   workspace packages, and generate consistent SVG coverage badges under
 *   `assets/coverage.svg` and `assets/badges/<dirName>.svg`, updating each
 *   README via a position-tracked Markdown AST parser (mdast + parse5).
 */

import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import {
  existsSync,
  globSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import {
  rawAssetUrl,
  repoGitHubSlug,
} from '../../.pulk/scripts/github/raw-url.mts'
import {
  badgeImgTag,
  coverageBadgePercentage,
  coverageBadgeSvg,
} from '../../.pulk/scripts/lib/coverage-badge.mts'
import {
  htmlAttributeValues,
  parseMarkdown,
  replaceRanges,
  walkMarkdown,
} from '../../.pulk/scripts/lib/markdown-ast.mts'
import type { SourceEdit } from '../../.pulk/scripts/lib/markdown-ast.mts'
import { REPO_ROOT } from '../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import {
  isJsonRequested,
  runMain,
} from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'
import { getScriptArgs } from '../../.pulk/scripts/process/script-output.mts'
import {
  computeSpecLineCoverageFromLcov,
  defaultCoverConcurrency,
  mergeLcovLineHits,
  parseLcovLineHits,
  planCoverageBatches,
  runCommandAsync,
  runWithConcurrency,
} from './badges-planner.mts'
import type {
  AsyncCommandRunner,
  PlannedCoverageBatch,
} from './badges-planner.mts'

export interface PackageCoverageSpec {
  readonly dirName: string
  readonly badgeRelPath: string
  readonly readmeRelPath: string
  readonly includeGlobs: readonly string[]
  readonly excludeGlobs?: readonly string[] | undefined
  readonly testPaths: readonly string[]
  readonly conditionsSource?: boolean | undefined
  readonly metadataOnly?: boolean | undefined
  readonly withTestTools?: boolean | undefined
  readonly expandGlobs?: boolean | undefined
}

export interface BadgeUpdateResult {
  readonly target: string
  readonly pct: number
  readonly badgeRelPath: string
  readonly readmeRelPath: string
  readonly status: 'current' | 'updated' | 'stale' | 'failed'
  readonly detail?: string | undefined
}

export const MIN_COVERAGE_PCT = 99

export const ROOT_COVERAGE_SPEC: PackageCoverageSpec = Object.freeze({
  dirName: '@pulk/cli',
  badgeRelPath: 'assets/coverage.svg',
  readmeRelPath: 'README.md',
  includeGlobs: ['src/**'],
  excludeGlobs: ['src/pulk/config.validator.mts'],
  testPaths: [
    'test/pulk/**/*.test.mts',
    'test/src/pulk/*.test.mts',
    'test/src/pulk/wizard/*.test.mts',
  ],
  withTestTools: true,
  expandGlobs: true,
})

export const WORKSPACE_PACKAGE_COVERAGE_SPECS: readonly PackageCoverageSpec[] =
  Object.freeze([
    {
      dirName: 'ai',
      badgeRelPath: 'assets/badges/ai.svg',
      readmeRelPath: 'packages/ai/README.md',
      includeGlobs: ['packages/ai/**'],
      testPaths: ['test/pulk/domains/presets.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'aube-security-scanner',
      badgeRelPath: 'assets/badges/aube-security-scanner.svg',
      readmeRelPath: 'packages/aube-security-scanner/README.md',
      includeGlobs: ['packages/aube-security-scanner/**'],
      testPaths: ['test/pulk/security/scanners.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'bom',
      badgeRelPath: 'assets/badges/bom.svg',
      readmeRelPath: 'packages/bom/README.md',
      includeGlobs: ['packages/bom/**'],
      testPaths: [
        'test/packages/bom/bom.test.mts',
        'test/packages/bom/deps-dev.test.mts',
      ],
      conditionsSource: true,
    },
    {
      dirName: 'bun-security-scanner',
      badgeRelPath: 'assets/badges/bun-security-scanner.svg',
      readmeRelPath: 'packages/bun-security-scanner/README.md',
      includeGlobs: ['packages/bun-security-scanner/**'],
      testPaths: ['test/pulk/security/scanners.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'check',
      badgeRelPath: 'assets/badges/check.svg',
      readmeRelPath: 'packages/check/README.md',
      includeGlobs: ['packages/check/**'],
      testPaths: ['test/pulk/domains/presets.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'claude-security-plugin',
      badgeRelPath: 'assets/badges/claude-security-plugin.svg',
      readmeRelPath: 'packages/claude-security-plugin/README.md',
      includeGlobs: [],
      testPaths: ['test/pulk/security/claude-security-plugin.test.mts'],
      metadataOnly: true,
    },
    {
      dirName: 'core-security-scanner',
      badgeRelPath: 'assets/badges/core-security-scanner.svg',
      readmeRelPath: 'packages/core-security-scanner/README.md',
      includeGlobs: ['packages/core-security-scanner/**'],
      testPaths: [
        'test/pulk/security/scanners.test.mts',
        'test/pulk/security/guard-parity.test.mts',
      ],
      conditionsSource: true,
    },
    {
      dirName: 'fmt',
      badgeRelPath: 'assets/badges/fmt.svg',
      readmeRelPath: 'packages/fmt/README.md',
      includeGlobs: ['packages/fmt/**'],
      testPaths: ['test/pulk/domains/presets.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'lint',
      badgeRelPath: 'assets/badges/lint.svg',
      readmeRelPath: 'packages/lint/README.md',
      includeGlobs: ['packages/lint/**'],
      testPaths: ['test/pulk/domains/presets.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'mcp',
      badgeRelPath: 'assets/badges/mcp.svg',
      readmeRelPath: 'packages/mcp/README.md',
      includeGlobs: ['packages/mcp/**'],
      testPaths: [
        'test/pulk/domains/mcp-package-metadata.test.mts',
        'test/pulk/domains/presets.test.mts',
      ],
      conditionsSource: true,
    },
    {
      dirName: 'opencode-security-plugin',
      badgeRelPath: 'assets/badges/opencode-security-plugin.svg',
      readmeRelPath: 'packages/opencode-security-plugin/README.md',
      includeGlobs: ['packages/opencode-security-plugin/**'],
      testPaths: ['test/pulk/security/opencode-security-plugin.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'pasta',
      badgeRelPath: 'assets/badges/pasta.svg',
      readmeRelPath: 'packages/pasta/README.md',
      includeGlobs: ['packages/pasta/rolldown/plugins/**'],
      testPaths: [
        'test/pulk/rolldown.test.mts',
        'test/pulk/rolldown-direct-cjs-calls.test.mts',
      ],
    },
    {
      dirName: 'prim',
      badgeRelPath: 'assets/badges/prim.svg',
      readmeRelPath: 'packages/prim/README.md',
      includeGlobs: ['packages/prim/src/**'],
      testPaths: ['test/pulk/prim/**/*.test.mts'],
    },
    {
      dirName: 'purl',
      badgeRelPath: 'assets/badges/purl.svg',
      readmeRelPath: 'packages/purl/README.md',
      includeGlobs: ['packages/purl/**'],
      testPaths: ['test/packages/purl/purl.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'sec',
      badgeRelPath: 'assets/badges/sec.svg',
      readmeRelPath: 'packages/sec/README.md',
      includeGlobs: ['packages/sec/**'],
      testPaths: ['test/pulk/domains/presets.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'security-patches',
      badgeRelPath: 'assets/badges/security-patches.svg',
      readmeRelPath: 'packages/security-patches/README.md',
      includeGlobs: [],
      testPaths: ['test/pulk/security/security-patches.test.mts'],
      metadataOnly: true,
    },
    {
      dirName: 'ship',
      badgeRelPath: 'assets/badges/ship.svg',
      readmeRelPath: 'packages/ship/README.md',
      includeGlobs: ['packages/ship/**'],
      testPaths: ['test/pulk/domains/presets.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'pulk-guard',
      badgeRelPath: 'assets/badges/guard.svg',
      readmeRelPath: 'packages/guard/README.md',
      includeGlobs: ['packages/guard/index.mts'],
      testPaths: ['test/pulk/pg/*.test.mts'],
      conditionsSource: true,
    },
  ])

// Matches a coverage badge SVG path (`assets/coverage.svg` or `assets/badges/*.svg`, with optional query string).
const COVERAGE_SRC_RE =
  /assets\/(?:badges\/[^"'\s]+|coverage)\.svg(?:\?[^"'\s]*)?$/u
// Matches an inline opening <picture> HTML token emitted by mdast.
const PICTURE_OPEN_RE = /^<picture(?:\s[^>]*)?>$/iu
// Matches an inline closing </picture> HTML token emitted by mdast.
const PICTURE_CLOSE_RE = /^<\/picture\s*>$/iu
// Matches an inline <source> HTML token inside a <picture> wrapper.
const PICTURE_SOURCE_RE = /^<source\b[^>]*\/?>$/iu
// Matches whitespace-only text nodes between inline HTML tags.
const WHITESPACE_ONLY_RE = /^\s*$/u

export function parseAllFilesLineCoverage(output: string): number | undefined {
  // Matches the final "all files | <line%> |" summary row in node --test
  // coverage output (avoiding earlier nested test fixtures printed to stdout).
  const re = /all files\s*\|\s*(\d+(?:\.\d+)?)\s*\|/giu
  let lastMatch: RegExpExecArray | undefined
  for (let match = re.exec(output); match !== null; match = re.exec(output)) {
    lastMatch = match
  }
  if (!lastMatch) {
    return undefined
  }
  const value = Number.parseFloat(lastMatch[1]!)
  return Number.isFinite(value) ? value : undefined
}

export function formatHeadBadgeHtml(
  slug: string,
  badgeRelPath: string,
  svg: string,
): string {
  const revision = crypto
    .createHash('sha256')
    .update(svg)
    .digest('hex')
    .slice(0, 12)
  const src = `${rawAssetUrl(slug, badgeRelPath)}?v=${revision}`
  return `<picture>${badgeImgTag(src, 'Coverage')}</picture>`
}

function expandPictureWrapperOffsets(
  children: ReadonlyArray<{
    type: string
    value?: string | undefined
    position?:
      | { start: { offset?: number }; end: { offset?: number } }
      | undefined
  }>,
  index: number,
  start: number,
  end: number,
): { start: number; end: number } {
  let editStart = start
  let editEnd = end
  let left = index - 1
  let right = index + 1
  while (left >= 0 && right < children.length) {
    while (
      left >= 0 &&
      ((children[left]!.type === 'text' &&
        WHITESPACE_ONLY_RE.test(children[left]!.value ?? '')) ||
        (children[left]!.type === 'html' &&
          PICTURE_SOURCE_RE.test((children[left]!.value ?? '').trim())))
    ) {
      left -= 1
    }
    while (
      right < children.length &&
      children[right]!.type === 'text' &&
      WHITESPACE_ONLY_RE.test(children[right]!.value ?? '')
    ) {
      right += 1
    }
    if (left < 0 || right >= children.length) {
      break
    }
    const openNode = children[left]!
    const closeNode = children[right]!
    const openStart = openNode.position?.start.offset
    const closeEnd = closeNode.position?.end.offset
    if (
      openNode.type === 'html' &&
      closeNode.type === 'html' &&
      openStart !== undefined &&
      closeEnd !== undefined &&
      PICTURE_OPEN_RE.test((openNode.value ?? '').trim()) &&
      PICTURE_CLOSE_RE.test((closeNode.value ?? '').trim())
    ) {
      editStart = openStart
      editEnd = closeEnd
      left -= 1
      right += 1
      continue
    }
    break
  }
  return { start: editStart, end: editEnd }
}

export function updateReadmeBadgeWithMarkdownAst(
  readme: string,
  badgeHtml: string,
): string {
  const tree = parseMarkdown(readme)
  const edits: SourceEdit[] = []
  let firstH1End: number | undefined
  for (const node of walkMarkdown(tree)) {
    if (
      firstH1End === undefined &&
      node.type === 'heading' &&
      node.depth === 1 &&
      node.position?.end.offset !== undefined
    ) {
      firstH1End = node.position.end.offset
    }
    if (!('children' in node)) {
      continue
    }
    const { children } = node
    for (let i = 0, { length } = children; i < length; i += 1) {
      const child = children[i]!
      const start = child.position?.start.offset
      const end = child.position?.end.offset
      if (start === undefined || end === undefined) {
        continue
      }
      let matched = false
      if (child.type === 'html') {
        const slice = readme.slice(start, end)
        if (!PICTURE_SOURCE_RE.test(slice.trim())) {
          const attrs = htmlAttributeValues(slice, name => name === 'src')
          matched = attrs.some(a => COVERAGE_SRC_RE.test(a.value))
        }
      } else if (child.type === 'image' && COVERAGE_SRC_RE.test(child.url)) {
        matched = true
      }
      if (!matched) {
        continue
      }
      const range = expandPictureWrapperOffsets(children, i, start, end)
      edits.push({ start: range.start, end: range.end, text: badgeHtml })
    }
  }
  if (edits.length > 0) {
    const nonOverlapping: SourceEdit[] = []
    const sorted = edits.toSorted((a, b) => a.start - b.start || b.end - a.end)
    for (const edit of sorted) {
      const prev = nonOverlapping.at(-1)
      if (prev && edit.start < prev.end) {
        continue
      }
      nonOverlapping.push(edit)
    }
    return replaceRanges(readme, nonOverlapping)
  }
  if (firstH1End === undefined) {
    throw new Error(
      'README.md is missing a level-1 heading for badge insertion.',
    )
  }
  return replaceRanges(readme, [
    { start: firstH1End, end: firstH1End, text: `\n\n${badgeHtml}` },
  ])
}

export function measurePackageCoverage(
  repoRoot: string,
  spec: PackageCoverageSpec,
): { ok: boolean; pct: number; detail?: string | undefined } {
  const args: string[] = []
  if (spec.conditionsSource) {
    args.push('--conditions=source')
  }
  if (spec.metadataOnly) {
    args.push('--test', ...spec.testPaths)
    const res = spawnSync(process.execPath, args, {
      cwd: repoRoot,
      encoding: 'utf8',
    })
    return res.status === 0
      ? { ok: true, pct: 100 }
      : { ok: false, pct: 0, detail: res.stderr || res.stdout }
  }
  args.push(
    '--experimental-test-coverage',
    `--test-coverage-lines=${MIN_COVERAGE_PCT}`,
  )
  for (const glob of spec.includeGlobs) {
    args.push(`--test-coverage-include=${glob}`)
  }
  for (const glob of spec.excludeGlobs ?? []) {
    args.push(`--test-coverage-exclude=${glob}`)
  }
  const testTargets = spec.expandGlobs
    ? [
        ...new Set(spec.testPaths.flatMap(p => globSync(p, { cwd: repoRoot }))),
      ].toSorted()
    : [...spec.testPaths]
  if (testTargets.length === 0) {
    return {
      ok: false,
      pct: 0,
      detail: 'no matching test files',
    }
  }
  args.push('--test', ...testTargets)
  const runnerArgs =
    spec.withTestTools || spec.dirName === 'prim'
      ? ['scripts/testing/with-test-tools.mts', ...args]
      : args
  const res = spawnSync(process.execPath, runnerArgs, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
  const pct = parseAllFilesLineCoverage(combined)
  if (res.status !== 0 || pct === undefined) {
    return {
      ok: false,
      pct: pct ?? 0,
      detail: `test/coverage failed (status=${String(res.status)}, pct=${String(pct)})`,
    }
  }
  return { ok: pct >= MIN_COVERAGE_PCT, pct }
}

export function syncBadgeAndReadme(options: {
  repoRoot: string
  slug: string
  target: string
  pct: number
  badgeRelPath: string
  readmeRelPath: string
  check: boolean
}): BadgeUpdateResult {
  const svgAbs = path.join(options.repoRoot, options.badgeRelPath)
  const readmeAbs = path.join(options.repoRoot, options.readmeRelPath)
  const nextSvg = coverageBadgeSvg(options.pct)
  const currentSvg = existsSync(svgAbs)
    ? readFileSync(svgAbs, 'utf8')
    : undefined
  const currentReadme = readFileSync(readmeAbs, 'utf8')
  const badgeHtml = formatHeadBadgeHtml(
    options.slug,
    options.badgeRelPath,
    nextSvg,
  )
  const nextReadme = updateReadmeBadgeWithMarkdownAst(currentReadme, badgeHtml)
  if (currentSvg === nextSvg && currentReadme === nextReadme) {
    return {
      target: options.target,
      pct: options.pct,
      badgeRelPath: options.badgeRelPath,
      readmeRelPath: options.readmeRelPath,
      status: 'current',
    }
  }
  if (options.check) {
    return {
      target: options.target,
      pct: options.pct,
      badgeRelPath: options.badgeRelPath,
      readmeRelPath: options.readmeRelPath,
      status: 'stale',
      detail: `expected ${coverageBadgePercentage(options.pct)}%`,
    }
  }
  mkdirSync(path.dirname(svgAbs), { recursive: true })
  writeFileSync(svgAbs, nextSvg, 'utf8')
  writeFileSync(readmeAbs, nextReadme, 'utf8')
  return {
    target: options.target,
    pct: options.pct,
    badgeRelPath: options.badgeRelPath,
    readmeRelPath: options.readmeRelPath,
    status: 'updated',
  }
}

export {
  computeSpecLineCoverageFromLcov,
  mergeLcovLineHits,
  parseLcovLineHits,
  planCoverageBatches,
}

interface BatchExecutionOutcome {
  readonly id: string
  readonly ok: boolean
  readonly pct?: number | undefined
  readonly lcov?: Map<string, Map<number, number>> | undefined
  readonly detail?: string | undefined
}

function buildBatchRunnerArgs(batch: PlannedCoverageBatch): string[] {
  const args: string[] = []
  if (batch.conditionsSource) {
    args.push('--conditions=source')
  }
  if (batch.metadataOnly) {
    args.push('--test', ...batch.testTargets)
    return args
  }
  args.push('--experimental-test-coverage')
  if (batch.useLcov) {
    args.push('--test-reporter=lcov')
  } else {
    args.push(`--test-coverage-lines=${MIN_COVERAGE_PCT}`)
  }
  for (let i = 0, { length } = batch.includeGlobs; i < length; i += 1) {
    args.push(`--test-coverage-include=${batch.includeGlobs[i]!}`)
  }
  for (let i = 0, { length } = batch.excludeGlobs; i < length; i += 1) {
    args.push(`--test-coverage-exclude=${batch.excludeGlobs[i]!}`)
  }
  args.push('--test', ...batch.testTargets)
  return batch.withTestTools
    ? ['scripts/testing/with-test-tools.mts', ...args]
    : args
}

async function executeCoverageBatchAsync(
  repoRoot: string,
  batch: PlannedCoverageBatch,
  runner: AsyncCommandRunner,
): Promise<BatchExecutionOutcome> {
  const runnerArgs = buildBatchRunnerArgs(batch)
  const res = await runner(process.execPath, runnerArgs, {
    cwd: repoRoot,
    maxBuffer: 32 * 1024 * 1024,
  })
  if (batch.metadataOnly) {
    return res.status === 0
      ? { id: batch.id, ok: true, pct: 100 }
      : {
          id: batch.id,
          ok: false,
          pct: 0,
          detail:
            res.error?.message ??
            (res.stderr || res.stdout || `exit ${String(res.status)}`),
        }
  }
  const combined = `${res.stdout}\n${res.stderr}`
  if (batch.useLcov) {
    if (res.status !== 0) {
      const errSuffix = res.error ? `: ${res.error.message}` : ''
      return {
        id: batch.id,
        ok: false,
        detail: `test/coverage failed (status=${String(res.status)})${errSuffix}`,
      }
    }
    return {
      id: batch.id,
      ok: true,
      lcov: parseLcovLineHits(res.stdout, repoRoot),
    }
  }
  const pct = parseAllFilesLineCoverage(combined)
  if (res.status !== 0 || pct === undefined) {
    return {
      id: batch.id,
      ok: false,
      pct: pct ?? 0,
      detail: `test/coverage failed (status=${String(res.status)}, pct=${String(pct)})`,
    }
  }
  return { id: batch.id, ok: pct >= MIN_COVERAGE_PCT, pct }
}

function measureSpecFromBatches(
  spec: PackageCoverageSpec,
  batchIds: readonly string[],
  outcomes: ReadonlyMap<string, BatchExecutionOutcome>,
): { ok: boolean; pct: number; detail?: string | undefined } {
  if (batchIds.length === 0) {
    return { ok: false, pct: 0, detail: 'no matching test files' }
  }
  const resolved: BatchExecutionOutcome[] = []
  for (let i = 0, { length } = batchIds; i < length; i += 1) {
    const outcome = outcomes.get(batchIds[i]!)
    if (!outcome) {
      return {
        ok: false,
        pct: 0,
        detail: `missing batch outcome for ${batchIds[i]!}`,
      }
    }
    if (!outcome.ok) {
      return {
        ok: false,
        pct: outcome.pct ?? 0,
        detail: outcome.detail ?? 'coverage batch failed',
      }
    }
    resolved.push(outcome)
  }
  if (resolved.length === 1 && resolved[0]!.lcov === undefined) {
    const pct = resolved[0]!.pct ?? 0
    return { ok: pct >= MIN_COVERAGE_PCT, pct }
  }
  const lcovMaps: Array<Map<string, Map<number, number>>> = []
  for (let i = 0, { length } = resolved; i < length; i += 1) {
    if (resolved[i]!.lcov) {
      lcovMaps.push(resolved[i]!.lcov!)
    }
  }
  const merged =
    lcovMaps.length === 1 ? lcovMaps[0]! : mergeLcovLineHits(lcovMaps)
  return computeSpecLineCoverageFromLcov(merged, spec, MIN_COVERAGE_PCT)
}

export async function runCoverageBadgesAsync(
  repoRoot = REPO_ROOT,
  check = false,
  options?: {
    readonly specs?: readonly PackageCoverageSpec[] | undefined
    readonly concurrency?: number | undefined
    readonly runner?: AsyncCommandRunner | undefined
  },
): Promise<{ ok: boolean; results: BadgeUpdateResult[] }> {
  const slug = repoGitHubSlug(repoRoot)
  if (!slug) {
    throw new Error('Could not resolve GitHub slug from package.json.')
  }
  const specs = options?.specs ?? [
    ROOT_COVERAGE_SPEC,
    ...WORKSPACE_PACKAGE_COVERAGE_SPECS,
  ]
  const plan = planCoverageBatches(repoRoot, specs)
  const concurrency = options?.concurrency ?? defaultCoverConcurrency()
  const runner = options?.runner ?? runCommandAsync

  const batchResults = await runWithConcurrency(
    plan.batches,
    concurrency,
    batch => executeCoverageBatchAsync(repoRoot, batch, runner),
  )
  const outcomesById = new Map<string, BatchExecutionOutcome>()
  for (let i = 0, { length } = batchResults; i < length; i += 1) {
    const item = batchResults[i]!
    outcomesById.set(item.id, item)
  }

  const results: BadgeUpdateResult[] = []
  for (let i = 0, { length } = specs; i < length; i += 1) {
    const spec = specs[i]!
    const batchIds = plan.batchIdsBySpec.get(spec.dirName) ?? []
    const measured = measureSpecFromBatches(spec, batchIds, outcomesById)
    if (!measured.ok) {
      results.push({
        target: spec.dirName,
        pct: measured.pct,
        badgeRelPath: spec.badgeRelPath,
        readmeRelPath: spec.readmeRelPath,
        status: 'failed',
        detail:
          measured.detail ?? `coverage ${measured.pct}% < ${MIN_COVERAGE_PCT}%`,
      })
      continue
    }
    results.push(
      syncBadgeAndReadme({
        repoRoot,
        slug,
        target: spec.dirName,
        pct: measured.pct,
        badgeRelPath: spec.badgeRelPath,
        readmeRelPath: spec.readmeRelPath,
        check,
      }),
    )
  }
  const ok = results.every(
    r => r.status === 'current' || r.status === 'updated',
  )
  return { ok, results }
}

export function runCoverageBadges(
  repoRoot = REPO_ROOT,
  check = false,
  specs: readonly PackageCoverageSpec[] = [
    ROOT_COVERAGE_SPEC,
    ...WORKSPACE_PACKAGE_COVERAGE_SPECS,
  ],
): { ok: boolean; results: BadgeUpdateResult[] } {
  const slug = repoGitHubSlug(repoRoot)
  if (!slug) {
    throw new Error('Could not resolve GitHub slug from package.json.')
  }
  const results: BadgeUpdateResult[] = []
  for (const spec of specs) {
    const measured = measurePackageCoverage(repoRoot, spec)
    if (!measured.ok) {
      results.push({
        target: spec.dirName,
        pct: measured.pct,
        badgeRelPath: spec.badgeRelPath,
        readmeRelPath: spec.readmeRelPath,
        status: 'failed',
        detail:
          measured.detail ?? `coverage ${measured.pct}% < ${MIN_COVERAGE_PCT}%`,
      })
      continue
    }
    results.push(
      syncBadgeAndReadme({
        repoRoot,
        slug,
        target: spec.dirName,
        pct: measured.pct,
        badgeRelPath: spec.badgeRelPath,
        readmeRelPath: spec.readmeRelPath,
        check,
      }),
    )
  }
  const ok = results.every(
    r => r.status === 'current' || r.status === 'updated',
  )
  return { ok, results }
}

export async function main(options?: {
  readonly argv?: readonly string[] | undefined
  readonly repoRoot?: string | undefined
  readonly specs?: readonly PackageCoverageSpec[] | undefined
  readonly concurrency?: number | undefined
  readonly runner?: AsyncCommandRunner | undefined
}): Promise<number> {
  const rawArgv = options?.argv ?? process.argv.slice(2)
  const args = getScriptArgs({ argv: rawArgv })
  const check = args.includes('--check')
  const json = isJsonRequested(rawArgv)
  const { ok, results } = await runCoverageBadgesAsync(
    options?.repoRoot ?? REPO_ROOT,
    check,
    {
      ...(options?.specs !== undefined ? { specs: options.specs } : {}),
      ...(options?.concurrency !== undefined
        ? { concurrency: options.concurrency }
        : {}),
      ...(options?.runner !== undefined ? { runner: options.runner } : {}),
    },
  )
  if (json) {
    console.log(JSON.stringify({ ok, results }, null, 2))
  } else {
    for (let i = 0, { length } = results; i < length; i += 1) {
      const r = results[i]!
      console.log(
        `${r.target}: ${r.status} (${r.pct.toFixed(2)}%)${r.detail ? ` — ${r.detail}` : ''}`,
      )
    }
  }
  return ok ? 0 : 1
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'Verify >= 99% line coverage across root and all 18 workspace packages and sync README SVG badges via markdown AST',
  help: 'Usage: node scripts/cover/badges.mts [--check] [--json]',
  json: 'native',
  intents: ['update coverage badges', 'check coverage badges'],
  mutates: false,
  replaces: ['curl *shields.io*', 'update coverage badge'],
  recipes: [
    {
      intent: 'verify coverage badges are up to date',
      args: ['--check'],
      mutates: false,
      describe:
        'Verify README coverage badges match measured >= 99% coverage without writing',
    },
  ],
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  void runMain(main, SCRIPT_META)
}

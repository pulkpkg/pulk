/**
 * @file Pulk Coverage Canon (`canon:cover`): audits coverage-ignore hygiene,
 *   stale/unclosed coverage pragmas, broken reason citations, DRY cross-port
 *   unit-test reuse, downward debt-ceiling budgets, and upward coverage-%
 *   floor ratchets (`data/cover/budget.json`), while exporting shared
 *   zero-allocation source scanning primitives reused by `canon:dry`.
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

export const DEFAULT_COVER_BUDGET_REL = 'data/cover/budget.json'
export const DEFAULT_COVER_MIN_REASON_LEN = 8

export const DEFAULT_SCAN_ROOTS: readonly string[] = [
  'src',
  'scripts',
  'lang',
  'npm',
  'wasm',
  'packages',
]

export const SKIP_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.cache',
  '.pulk',
  'node_modules',
  'dist',
  'build',
  'build-wasm',
  'build-wasm-dev',
  'target',
  'coverage',
  'fixtures',
  'testdata',
  'vendor',
  'third_party',
  'upstream',
])

export const CODE_EXTS: ReadonlySet<string> = new Set([
  '.ts',
  '.mts',
  '.cts',
  '.js',
  '.mjs',
  '.cjs',
  '.rs',
  '.go',
  '.c',
  '.cc',
  '.cpp',
  '.cxx',
  '.h',
  '.hh',
  '.hpp',
  '.blood',
  '.rt',
])

/**
 * Shared in-memory directory walk + file content cache across Canon pillars
 * (`dry` and `cover`) so `canon` walks and reads each file at most once.
 */
export interface CanonScanCache {
  readonly filesByKey: Map<string, readonly string[]>
  readonly textByRelPath: Map<string, string>
  readonly gitVisibleByRoot?: Map<string, ReadonlySet<string> | null>
}

export function createCanonScanCache(): CanonScanCache {
  return {
    filesByKey: new Map(),
    textByRelPath: new Map(),
    gitVisibleByRoot: new Map(),
  }
}

export function readCanonFileCached(
  rootDir: string,
  relFile: string,
  cache?: CanonScanCache,
): string {
  const hit = cache?.textByRelPath.get(relFile)
  if (hit !== undefined) {
    return hit
  }
  const text = readFileSync(path.resolve(rootDir, relFile), 'utf8')
  cache?.textByRelPath.set(relFile, text)
  return text
}

export type CoverageIgnoreKind =
  | 'c8-ignore'
  | 'v8-ignore'
  | 'istanbul-ignore'
  | 'lcov-excl'
  | 'gcovr-excl'
  | 'rust-coverage-off'

export interface CoverageIgnoreRecord {
  readonly file: string
  readonly line: number
  readonly kind: CoverageIgnoreKind
  readonly scope: 'line' | 'next' | 'start' | 'stop' | 'file'
  readonly reason: string
  readonly hasReason: boolean
}

export interface CoverageIgnoreIssue {
  readonly file: string
  readonly line: number
  readonly kind: 'orphan-stop' | 'unclosed-start' | 'broken-citation'
  readonly message: string
}

export interface DuplicatedPortTest {
  readonly normalizedName: string
  readonly ports: readonly string[]
  readonly occurrences: ReadonlyArray<{
    readonly port: string
    readonly file: string
    readonly line: number
    readonly rawName: string
  }>
}

export interface CanonCoverageFloorSpec {
  readonly minLinePct: number
  readonly minBranchPct?: number
}

export interface MeasuredCoverageFloor {
  readonly scope: string
  readonly summaryPath: string
  readonly isTopLevel: boolean
  readonly present: boolean
  readonly linePct: number
  readonly branchPct: number
  readonly flooredLinePct: number
  readonly flooredBranchPct: number
  readonly minLinePct: number
  readonly minBranchPct: number
  readonly nextMinLinePct: number
  readonly nextMinBranchPct: number
  readonly canRatchet: boolean
}

export interface CanonCoverBudget {
  readonly schemaVersion: 1
  readonly maxCoverageIgnores: number
  readonly maxIgnoredFiles: number
  readonly maxUnreasonedIgnores: number
  readonly maxDuplicatedPortTests: number
  readonly minLinePct?: number
  readonly minBranchPct?: number
  readonly coverageFloors?: Readonly<Record<string, CanonCoverageFloorSpec>>
}

export interface CanonCoverBudgetCheck {
  readonly budgetPath: string
  readonly budget: CanonCoverBudget
  readonly violations: readonly string[]
  readonly canRatchet: boolean
  readonly canRatchetDownward?: boolean
  readonly canRatchetUpward?: boolean
}

export interface CanonCoverConfig {
  readonly enabled?: boolean
  readonly budgetPath?: string
  readonly scanRoots?: readonly string[]
  readonly sharedTestFiles?: readonly string[]
  readonly portTestRoots?: readonly string[]
  readonly minReasonLength?: number
  readonly coverageSummaryPath?: string
  readonly coverageSummaries?: Readonly<Record<string, string>>
  readonly requireCoverageSummaries?: boolean
}

export interface CanonCoverReport {
  readonly ok: boolean
  readonly scannedFiles: number
  readonly totalIgnores: number
  readonly ignoredFiles: number
  readonly unreasonedIgnores: number
  readonly sharedTestFilesChecked: number
  readonly missingSharedTestFiles: readonly string[]
  readonly duplicatedPortTests: readonly DuplicatedPortTest[]
  readonly ignores: readonly CoverageIgnoreRecord[]
  readonly issues: readonly CoverageIgnoreIssue[]
  readonly coverageFloors?: readonly MeasuredCoverageFloor[]
  readonly budgetCheck?: CanonCoverBudgetCheck
}

const REASON_REPO_PATH_RE =
  /(?:^|[\s(`'"])((?:lang|rust|blood|rattle|go|cpp|test|scripts|npm|wasm|docs|agents|bench|fuzz|data|\.config|\.pulk|build-infra|parser-infra|infra|packages|src)\/[A-Za-z0-9_@./-]+\.[A-Za-z0-9]+)/gu

const JS_COV_RE =
  /(?:\/\/|\/\*)\s*(c8|v8|istanbul)\s+ignore\s+(next|start|stop|if|else|file)\b(.*)$/u
const LCOV_RE =
  /(?:\/\/|\/\*)\s*(LCOV|GCOVR)_EXCL_(LINE|START|STOP|BR_LINE|BR_START|BR_STOP)\b(.*)$/u
const RUST_COV_RE =
  /#\[(?:cfg_attr\([^)]*coverage\s*\(\s*off\s*\)\)|coverage\s*\(\s*off\s*\))\](.*)$/u

const TEST_FN_PATTERNS: ReadonlyArray<{
  readonly testFile: (rel: string) => boolean
  readonly re: RegExp
}> = [
  {
    testFile: rel =>
      rel.endsWith('.rs') || rel.endsWith('.blood') || rel.endsWith('.rt'),
    re: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+(test_[a-zA-Z0-9_]+)\s*\(/u,
  },
  {
    testFile: rel => rel.endsWith('_test.go'),
    re: /^\s*func\s+(Test[A-Z][a-zA-Z0-9_]*)\s*\(/u,
  },
  {
    testFile: rel =>
      rel.endsWith('.cpp') ||
      rel.endsWith('.cc') ||
      rel.endsWith('.cxx') ||
      rel.endsWith('.hpp') ||
      rel.endsWith('.hh'),
    re: /^\s*(?:void|bool|static\s+void)\s+(test_[a-zA-Z0-9_]+)\s*\(/u,
  },
  {
    testFile: rel =>
      rel.includes('.test.') &&
      (rel.endsWith('.ts') ||
        rel.endsWith('.mts') ||
        rel.endsWith('.cts') ||
        rel.endsWith('.js') ||
        rel.endsWith('.mjs') ||
        rel.endsWith('.cjs')),
    re: /^\s*(?:it|test)\s*\(\s*['"`]([^'"`]{4,80})['"`]/u,
  },
]

// Flat 128-entry ASCII byte-class bitmask table (1 = quote `'`, `"`, `` ` ``).
const ASCII_QUOTE_MASK = (() => {
  const table = new Uint8Array(128)
  table[34] = 1 // "
  table[39] = 1 // '
  table[96] = 1 // `
  return table
})()

export function toPosix(rel: string): string {
  return rel.includes('\\') ? rel.replaceAll('\\', '/') : rel
}

export function extractCoverReasonRefs(reason: string): string[] {
  const refs = new Set<string>()
  for (const match of reason.matchAll(REASON_REPO_PATH_RE)) {
    const candidate = match[1]!.replace(/[.,;:]+$/u, '')
    if (!candidate.includes('*') && !candidate.includes('{')) {
      refs.add(candidate)
    }
  }
  return [...refs]
}

export function isSkippedTestFile(name: string): boolean {
  return (
    name.includes('.test.') ||
    name.endsWith('_test.go') ||
    name.endsWith('_test.cpp') ||
    name.endsWith('_test.cc') ||
    name.endsWith('_test.cxx') ||
    name.endsWith('_test.rs') ||
    name.endsWith('_test.blood') ||
    name.endsWith('_test.rt')
  )
}

function shouldCollectFile(
  entryName: string,
  nextRel: string,
  includeTests: boolean,
  includeGenerated: boolean,
): boolean {
  const ext = path.extname(entryName)
  if (!CODE_EXTS.has(ext)) {
    return false
  }
  if (!includeGenerated && nextRel.includes('.generated.')) {
    return false
  }
  return includeTests || !isSkippedTestFile(entryName)
}

function lookupCachedFileList(
  cache: CanonScanCache | undefined,
  includeTests: boolean,
  includeGenerated: boolean,
  rootsKey: string,
  cacheKey: string,
): string[] | null {
  if (!cache) {
    return null
  }
  const direct = cache.filesByKey.get(cacheKey)
  if (direct) {
    return [...direct]
  }
  if (!includeGenerated) {
    const superset = cache.filesByKey.get(
      `${includeTests ? '1' : '0'}:1:${rootsKey}`,
    )
    if (superset) {
      const filtered = superset.filter(f => !f.includes('.generated.'))
      cache.filesByKey.set(cacheKey, filtered)
      return [...filtered]
    }
  }
  return null
}

function parseNullSeparatedPosixSet(stdout: string): Set<string> {
  const visible = new Set<string>()
  for (const raw of stdout.split('\0')) {
    if (raw) {
      visible.add(toPosix(raw))
    }
  }
  return visible
}

function loadGitVisibleFiles(
  rootDir: string,
  cache?: CanonScanCache,
): ReadonlySet<string> | null {
  const resolvedRoot = path.resolve(rootDir)
  const cached = cache?.gitVisibleByRoot?.get(resolvedRoot)
  if (cached !== undefined) {
    return cached
  }
  if (!existsSync(path.join(resolvedRoot, '.git'))) {
    cache?.gitVisibleByRoot?.set(resolvedRoot, null)
    return null
  }
  const res = spawnSync(
    'git',
    [
      '-C',
      resolvedRoot,
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  const visible =
    res.error || res.status !== 0 || typeof res.stdout !== 'string'
      ? null
      : parseNullSeparatedPosixSet(res.stdout)
  cache?.gitVisibleByRoot?.set(resolvedRoot, visible)
  return visible
}

export function collectFilesUnder(
  rootDir: string,
  relRoots: readonly string[],
  includeTests: boolean,
  options?: {
    readonly includeGenerated?: boolean
    readonly cache?: CanonScanCache
  },
): string[] {
  const includeGenerated = options?.includeGenerated === true
  const rootsKey = relRoots.join('\0')
  const cacheKey = `${includeTests ? '1' : '0'}:${includeGenerated ? '1' : '0'}:${rootsKey}`
  const cached = lookupCachedFileList(
    options?.cache,
    includeTests,
    includeGenerated,
    rootsKey,
    cacheKey,
  )
  if (cached) {
    return cached
  }

  const gitVisible = loadGitVisibleFiles(rootDir, options?.cache)
  const results: string[] = []
  const visit = (absDir: string, relPrefix: string): void => {
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (SKIP_DIRS.has(entry.name)) {
        continue
      }
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      const nextAbs = path.join(absDir, entry.name)
      if (entry.isDirectory()) {
        if (includeTests || (entry.name !== 'test' && entry.name !== 'tests')) {
          visit(nextAbs, nextRel)
        }
        continue
      }
      if (
        entry.isFile() &&
        shouldCollectFile(entry.name, nextRel, includeTests, includeGenerated)
      ) {
        const posixRel = toPosix(nextRel)
        if (!gitVisible || gitVisible.has(posixRel)) {
          results.push(posixRel)
        }
      }
    }
  }
  for (const rel of relRoots) {
    const abs = path.resolve(rootDir, rel)
    if (existsSync(abs)) {
      visit(abs, toPosix(rel).replace(/\/+$/u, ''))
    }
  }
  const sorted = results.toSorted()
  options?.cache?.filesByKey.set(cacheKey, sorted)
  return sorted
}

export function cleanPragmaReason(rawTail: string): string {
  return rawTail
    .replace(/\*\/.*$/u, '')
    .replace(/^\s*(?:--|\/\/|:|-)\s*/u, '')
    .trim()
}

const JS_TOOL_KIND: Readonly<Record<string, CoverageIgnoreKind>> = {
  c8: 'c8-ignore',
  v8: 'v8-ignore',
  istanbul: 'istanbul-ignore',
}

const JS_ACTION_SCOPE: Readonly<
  Record<string, 'next' | 'start' | 'stop' | 'file'>
> = {
  start: 'start',
  stop: 'stop',
  file: 'file',
}

function matchJsCoveragePragma(lineText: string) {
  const jsMatch = JS_COV_RE.exec(lineText)
  if (!jsMatch) {
    return null
  }
  return {
    kind: JS_TOOL_KIND[jsMatch[1]!]!,
    scope: JS_ACTION_SCOPE[jsMatch[2]!] ?? ('next' as const),
    reason: cleanPragmaReason(jsMatch[3] ?? ''),
  }
}

function skipQuotedLiteral(
  line: string,
  start: number,
  quoteCode: number,
): number {
  let i = start + 1
  const len = line.length
  while (i < len) {
    const code = line.charCodeAt(i)
    if (code === 92 /* \ */) {
      i += 2
      continue
    }
    if (code === quoteCode) {
      return i + 1
    }
    i += 1
  }
  return len
}

function findFirstQuoteOrComment(
  line: string,
  allowHashComments: boolean,
): number {
  const len = line.length
  for (let i = 0; i < len; i += 1) {
    const code = line.charCodeAt(i)
    const isQuote = code < 128 && ASCII_QUOTE_MASK[code] === 1
    if (isQuote || code === 47 || (allowHashComments && code === 35)) {
      return i
    }
  }
  return -1
}

function commentEndOrLineStop(
  line: string,
  i: number,
  allowHashComments: boolean,
): { readonly stopLine: boolean; readonly nextIndex: number } {
  const code = line.charCodeAt(i)
  if (allowHashComments && code === 35) {
    return { stopLine: true, nextIndex: i }
  }
  if (code !== 47) {
    return { stopLine: false, nextIndex: i + 1 }
  }
  const next = line.charCodeAt(i + 1)
  if (next === 47) {
    return { stopLine: true, nextIndex: i }
  }
  if (next === 42) {
    const end = line.indexOf('*/', i + 2)
    return end === -1
      ? { stopLine: true, nextIndex: i }
      : { stopLine: false, nextIndex: end + 2 }
  }
  return { stopLine: false, nextIndex: i + 1 }
}

function isAsciiHexByte(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 70) ||
    (code >= 97 && code <= 102)
  )
}

function isAsciiIdentStartByte(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95
  )
}

function isAsciiIdentByte(code: number): boolean {
  return isAsciiIdentStartByte(code) || (code >= 48 && code <= 57)
}

function isLifetimeOrLabelQuote(
  line: string,
  index: number,
  allowSingleQuoteStrings: boolean,
): boolean {
  const next = line.charCodeAt(index + 1)
  if (!isAsciiIdentStartByte(next) || line.charCodeAt(index + 2) === 39) {
    return false
  }
  const prev = index > 0 ? line.charCodeAt(index - 1) : 0
  if (prev === 38 /* & */ || prev === 60 /* < */) {
    return true
  }
  return !allowSingleQuoteStrings && (index === 0 || !isAsciiIdentByte(prev))
}

/**
 * Distinguish C++14 numeric digit separators (`33'554'432`, `0x0200'0000`) and
 * Rust/Blood/Rattle lifetime or label sigils (`&'static`, `Cow<'static, str>`,
 * `'outer: loop`) from single-quoted character/string literals (`'a'`, `b'a'`,
 * `u8'a'`).
 */
export function isNonLiteralSingleQuote(
  line: string,
  index: number,
  allowSingleQuoteStrings = true,
): boolean {
  if (line.charCodeAt(index) !== 39) {
    return false
  }
  if (isLifetimeOrLabelQuote(line, index, allowSingleQuoteStrings)) {
    return true
  }
  if (index === 0) {
    return false
  }
  const prev = line.charCodeAt(index - 1)
  if (prev === 38 /* & */) {
    return true
  }
  if (!isAsciiHexByte(prev) || !isAsciiHexByte(line.charCodeAt(index + 1))) {
    return false
  }
  // `u8'x'` is a UTF-8 char literal, not a digit separator.
  return !(
    index >= 2 &&
    line.charCodeAt(index - 2) === 117 /* u */ &&
    prev === 56 /* 8 */ &&
    line.charCodeAt(index + 2) === 39
  )
}

/**
 * Strip quoted string literals on a source line while preserving `//`, `/*`,
 * and optional `#` comments verbatim. Fast-returns `line` with zero allocations
 * when no ASCII quote byte is present.
 */
export function stripQuotedStringsOnLine(
  line: string,
  allowHashComments = false,
  allowSingleQuoteStrings = true,
): string {
  const firstSpecial = findFirstQuoteOrComment(line, allowHashComments)
  if (firstSpecial === -1) {
    return line
  }

  const len = line.length
  let out = ''
  let spanStart = 0
  let i = firstSpecial
  while (i < len) {
    const code = line.charCodeAt(i)
    if (
      code < 128 &&
      ASCII_QUOTE_MASK[code] === 1 &&
      !isNonLiteralSingleQuote(line, i, allowSingleQuoteStrings)
    ) {
      out += `${line.slice(spanStart, i)} `
      i = skipQuotedLiteral(line, i, code)
      spanStart = i
      continue
    }
    const step = commentEndOrLineStop(line, i, allowHashComments)
    if (step.stopLine) {
      return spanStart === 0 ? line : out + line.slice(spanStart)
    }
    i = step.nextIndex
  }
  return spanStart === 0 ? line : out + line.slice(spanStart)
}

function lineMayContainCoveragePragma(rawLine: string): boolean {
  return (
    rawLine.includes('ignore') ||
    rawLine.includes('_EXCL_') ||
    rawLine.includes('coverage')
  )
}

function matchCoveragePragma(
  rawLineText: string,
  prevLineText: string,
  allowSingleQuoteStrings: boolean,
): {
  kind: CoverageIgnoreKind
  scope: 'line' | 'next' | 'start' | 'stop' | 'file'
  reason: string
} | null {
  if (!lineMayContainCoveragePragma(rawLineText)) {
    return null
  }
  const lineText = stripQuotedStringsOnLine(
    rawLineText,
    false,
    allowSingleQuoteStrings,
  )
  const jsHit = matchJsCoveragePragma(lineText)
  if (jsHit) {
    return jsHit
  }
  const lcovMatch = LCOV_RE.exec(lineText)
  if (lcovMatch) {
    const kind: CoverageIgnoreKind =
      lcovMatch[1] === 'LCOV' ? 'lcov-excl' : 'gcovr-excl'
    const action = lcovMatch[2]!
    const scope = action.endsWith('START')
      ? 'start'
      : action.endsWith('STOP')
        ? 'stop'
        : 'line'
    return { kind, scope, reason: cleanPragmaReason(lcovMatch[3] ?? '') }
  }
  const rustMatch = RUST_COV_RE.exec(lineText)
  if (!rustMatch) {
    return null
  }
  const inlineReason = cleanPragmaReason(rustMatch[1] ?? '')
  const prevComment = /^\s*\/\/\s*(.+)$/u.exec(prevLineText)?.[1]?.trim() ?? ''
  return {
    kind: 'rust-coverage-off',
    scope: 'next',
    reason: inlineReason || prevComment,
  }
}

export function scanCoverageIgnoresInFile(
  relPath: string,
  text: string,
  rootDir: string,
  minReasonLength = DEFAULT_COVER_MIN_REASON_LEN,
): {
  ignores: CoverageIgnoreRecord[]
  issues: CoverageIgnoreIssue[]
} {
  if (
    !text.includes('ignore') &&
    !text.includes('_EXCL_') &&
    !text.includes('coverage')
  ) {
    return { ignores: [], issues: [] }
  }

  const allowSingleQuoteStrings = /\.[cm]?[jt]s$/u.test(relPath)
  const lines = text.split('\n')
  const ignores: CoverageIgnoreRecord[] = []
  const issues: CoverageIgnoreIssue[] = []
  let openStarts: Array<{ line: number; kind: CoverageIgnoreKind }> = []

  for (let i = 0, { length } = lines; i < length; i += 1) {
    const lineNum = i + 1
    const pragma = matchCoveragePragma(
      lines[i]!,
      i > 0 ? lines[i - 1]! : '',
      allowSingleQuoteStrings,
    )
    if (!pragma) {
      continue
    }

    if (pragma.scope === 'stop') {
      const idx = openStarts.findLastIndex(s => s.kind === pragma.kind)
      if (idx === -1) {
        issues.push({
          file: relPath,
          line: lineNum,
          kind: 'orphan-stop',
          message: `Orphan ${pragma.kind} stop without matching start.`,
        })
      } else {
        openStarts = openStarts.toSpliced(idx, 1)
      }
      continue
    }

    if (pragma.scope === 'start') {
      openStarts.push({ line: lineNum, kind: pragma.kind })
    }

    const hasReason = pragma.reason.length >= minReasonLength
    ignores.push({
      file: relPath,
      line: lineNum,
      kind: pragma.kind,
      scope: pragma.scope,
      reason: pragma.reason,
      hasReason,
    })

    for (const ref of extractCoverReasonRefs(pragma.reason)) {
      if (!existsSync(path.resolve(rootDir, ref))) {
        issues.push({
          file: relPath,
          line: lineNum,
          kind: 'broken-citation',
          message: `Cited repo path "${ref}" in coverage ignore reason no longer exists.`,
        })
      }
    }
  }

  for (const unclosed of openStarts) {
    issues.push({
      file: relPath,
      line: unclosed.line,
      kind: 'unclosed-start',
      message: `Unclosed ${unclosed.kind} start block (missing matching stop).`,
    })
  }

  return { ignores, issues }
}

export function normalizeTestCaseName(raw: string): string {
  return raw
    .replace(/^test[_-]?/iu, '')
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .toLowerCase()
}

export function scanDuplicatedPortTests(
  rootDir: string,
  portTestRoots: readonly string[],
  cache?: CanonScanCache,
): DuplicatedPortTest[] {
  if (portTestRoots.length < 2) {
    return []
  }
  const groups = new Map<
    string,
    Array<{ port: string; file: string; line: number; rawName: string }>
  >()

  for (const rawPortRoot of portTestRoots) {
    const port = toPosix(rawPortRoot).replace(/\/+$/u, '')
    const files = collectFilesUnder(
      rootDir,
      [port],
      true,
      cache ? { cache } : undefined,
    )
    for (const relFile of files) {
      const matcher = TEST_FN_PATTERNS.find(p => p.testFile(relFile))
      if (!matcher) {
        continue
      }
      const lines = readCanonFileCached(rootDir, relFile, cache).split('\n')
      for (let i = 0, { length } = lines; i < length; i += 1) {
        const m = matcher.re.exec(lines[i]!)
        if (!m) {
          continue
        }
        const rawName = m[1]!
        const normalized = normalizeTestCaseName(rawName)
        if (normalized.length < 6) {
          continue
        }
        const list = groups.get(normalized) ?? []
        list.push({ port, file: relFile, line: i + 1, rawName })
        groups.set(normalized, list)
      }
    }
  }

  const duplicates: DuplicatedPortTest[] = []
  for (const [normalizedName, occurrences] of groups.entries()) {
    const ports = [...new Set(occurrences.map(o => o.port))].toSorted()
    if (ports.length >= 2) {
      duplicates.push({ normalizedName, ports, occurrences })
    }
  }
  return duplicates.toSorted((a, b) =>
    a.normalizedName.localeCompare(b.normalizedName),
  )
}

interface ParsedCoverageSummary {
  readonly linePct: number
  readonly flooredLinePct: number
  readonly hasBranches: boolean
  readonly hasExecutableBranches: boolean
  readonly branchPct: number
  readonly flooredBranchPct: number
}

function isValidCoveragePct(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 100
  )
}

function isValidCountPair(covered: unknown, total: unknown): boolean {
  return (
    typeof covered === 'number' &&
    typeof total === 'number' &&
    Number.isSafeInteger(covered) &&
    Number.isSafeInteger(total) &&
    total >= 0 &&
    covered >= 0 &&
    covered <= total
  )
}

export function floorCoverageSummaryRatio(
  covered: number,
  total: number,
): { readonly pct: number; readonly flooredPct: number } {
  if (total === 0) {
    return { pct: 100, flooredPct: 100 }
  }
  const pct = (covered * 100) / total
  let bps = Number((BigInt(covered) * 10_000n) / BigInt(total))
  let flooredPct = bps / 100
  if (pct < flooredPct && bps > 0) {
    bps -= 1
    flooredPct = bps / 100
  }
  return { pct, flooredPct }
}

function floorCoverageSummaryPct(pct: number): {
  readonly pct: number
  readonly flooredPct: number
} {
  let bps = Math.min(10_000, Math.trunc(pct * 100 + 1e-9))
  let flooredPct = bps / 100
  if (pct < flooredPct && bps > 0) {
    bps -= 1
    flooredPct = bps / 100
  }
  return { pct, flooredPct }
}

function parseMetricBlock(
  metric: unknown,
  requireNonEmptyTotal: boolean,
): {
  readonly pct: number
  readonly flooredPct: number
  readonly hasExecutableItems: boolean
} | null {
  if (typeof metric !== 'object' || metric === null) {
    return null
  }
  const rec = metric as Record<string, unknown>
  if (isValidCountPair(rec['covered'], rec['total'])) {
    const total = rec['total'] as number
    if (requireNonEmptyTotal && total === 0) {
      return null
    }
    const ratio = floorCoverageSummaryRatio(rec['covered'] as number, total)
    return {
      pct: ratio.pct,
      flooredPct: ratio.flooredPct,
      hasExecutableItems: total > 0,
    }
  }
  if (isValidCoveragePct(rec['pct'])) {
    const ratio = floorCoverageSummaryPct(rec['pct'])
    return {
      pct: ratio.pct,
      flooredPct: ratio.flooredPct,
      hasExecutableItems: true,
    }
  }
  return null
}

function parseNativeSummaryRecord(
  doc: Record<string, unknown>,
): ParsedCoverageSummary | null {
  if (isValidCountPair(doc['hitLines'], doc['totalLines'])) {
    const totalLines = doc['totalLines'] as number
    if (totalLines === 0) {
      return null
    }
    const line = floorCoverageSummaryRatio(
      doc['hitLines'] as number,
      totalLines,
    )
    return {
      linePct: line.pct,
      flooredLinePct: line.flooredPct,
      hasBranches: false,
      hasExecutableBranches: false,
      branchPct: -1,
      flooredBranchPct: -1,
    }
  }
  const pctCandidate =
    doc['linePercent'] ?? doc['coveragePercent'] ?? doc['functionPercent']
  if (isValidCoveragePct(pctCandidate)) {
    const line = floorCoverageSummaryPct(pctCandidate)
    return {
      linePct: line.pct,
      flooredLinePct: line.flooredPct,
      hasBranches: false,
      hasExecutableBranches: false,
      branchPct: -1,
      flooredBranchPct: -1,
    }
  }
  return null
}

export function parseCoverageSummaryTotals(
  rawText: string,
): ParsedCoverageSummary | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null
  }
  const doc = parsed as Record<string, unknown>
  const totalBlock = doc['total']
  if (typeof totalBlock === 'object' && totalBlock !== null) {
    const totalRec = totalBlock as Record<string, unknown>
    const lines = parseMetricBlock(totalRec['lines'], true)
    if (!lines) {
      return null
    }
    const branches = parseMetricBlock(totalRec['branches'], false)
    return {
      linePct: lines.pct,
      flooredLinePct: lines.flooredPct,
      hasBranches: branches !== null,
      hasExecutableBranches: branches !== null && branches.hasExecutableItems,
      branchPct: branches ? branches.pct : -1,
      flooredBranchPct: branches ? branches.flooredPct : -1,
    }
  }
  return parseNativeSummaryRecord(doc)
}

function defaultCombinedSummaryRel(): string {
  return `.cache/coverage/${process.platform}-${process.arch}/combined/coverage-summary.json`
}

function computeNextBranchFloor(
  minBranchPct: number,
  autoInitBranches: boolean,
  parsed: ParsedCoverageSummary,
): number {
  if (!parsed.hasExecutableBranches) {
    return minBranchPct
  }
  if (minBranchPct >= 0) {
    return Math.max(minBranchPct, parsed.flooredBranchPct)
  }
  return autoInitBranches ? parsed.flooredBranchPct : -1
}

function absentMeasuredFloor(
  scope: string,
  summaryRel: string,
  isTopLevel: boolean,
  minLinePct: number,
  minBranchPct: number,
): MeasuredCoverageFloor {
  return {
    scope,
    summaryPath: summaryRel,
    isTopLevel,
    present: false,
    linePct: -1,
    branchPct: -1,
    flooredLinePct: -1,
    flooredBranchPct: -1,
    minLinePct,
    minBranchPct,
    nextMinLinePct: minLinePct,
    nextMinBranchPct: minBranchPct,
    canRatchet: false,
  }
}

function checkMeasuredFloorViolations(
  label: string,
  minLinePct: number,
  minBranchPct: number,
  parsed: ParsedCoverageSummary,
  violations: string[],
): void {
  if (minLinePct >= 0 && parsed.linePct < minLinePct) {
    violations.push(
      `Coverage lines for "${label}" (${parsed.linePct.toFixed(2)}%) dropped below floor (${minLinePct}%)`,
    )
  }
  if (
    minBranchPct >= 0 &&
    (!parsed.hasBranches || parsed.branchPct < minBranchPct)
  ) {
    const measuredLabel = parsed.hasBranches
      ? `${parsed.branchPct.toFixed(2)}%`
      : 'n/a'
    violations.push(
      `Coverage branches for "${label}" (${measuredLabel}) dropped below floor (${minBranchPct}%)`,
    )
  }
}

function didFloorAdvance(prevMin: number, nextMin: number): boolean {
  return nextMin >= 0 && (prevMin < 0 || nextMin > prevMin)
}

function evaluateSingleCoverageFloor(options: {
  readonly rootDir: string
  readonly scope: string
  readonly isTopLevel: boolean
  readonly summaryRel: string
  readonly minLinePct: number
  readonly minBranchPct: number
  readonly autoInitBranches: boolean
  readonly requireSummary: boolean
  readonly violations: string[]
}): MeasuredCoverageFloor {
  const {
    rootDir,
    scope,
    isTopLevel,
    summaryRel,
    minLinePct,
    minBranchPct,
    autoInitBranches,
    requireSummary,
    violations,
  } = options
  if (!summaryRel || !existsSync(path.resolve(rootDir, summaryRel))) {
    if (requireSummary) {
      const detail = summaryRel || '(unconfigured coverageSummaries path)'
      violations.push(
        `Missing required coverage summary for "${scope}": ${detail}`,
      )
    }
    return absentMeasuredFloor(
      scope,
      summaryRel,
      isTopLevel,
      minLinePct,
      minBranchPct,
    )
  }
  const parsed = parseCoverageSummaryTotals(
    readFileSync(path.resolve(rootDir, summaryRel), 'utf8'),
  )
  if (!parsed) {
    violations.push(`Invalid coverage summary for "${scope}" in ${summaryRel}`)
    return absentMeasuredFloor(
      scope,
      summaryRel,
      isTopLevel,
      minLinePct,
      minBranchPct,
    )
  }
  checkMeasuredFloorViolations(
    isTopLevel ? summaryRel : scope,
    minLinePct,
    minBranchPct,
    parsed,
    violations,
  )
  const nextMinLinePct = Math.max(
    minLinePct >= 0 ? minLinePct : 0,
    parsed.flooredLinePct,
  )
  const nextMinBranchPct = computeNextBranchFloor(
    minBranchPct,
    autoInitBranches,
    parsed,
  )
  const canRatchet =
    didFloorAdvance(minLinePct, nextMinLinePct) ||
    didFloorAdvance(minBranchPct, nextMinBranchPct)
  return {
    scope,
    summaryPath: summaryRel,
    isTopLevel,
    present: true,
    linePct: parsed.linePct,
    branchPct: parsed.branchPct,
    flooredLinePct: parsed.flooredLinePct,
    flooredBranchPct: parsed.flooredBranchPct,
    minLinePct,
    minBranchPct,
    nextMinLinePct,
    nextMinBranchPct,
    canRatchet,
  }
}

function validateDeclaredFloorValues(
  label: string,
  minLinePct: unknown,
  minBranchPct: unknown,
  requireLine: boolean,
  violations: string[],
): { readonly valid: boolean; readonly line: number; readonly branch: number } {
  const lineMissing = minLinePct === undefined
  const branchMissing = minBranchPct === undefined
  const lineOk = lineMissing ? !requireLine : isValidCoveragePct(minLinePct)
  const branchOk = branchMissing || isValidCoveragePct(minBranchPct)
  if (!lineOk || !branchOk) {
    violations.push(`Invalid coverage floor configuration for ${label}`)
    return { valid: false, line: -1, branch: -1 }
  }
  return {
    valid: true,
    line: lineMissing ? -1 : (minLinePct as number),
    branch: branchMissing ? -1 : (minBranchPct as number),
  }
}

function evaluateTopLevelCoverageFloor(
  rootDir: string,
  budgetRel: string,
  budget: CanonCoverBudget | undefined,
  config: CanonCoverConfig,
  violations: string[],
): MeasuredCoverageFloor | null {
  const hasTopLevel =
    config.coverageSummaryPath !== undefined ||
    budget?.minLinePct !== undefined ||
    budget?.minBranchPct !== undefined
  if (!hasTopLevel) {
    return null
  }
  const validated = validateDeclaredFloorValues(
    budgetRel,
    budget?.minLinePct,
    budget?.minBranchPct,
    false,
    violations,
  )
  if (!validated.valid) {
    return null
  }
  return evaluateSingleCoverageFloor({
    rootDir,
    scope: 'total',
    isTopLevel: true,
    summaryRel: config.coverageSummaryPath ?? defaultCombinedSummaryRel(),
    minLinePct: validated.line,
    minBranchPct: validated.branch,
    autoInitBranches:
      budget?.minBranchPct === undefined &&
      config.coverageSummaryPath !== undefined,
    requireSummary: config.requireCoverageSummaries === true,
    violations,
  })
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function evaluateScopedCoverageFloorEntry(
  rootDir: string,
  budgetRel: string,
  scope: string,
  rawFloors: Readonly<Record<string, CanonCoverageFloorSpec>> | undefined,
  config: CanonCoverConfig,
  violations: string[],
): MeasuredCoverageFloor | null {
  const spec = rawFloors?.[scope]
  if (spec !== undefined && !isPlainRecord(spec)) {
    violations.push(
      `Invalid coverage floor configuration for ${budgetRel}#${scope}`,
    )
    return null
  }
  const validated = validateDeclaredFloorValues(
    `${budgetRel}#${scope}`,
    spec?.minLinePct,
    spec?.minBranchPct,
    spec !== undefined,
    violations,
  )
  if (!validated.valid) {
    return null
  }
  return evaluateSingleCoverageFloor({
    rootDir,
    scope,
    isTopLevel: false,
    summaryRel: config.coverageSummaries?.[scope] ?? '',
    minLinePct: validated.line,
    minBranchPct: validated.branch,
    autoInitBranches: spec === undefined,
    requireSummary: config.requireCoverageSummaries === true,
    violations,
  })
}

function evaluateConfiguredCoverageFloors(
  rootDir: string,
  budgetRel: string,
  budget: CanonCoverBudget | undefined,
  config: CanonCoverConfig,
  violations: string[],
): MeasuredCoverageFloor[] {
  const results: MeasuredCoverageFloor[] = []
  const topLevel = evaluateTopLevelCoverageFloor(
    rootDir,
    budgetRel,
    budget,
    config,
    violations,
  )
  if (topLevel) {
    results.push(topLevel)
  }
  const rawFloors = budget?.coverageFloors
  if (rawFloors !== undefined && !isPlainRecord(rawFloors)) {
    violations.push(`Invalid coverageFloors object in ${budgetRel}`)
    return results
  }
  const scopeSet = new Set<string>([
    ...Object.keys(rawFloors ?? {}),
    ...Object.keys(config.coverageSummaries ?? {}),
  ])
  for (const scope of [...scopeSet].toSorted()) {
    const entry = evaluateScopedCoverageFloorEntry(
      rootDir,
      budgetRel,
      scope,
      rawFloors,
      config,
      violations,
    )
    if (entry) {
      results.push(entry)
    }
  }
  return results
}

function evaluateMissingCoverBudget(
  rootDir: string,
  budgetRel: string,
  counts: {
    totalIgnores: number
    ignoredFiles: number
    unreasonedIgnores: number
    duplicatedPortTests: number
  },
  config: CanonCoverConfig,
): {
  readonly budgetCheck?: CanonCoverBudgetCheck
  readonly coverageFloors: MeasuredCoverageFloor[]
} {
  const violations: string[] = []
  const coverageFloors = evaluateConfiguredCoverageFloors(
    rootDir,
    budgetRel,
    undefined,
    config,
    violations,
  )
  const canRatchetUpward =
    violations.length === 0 && coverageFloors.some(f => f.canRatchet)
  if (violations.length === 0 && !canRatchetUpward) {
    return { coverageFloors }
  }
  return {
    budgetCheck: {
      budgetPath: budgetRel,
      budget: {
        schemaVersion: 1,
        maxCoverageIgnores: counts.totalIgnores,
        maxIgnoredFiles: counts.ignoredFiles,
        maxUnreasonedIgnores: counts.unreasonedIgnores,
        maxDuplicatedPortTests: counts.duplicatedPortTests,
      },
      violations,
      canRatchet: canRatchetUpward,
      canRatchetDownward: false,
      canRatchetUpward,
    },
    coverageFloors,
  }
}

function evaluateCoverBudget(
  rootDir: string,
  budgetRel: string,
  counts: {
    totalIgnores: number
    ignoredFiles: number
    unreasonedIgnores: number
    duplicatedPortTests: number
  },
  config: CanonCoverConfig,
): {
  readonly budgetCheck?: CanonCoverBudgetCheck
  readonly coverageFloors: MeasuredCoverageFloor[]
} {
  const budgetAbs = path.resolve(rootDir, budgetRel)
  if (!existsSync(budgetAbs)) {
    return evaluateMissingCoverBudget(rootDir, budgetRel, counts, config)
  }
  const budget = JSON.parse(readFileSync(budgetAbs, 'utf8')) as CanonCoverBudget
  const violations: string[] = []
  if (counts.totalIgnores > budget.maxCoverageIgnores) {
    violations.push(
      `Coverage ignores (${counts.totalIgnores}) exceed budget (${budget.maxCoverageIgnores})`,
    )
  }
  if (counts.ignoredFiles > budget.maxIgnoredFiles) {
    violations.push(
      `Files with coverage ignores (${counts.ignoredFiles}) exceed budget (${budget.maxIgnoredFiles})`,
    )
  }
  if (counts.unreasonedIgnores > budget.maxUnreasonedIgnores) {
    violations.push(
      `Unreasoned coverage ignores (${counts.unreasonedIgnores}) exceed budget (${budget.maxUnreasonedIgnores})`,
    )
  }
  if (counts.duplicatedPortTests > budget.maxDuplicatedPortTests) {
    violations.push(
      `Duplicated cross-port unit test names (${counts.duplicatedPortTests}) exceed budget (${budget.maxDuplicatedPortTests})`,
    )
  }
  const coverageFloors = evaluateConfiguredCoverageFloors(
    rootDir,
    budgetRel,
    budget,
    config,
    violations,
  )
  const canRatchetDownward =
    violations.length === 0 &&
    (counts.totalIgnores < budget.maxCoverageIgnores ||
      counts.ignoredFiles < budget.maxIgnoredFiles ||
      counts.unreasonedIgnores < budget.maxUnreasonedIgnores ||
      counts.duplicatedPortTests < budget.maxDuplicatedPortTests)
  const canRatchetUpward =
    violations.length === 0 && coverageFloors.some(f => f.canRatchet)
  const canRatchet = canRatchetDownward || canRatchetUpward
  return {
    budgetCheck: {
      budgetPath: budgetRel,
      budget,
      violations,
      canRatchet,
      canRatchetDownward,
      canRatchetUpward,
    },
    coverageFloors,
  }
}

export function formatCanonCoverFloorAdvances(
  floors: readonly MeasuredCoverageFloor[],
): string[] {
  const advances: string[] = []
  for (let i = 0, { length } = floors; i < length; i += 1) {
    const floor = floors[i]!
    if (!floor.canRatchet) {
      continue
    }
    const parts: string[] = []
    if (floor.minLinePct < 0 || floor.nextMinLinePct > floor.minLinePct) {
      const from = floor.minLinePct >= 0 ? `${floor.minLinePct}%` : 'unlocked'
      parts.push(`lines ${from} -> ${floor.nextMinLinePct}%`)
    }
    if (
      floor.nextMinBranchPct >= 0 &&
      (floor.minBranchPct < 0 || floor.nextMinBranchPct > floor.minBranchPct)
    ) {
      const from =
        floor.minBranchPct >= 0 ? `${floor.minBranchPct}%` : 'unlocked'
      parts.push(`branches ${from} -> ${floor.nextMinBranchPct}%`)
    }
    if (parts.length > 0) {
      advances.push(`${floor.scope}: ${parts.join(', ')}`)
    }
  }
  return advances
}

function collectScannedIgnores(
  rootDir: string,
  files: readonly string[],
  minReasonLength: number,
  cache?: CanonScanCache,
): {
  readonly ignores: CoverageIgnoreRecord[]
  readonly issues: CoverageIgnoreIssue[]
  readonly ignoredFiles: number
} {
  const ignores: CoverageIgnoreRecord[] = []
  const issues: CoverageIgnoreIssue[] = []
  const filesWithIgnores = new Set<string>()
  for (const relFile of files) {
    const text = readCanonFileCached(rootDir, relFile, cache)
    const scanned = scanCoverageIgnoresInFile(
      relFile,
      text,
      rootDir,
      minReasonLength,
    )
    if (scanned.ignores.length > 0) {
      filesWithIgnores.add(relFile)
    }
    ignores.push(...scanned.ignores)
    issues.push(...scanned.issues)
  }
  return { ignores, issues, ignoredFiles: filesWithIgnores.size }
}

export function runCanonCoverAudit(
  rootDir: string,
  config: CanonCoverConfig = {},
  cache?: CanonScanCache,
): CanonCoverReport {
  const scanRoots = config.scanRoots ?? DEFAULT_SCAN_ROOTS
  const minReasonLength = config.minReasonLength ?? DEFAULT_COVER_MIN_REASON_LEN
  const budgetRel = config.budgetPath ?? DEFAULT_COVER_BUDGET_REL
  const files = collectFilesUnder(
    rootDir,
    scanRoots,
    false,
    cache ? { cache } : undefined,
  )
  const { ignores, issues, ignoredFiles } = collectScannedIgnores(
    rootDir,
    files,
    minReasonLength,
    cache,
  )

  const sharedTestFiles = config.sharedTestFiles ?? []
  const missingSharedTestFiles = sharedTestFiles.filter(
    rel => !existsSync(path.resolve(rootDir, rel)),
  )
  const duplicatedPortTests = scanDuplicatedPortTests(
    rootDir,
    config.portTestRoots ?? [],
    cache,
  )
  const unreasonedIgnores = ignores.filter(i => !i.hasReason).length
  const { budgetCheck, coverageFloors } = evaluateCoverBudget(
    rootDir,
    budgetRel,
    {
      totalIgnores: ignores.length,
      ignoredFiles,
      unreasonedIgnores,
      duplicatedPortTests: duplicatedPortTests.length,
    },
    config,
  )
  const budgetViolations = budgetCheck?.violations ?? []
  const ok =
    issues.length === 0 &&
    missingSharedTestFiles.length === 0 &&
    budgetViolations.length === 0

  return {
    ok,
    scannedFiles: files.length,
    totalIgnores: ignores.length,
    ignoredFiles,
    unreasonedIgnores,
    sharedTestFilesChecked: sharedTestFiles.length,
    missingSharedTestFiles,
    duplicatedPortTests,
    ignores,
    issues,
    ...(coverageFloors.length > 0 ? { coverageFloors } : {}),
    ...(budgetCheck ? { budgetCheck } : {}),
  }
}

function mergeScopedRatchetSpec(
  prev: CanonCoverageFloorSpec | undefined,
  floor: MeasuredCoverageFloor,
): CanonCoverageFloorSpec {
  const minLinePct = Math.max(prev?.minLinePct ?? 0, floor.nextMinLinePct)
  const prevBranch = prev?.minBranchPct ?? -1
  if (prevBranch < 0 && floor.nextMinBranchPct < 0) {
    return { minLinePct }
  }
  const minBranchPct = Math.max(
    prevBranch >= 0 ? prevBranch : 0,
    floor.nextMinBranchPct >= 0 ? floor.nextMinBranchPct : 0,
  )
  return { minLinePct, minBranchPct }
}

function mergeOptionalRatchetPct(
  prev: number | undefined,
  next: number,
): number | undefined {
  return next >= 0 ? Math.max(prev ?? 0, next) : prev
}

function buildRatchetedFloorFields(
  existing: CanonCoverBudget | undefined,
  floors: readonly MeasuredCoverageFloor[],
): Pick<CanonCoverBudget, 'minLinePct' | 'minBranchPct' | 'coverageFloors'> {
  let minLinePct = existing?.minLinePct
  let minBranchPct = existing?.minBranchPct
  const scopedMap: Record<string, CanonCoverageFloorSpec> = {
    ...existing?.coverageFloors,
  }
  for (let i = 0, { length } = floors; i < length; i += 1) {
    const floor = floors[i]!
    if (floor.isTopLevel) {
      minLinePct = mergeOptionalRatchetPct(minLinePct, floor.nextMinLinePct)
      minBranchPct = mergeOptionalRatchetPct(
        minBranchPct,
        floor.nextMinBranchPct,
      )
    } else if (floor.nextMinLinePct >= 0) {
      scopedMap[floor.scope] = mergeScopedRatchetSpec(
        scopedMap[floor.scope],
        floor,
      )
    }
  }
  const sortedScopes = Object.keys(scopedMap).toSorted()
  const coverageFloors =
    sortedScopes.length > 0
      ? Object.fromEntries(sortedScopes.map(k => [k, scopedMap[k]!]))
      : undefined
  return {
    ...(minLinePct !== undefined ? { minLinePct } : {}),
    ...(minBranchPct !== undefined ? { minBranchPct } : {}),
    ...(coverageFloors ? { coverageFloors } : {}),
  }
}

export function ratchetCanonCoverBudget(
  rootDir: string,
  report: CanonCoverReport,
  budgetRel = DEFAULT_COVER_BUDGET_REL,
): { ok: boolean; message: string } {
  if (
    report.issues.length > 0 ||
    report.missingSharedTestFiles.length > 0 ||
    (report.budgetCheck && report.budgetCheck.violations.length > 0)
  ) {
    return {
      ok: false,
      message:
        'Cannot ratchet cover canon budget while issues, missing shared tests, or budget violations remain.',
    }
  }
  const floorFields = buildRatchetedFloorFields(
    report.budgetCheck?.budget,
    report.coverageFloors ?? [],
  )
  const nextBudget: CanonCoverBudget = {
    schemaVersion: 1,
    maxCoverageIgnores: report.totalIgnores,
    maxIgnoredFiles: report.ignoredFiles,
    maxUnreasonedIgnores: report.unreasonedIgnores,
    maxDuplicatedPortTests: report.duplicatedPortTests.length,
    ...floorFields,
  }
  const budgetAbs = path.resolve(rootDir, budgetRel)
  mkdirSync(path.dirname(budgetAbs), { recursive: true })
  writeFileSync(budgetAbs, `${JSON.stringify(nextBudget, null, 2)}\n`, 'utf8')
  const advances = formatCanonCoverFloorAdvances(report.coverageFloors ?? [])
  const floorSuffix =
    advances.length > 0 ? `, coverageFloors=[${advances.join('; ')}]` : ''
  return {
    ok: true,
    message: `Ratcheted ${budgetRel} to ignores=${nextBudget.maxCoverageIgnores}, files=${nextBudget.maxIgnoredFiles}, unreasoned=${nextBudget.maxUnreasonedIgnores}, duplicatedTests=${nextBudget.maxDuplicatedPortTests}${floorSuffix}.`,
  }
}

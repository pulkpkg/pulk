/**
 * @file Pulk Coverage Canon (`canon:cover`): audits coverage-ignore hygiene,
 *   stale/unclosed coverage pragmas, broken reason citations, DRY cross-port
 *   unit-test reuse, and downward-only floor budgets
 *   (`data/cover/budget.json`).
 */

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

export interface CanonCoverBudget {
  readonly schemaVersion: 1
  readonly maxCoverageIgnores: number
  readonly maxIgnoredFiles: number
  readonly maxUnreasonedIgnores: number
  readonly maxDuplicatedPortTests: number
}

export interface CanonCoverBudgetCheck {
  readonly budgetPath: string
  readonly budget: CanonCoverBudget
  readonly violations: readonly string[]
  readonly canRatchet: boolean
}

export interface CanonCoverConfig {
  readonly enabled?: boolean
  readonly budgetPath?: string
  readonly scanRoots?: readonly string[]
  readonly sharedTestFiles?: readonly string[]
  readonly portTestRoots?: readonly string[]
  readonly minReasonLength?: number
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
  readonly budgetCheck?: CanonCoverBudgetCheck
}

const DEFAULT_SCAN_ROOTS = ['src', 'scripts', 'lang', 'npm', 'wasm', 'packages']

const SKIP_DIRS = new Set([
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

const CODE_EXTS = new Set([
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
  '.h',
  '.hpp',
  '.blood',
  '.rt',
])

const REASON_REPO_PATH_RE =
  /(?:^|[\s(`'"])((?:lang|test|scripts|npm|wasm|docs|agents|bench|fuzz|data|\.config|\.pulk|build-infra|parser-infra|packages|src)\/[A-Za-z0-9_@./-]+\.[A-Za-z0-9]+)/gu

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
    testFile: rel => rel.endsWith('.rs'),
    re: /^\s*(?:async\s+)?fn\s+(test_[a-zA-Z0-9_]+)\s*\(/u,
  },
  {
    testFile: rel => rel.endsWith('_test.go'),
    re: /^\s*func\s+(Test[A-Z][a-zA-Z0-9_]*)\s*\(/u,
  },
  {
    testFile: rel =>
      rel.endsWith('.cpp') || rel.endsWith('.cc') || rel.endsWith('.hpp'),
    re: /^\s*(?:void|bool|static\s+void)\s+(test_[a-zA-Z0-9_]+)\s*\(/u,
  },
  {
    testFile: rel =>
      rel.includes('.test.') &&
      (rel.endsWith('.ts') ||
        rel.endsWith('.mts') ||
        rel.endsWith('.js') ||
        rel.endsWith('.mjs')),
    re: /^\s*(?:it|test)\s*\(\s*['"`]([^'"`]{4,80})['"`]/u,
  },
]

function toPosix(rel: string): string {
  return rel.replace(/\\/gu, '/')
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

function isSkippedTestFile(name: string): boolean {
  return (
    name.includes('.test.') ||
    name.endsWith('_test.go') ||
    name.endsWith('_test.cpp') ||
    name.endsWith('_test.rs')
  )
}

function shouldCollectFile(
  entryName: string,
  nextRel: string,
  includeTests: boolean,
): boolean {
  const ext = path.extname(entryName)
  if (!CODE_EXTS.has(ext) || nextRel.includes('.generated.')) {
    return false
  }
  return includeTests || !isSkippedTestFile(entryName)
}

function collectFilesUnder(
  rootDir: string,
  relRoots: readonly string[],
  includeTests: boolean,
): string[] {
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
        shouldCollectFile(entry.name, nextRel, includeTests)
      ) {
        results.push(toPosix(nextRel))
      }
    }
  }
  for (const rel of relRoots) {
    const abs = path.resolve(rootDir, rel)
    if (existsSync(abs)) {
      visit(abs, toPosix(rel).replace(/\/+$/u, ''))
    }
  }
  return results.toSorted()
}

function cleanPragmaReason(rawTail: string): string {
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

function skipQuotedLiteral(line: string, start: number, quote: string): number {
  let i = start + 1
  while (i < line.length) {
    const ch = line[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === quote) {
      return i + 1
    }
    i += 1
  }
  return line.length
}

function stripQuotedStringsOnLine(line: string): string {
  let out = ''
  let i = 0
  while (i < line.length) {
    const ch = line[i]!
    const next = line[i + 1]
    if (ch === '/' && next === '/') {
      return out + line.slice(i)
    }
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2)
      const sliceEnd = end === -1 ? line.length : end + 2
      out += line.slice(i, sliceEnd)
      i = sliceEnd
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipQuotedLiteral(line, i, ch)
      out += ' '
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function matchCoveragePragma(
  rawLineText: string,
  prevLineText: string,
): {
  kind: CoverageIgnoreKind
  scope: 'line' | 'next' | 'start' | 'stop' | 'file'
  reason: string
} | null {
  const lineText = stripQuotedStringsOnLine(rawLineText)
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
    !text.includes('coverage(off)')
  ) {
    return { ignores: [], issues: [] }
  }

  const lines = text.split('\n')
  const ignores: CoverageIgnoreRecord[] = []
  const issues: CoverageIgnoreIssue[] = []
  let openStarts: Array<{ line: number; kind: CoverageIgnoreKind }> = []

  for (let i = 0, { length } = lines; i < length; i += 1) {
    const lineNum = i + 1
    const pragma = matchCoveragePragma(lines[i]!, i > 0 ? lines[i - 1]! : '')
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
    const files = collectFilesUnder(rootDir, [port], true)
    for (const relFile of files) {
      const matcher = TEST_FN_PATTERNS.find(p => p.testFile(relFile))
      if (!matcher) {
        continue
      }
      const lines = readFileSync(path.resolve(rootDir, relFile), 'utf8').split(
        '\n',
      )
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

function evaluateCoverBudget(
  rootDir: string,
  budgetRel: string,
  counts: {
    totalIgnores: number
    ignoredFiles: number
    unreasonedIgnores: number
    duplicatedPortTests: number
  },
): CanonCoverBudgetCheck | undefined {
  const budgetAbs = path.resolve(rootDir, budgetRel)
  if (!existsSync(budgetAbs)) {
    return undefined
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
  const canRatchet =
    violations.length === 0 &&
    (counts.totalIgnores < budget.maxCoverageIgnores ||
      counts.ignoredFiles < budget.maxIgnoredFiles ||
      counts.unreasonedIgnores < budget.maxUnreasonedIgnores ||
      counts.duplicatedPortTests < budget.maxDuplicatedPortTests)
  return { budgetPath: budgetRel, budget, violations, canRatchet }
}

export function runCanonCoverAudit(
  rootDir: string,
  config: CanonCoverConfig = {},
): CanonCoverReport {
  const scanRoots = config.scanRoots ?? DEFAULT_SCAN_ROOTS
  const minReasonLength = config.minReasonLength ?? DEFAULT_COVER_MIN_REASON_LEN
  const budgetRel = config.budgetPath ?? DEFAULT_COVER_BUDGET_REL
  const files = collectFilesUnder(rootDir, scanRoots, false)

  const ignores: CoverageIgnoreRecord[] = []
  const issues: CoverageIgnoreIssue[] = []
  const filesWithIgnores = new Set<string>()

  for (const relFile of files) {
    const text = readFileSync(path.resolve(rootDir, relFile), 'utf8')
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

  const sharedTestFiles = config.sharedTestFiles ?? []
  const missingSharedTestFiles = sharedTestFiles.filter(
    rel => !existsSync(path.resolve(rootDir, rel)),
  )
  const duplicatedPortTests = scanDuplicatedPortTests(
    rootDir,
    config.portTestRoots ?? [],
  )
  const unreasonedIgnores = ignores.filter(i => !i.hasReason).length
  const budgetCheck = evaluateCoverBudget(rootDir, budgetRel, {
    totalIgnores: ignores.length,
    ignoredFiles: filesWithIgnores.size,
    unreasonedIgnores,
    duplicatedPortTests: duplicatedPortTests.length,
  })
  const budgetViolations = budgetCheck?.violations ?? []

  const ok =
    issues.length === 0 &&
    missingSharedTestFiles.length === 0 &&
    budgetViolations.length === 0

  return {
    ok,
    scannedFiles: files.length,
    totalIgnores: ignores.length,
    ignoredFiles: filesWithIgnores.size,
    unreasonedIgnores,
    sharedTestFilesChecked: sharedTestFiles.length,
    missingSharedTestFiles,
    duplicatedPortTests,
    ignores,
    issues,
    ...(budgetCheck ? { budgetCheck } : {}),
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
  const nextBudget: CanonCoverBudget = {
    schemaVersion: 1,
    maxCoverageIgnores: report.totalIgnores,
    maxIgnoredFiles: report.ignoredFiles,
    maxUnreasonedIgnores: report.unreasonedIgnores,
    maxDuplicatedPortTests: report.duplicatedPortTests.length,
  }
  const budgetAbs = path.resolve(rootDir, budgetRel)
  mkdirSync(path.dirname(budgetAbs), { recursive: true })
  writeFileSync(budgetAbs, `${JSON.stringify(nextBudget, null, 2)}\n`, 'utf8')
  return {
    ok: true,
    message: `Ratcheted ${budgetRel} to ignores=${nextBudget.maxCoverageIgnores}, files=${nextBudget.maxIgnoredFiles}, unreasoned=${nextBudget.maxUnreasonedIgnores}, duplicatedTests=${nextBudget.maxDuplicatedPortTests}.`,
  }
}

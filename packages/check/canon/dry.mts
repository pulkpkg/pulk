/**
 * @file Pulk DRY Canon (`canon:dry`): audits shared constants, static lookup
 *   tables, and pluggable inline-literal floor rules across 6 languages (`go`,
 *   `cpp`, `blood`, `rattle`, `rust`, `js_ts`), validates coverage-style inline
 *   floor-excuse pragmas (`canon: ignore* -- <reason>`), computes exact
 *   floor-proximity breakdowns, and ratchets downward-only floor budgets
 *   (`data/dry/budget.json`).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  DEFAULT_SCAN_ROOTS,
  cleanPragmaReason,
  collectFilesUnder,
  extractCoverReasonRefs,
  isNonLiteralSingleQuote,
  readCanonFileCached,
  toPosix,
  type CanonScanCache,
} from './cover.mts'

export const DEFAULT_DRY_BUDGET_REL = 'data/dry/budget.json'
export const DEFAULT_DRY_MIN_REASON_LEN = 12

export const DRY_PLACEHOLDER_REASON_RE =
  /^(?:todo|tbd|fixme|ignore|none|n\/a|xyz|placeholder|because)\b/iu

export type CanonDryLang = 'go' | 'cpp' | 'blood' | 'rattle' | 'rust' | 'js_ts'

export const CANON_DRY_LANG_ORDER: readonly CanonDryLang[] = [
  'go',
  'cpp',
  'blood',
  'rattle',
  'rust',
  'js_ts',
]

export type DryExcuseScope = 'line' | 'next' | 'start' | 'stop' | 'file'

export type DryExcuseIssueKind =
  | 'unreasoned-excuse'
  | 'placeholder-reason'
  | 'unknown-rule'
  | 'orphan-stop'
  | 'unclosed-start'
  | 'nested-start'
  | 'redundant-excuse'
  | 'empty-excuse'
  | 'unused-excuse'
  | 'broken-citation'

export interface DryExcuseRecord {
  readonly file: string
  readonly line: number
  readonly scope: Exclude<DryExcuseScope, 'stop'>
  readonly rule: string
  readonly reason: string
  readonly hasReason: boolean
  readonly excusedLines: readonly number[]
  readonly symbols: readonly string[]
  readonly usedCount?: number
}

export interface DryExcuseIssue {
  readonly file: string
  readonly line: number
  readonly kind: DryExcuseIssueKind
  readonly message: string
}

export interface CanonLexedLine {
  readonly code: string
  readonly braceDelta: number
  readonly parenBracketDelta?: number
  readonly hasTopLevelAssign?: boolean
  readonly trailingComment: string | null
  readonly pragmaComments: readonly string[]
}

export interface CanonDryRule<TSite extends string = CanonDryLang> {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly sites?: readonly TSite[]
  readonly sharedCount?: () => number
  readonly siteSharedCount?: (site: TSite) => number
  readonly matchLine: (
    code: string,
    relPath: string,
    site: TSite,
  ) => string | null
}

export interface CanonDryRuleHit<TSite extends string = CanonDryLang> {
  readonly ruleId: string
  readonly site: TSite
  readonly file: string
  readonly line: number
  readonly match: string
  readonly snippet: string
  readonly excuse: {
    readonly line: number
    readonly scope: Exclude<DryExcuseScope, 'stop'>
    readonly reason: string
  } | null
}

export interface CanonDryRuleSummary {
  readonly ruleId: string
  readonly name: string
  readonly shared: number
  readonly rawHits: number
  readonly excusedHits: number
  readonly unexcusedHits: number
  readonly floorProximityPct: number
  readonly atFloor: boolean
}

export type ConstantOccurrenceRole =
  | 'canonical'
  | 'excused-duplicate'
  | 'unexcused-duplicate'

export interface ConstantOccurrence {
  readonly file: string
  readonly line: number
  readonly lang: CanonDryLang
  readonly scope: string
  readonly rawName: string
  readonly rawValue: string
  readonly excused: boolean
  readonly role: ConstantOccurrenceRole
}

export interface DuplicatedConstantGroup {
  readonly normalizedName: string
  readonly normalizedValue: string
  readonly languages: readonly CanonDryLang[]
  readonly excusedDuplicates: number
  readonly unexcusedDuplicates: number
  readonly occurrences: readonly ConstantOccurrence[]
}

export interface CanonDryBucketFloor {
  readonly key: string
  readonly files: number
  readonly generatedConstants: number
  readonly constants: number
  readonly canonicalConstants: number
  readonly excusedDuplicates: number
  readonly unexcusedDuplicates: number
  readonly excusedDirectives: number
  readonly excusedLines: number
  readonly effectiveFloor: number
  readonly distanceToFloor: number
  readonly floorProximityPct: number
}

export interface CanonDryFloorSummary {
  readonly generatedConstants: number
  readonly handAuthoredConstants: number
  readonly uniqueConstants: number
  readonly excusedDuplicates: number
  readonly unexcusedDuplicates: number
  readonly effectiveFloor: number
  readonly distanceToFloor: number
  readonly floorProximityPct: number
  readonly overallSharedPct: number
  readonly byLanguage: readonly CanonDryBucketFloor[]
  readonly byScope: readonly CanonDryBucketFloor[]
}

export interface CanonDryBudget {
  readonly schemaVersion: 1
  readonly maxExcusedSymbols: number
  readonly maxExcusedDirectives: number
  readonly maxExcusedLines: number
  readonly maxUnexcusedDuplicates?: number
  readonly maxExcusedHits?: number
  readonly maxUnexcusedHits?: number
}

export interface CanonDryBudgetCheck {
  readonly budgetPath: string
  readonly budget: CanonDryBudget
  readonly violations: readonly string[]
  readonly canRatchet: boolean
}

export interface CanonDryConfig {
  readonly enabled?: boolean
  readonly budgetPath?: string
  readonly scanRoots?: readonly string[]
  readonly portRoots?: readonly string[]
  readonly excludePaths?: readonly string[]
  readonly minReasonLength?: number
  readonly rules?: ReadonlyArray<CanonDryRule<CanonDryLang>>
  readonly validRuleIds?: ReadonlySet<string>
  readonly command?: readonly string[]
  readonly ratchetArgs?: readonly string[]
}

export interface CanonDryReport {
  readonly ok: boolean
  readonly scannedFiles: number
  readonly generatedFiles: number
  readonly excusedSymbols: number
  readonly excusedDirectives: number
  readonly excusedLines: number
  readonly unreasonedDirectives: number
  readonly excusedRuleHits?: number
  readonly unexcusedRuleHits?: number
  readonly floor: CanonDryFloorSummary
  readonly duplicateGroups: readonly DuplicatedConstantGroup[]
  readonly excuses: readonly DryExcuseRecord[]
  readonly issues: readonly DryExcuseIssue[]
  readonly ruleHits?: ReadonlyArray<CanonDryRuleHit<CanonDryLang>>
  readonly ruleSummaries?: readonly CanonDryRuleSummary[]
  readonly budgetCheck?: CanonDryBudgetCheck
}

export interface RawFileConstant {
  readonly line: number
  readonly rawName: string
  readonly rawValue: string
  readonly normalizedName: string
  readonly normalizedValue: string
}

const CANON_PRAGMA_RE =
  /^(.*?)(?:\/\/|\/\*|#)\s*canon(?::|\s+)\s*ignore(?:-(line|next|start|stop|file)|\s+(line|next|start|stop|file))?(?=$|[\s([\]:-])(?:\s*(?:\(([^)]*)\)|\[([^\]]*)\]))?(.*)$/u

const CANON_BAD_SCOPE_RE =
  /(?:\/\/|\/\*|#)\s*canon(?::|\s+)\s*ignore(?:-([A-Za-z0-9_]+)|([_A-Za-z0-9]+))/u

const CANON_RAW_HEAD_RE = /(?:\/\/|\/\*|#)\s*canon(?::|\s+)\s*ignore\b/u

const VALID_PRAGMA_SCOPES = new Set(['line', 'next', 'start', 'stop', 'file'])

const LANG_BY_EXT: Readonly<Record<string, CanonDryLang>> = {
  '.go': 'go',
  '.blood': 'blood',
  '.rt': 'rattle',
  '.rs': 'rust',
  '.c': 'cpp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.h': 'cpp',
  '.hh': 'cpp',
  '.hpp': 'cpp',
}

const ROOT_LANG_ALIASES: Readonly<Record<string, CanonDryLang>> = {
  go: 'go',
  cpp: 'cpp',
  blood: 'blood',
  rattle: 'rattle',
  rt: 'rattle',
  rust: 'rust',
  rs: 'rust',
  js_ts: 'js_ts',
  ts: 'js_ts',
}

const IGNORED_CONST_NAMES = new Set([
  'meta',
  'script_meta',
  'help',
  'name',
  'root',
  'data',
  'test',
  'args',
])

const TRIVIAL_NUMS = new Set(['0', '1', '2', '-1'])

const DELIM_DELTA: Readonly<Record<string, number>> = {
  '(': 1,
  '[': 1,
  '{': 1,
  ')': -1,
  ']': -1,
  '}': -1,
}

const PAREN_BRACKET_DELTA: Readonly<Record<string, number>> = {
  '(': 1,
  '[': 1,
  ')': -1,
  ']': -1,
}

export function classifyCanonDryLang(relPath: string): CanonDryLang {
  return LANG_BY_EXT[path.extname(relPath)] ?? 'js_ts'
}

export function parseCanonRootSpec(rawEntry: string): {
  readonly langFilter: CanonDryLang | null
  readonly rootPath: string
} {
  const colonIdx = rawEntry.indexOf(':')
  if (colonIdx > 1) {
    const alias = ROOT_LANG_ALIASES[rawEntry.slice(0, colonIdx)]
    if (alias) {
      return {
        langFilter: alias,
        rootPath: rawEntry.slice(colonIdx + 1) || '.',
      }
    }
  }
  return { langFilter: null, rootPath: rawEntry }
}

function deriveScopeKey(relPath: string, roots: readonly string[]): string {
  for (const raw of roots) {
    const { rootPath } = parseCanonRootSpec(raw)
    const clean = toPosix(rootPath).replace(/\/+$/u, '')
    if (
      clean &&
      !clean.startsWith('.') &&
      !path.isAbsolute(clean) &&
      clean.includes('/') &&
      relPath.startsWith(`${clean}/`)
    ) {
      return clean
    }
  }
  const parts = relPath.split('/')
  if (parts[0] === 'packages' && parts.length >= 3) {
    return parts[1] === 'check' && parts.length >= 4
      ? `packages/check/${parts[2]}`
      : `packages/${parts[1]}`
  }
  if (parts[0] === 'lang' && parts.length >= 2) {
    return `lang/${parts[1]}`
  }
  return parts[0] ?? relPath
}

function isBlockCommentStarLine(trimmed: string): boolean {
  return (
    trimmed === '*' ||
    trimmed.startsWith('* ') ||
    trimmed.startsWith('*\t') ||
    trimmed.startsWith('*/')
  )
}

function isPureCommentOrBlank(trimmed: string): boolean {
  if (trimmed.length === 0 || trimmed.startsWith('//')) {
    return true
  }
  if (isBlockCommentStarLine(trimmed)) {
    return true
  }
  if (
    trimmed.startsWith('#') &&
    !trimmed.startsWith('#[') &&
    !/^#\s*define\b/u.test(trimmed)
  ) {
    return true
  }
  return (
    trimmed.startsWith('/*') &&
    (trimmed.endsWith('*/') || !trimmed.includes('*/'))
  )
}

const MAX_MULTILINE_INIT_LINES = 512

const REGEX_PRECEDING_CHARS = new Set([
  '=',
  '(',
  '[',
  '{',
  ',',
  ':',
  ';',
  '!',
  '?',
  '&',
  '|',
])

const COMPOUND_OR_CMP_BEFORE_EQ = new Set([
  '=',
  '!',
  '<',
  '>',
  '+',
  '-',
  '*',
  '/',
  '%',
  '&',
  '|',
  '^',
])

const NON_INITIALIZER_HEADER_RE =
  /^(?:if|else\s+if|for|while|loop|match|switch|(?:export\s+)?(?:default\s+)?(?:async\s+)?function|(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn|func)\b/u

// Explicit carry state machine for multi-line comments and raw/backtick literals.
interface LexerCarryState {
  readonly kind:
    | 'code'
    | 'block-comment'
    | 'raw-string'
    | 'cpp-raw-string'
    | 'backtick-string'
  readonly depth: number
  readonly delim?: string
  readonly commentBuf?: string
}

const CODE_LEXER_STATE: LexerCarryState = { kind: 'code', depth: 0 }

function isAsciiIdentChar(ch: string | undefined): boolean {
  if (!ch) {
    return false
  }
  const c = ch.charCodeAt(0)
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95
  )
}

export function tryMatchRawStringStart(
  line: string,
  i: number,
): { readonly quoteIdx: number; readonly hashes: number } | null {
  if (isAsciiIdentChar(i > 0 ? line[i - 1] : undefined)) {
    return null
  }
  let pos = i
  if ((line[pos] === 'b' || line[pos] === 'c') && line[pos + 1] === 'r') {
    pos += 2
  } else if (line[pos] === 'r') {
    pos += 1
  } else {
    return null
  }
  let hashes = 0
  while (line[pos] === '#') {
    hashes += 1
    pos += 1
  }
  return line[pos] === '"' ? { quoteIdx: pos, hashes } : null
}

function hasValidCppRawPrefix(line: string, rIdx: number): boolean {
  if (rIdx === 0 || !isAsciiIdentChar(line[rIdx - 1])) {
    return true
  }
  const oneChar = line[rIdx - 1]!
  if (
    (oneChar === 'u' || oneChar === 'U' || oneChar === 'L') &&
    !isAsciiIdentChar(rIdx >= 2 ? line[rIdx - 2] : undefined)
  ) {
    return true
  }
  return (
    rIdx >= 2 &&
    line[rIdx - 2] === 'u' &&
    oneChar === '8' &&
    !isAsciiIdentChar(rIdx >= 3 ? line[rIdx - 3] : undefined)
  )
}

function tryMatchCppRawStringStart(
  line: string,
  i: number,
): { readonly bodyStartIdx: number; readonly delim: string } | null {
  if (
    line[i] !== 'R' ||
    line[i + 1] !== '"' ||
    !hasValidCppRawPrefix(line, i)
  ) {
    return null
  }
  const openParen = line.indexOf('(', i + 2)
  if (openParen === -1 || openParen - (i + 2) > 16) {
    return null
  }
  const delim = line.slice(i + 2, openParen)
  if (/[\s)\\]/u.test(delim)) {
    return null
  }
  return { bodyStartIdx: openParen + 1, delim }
}

function advanceCppRawStringSpan(
  line: string,
  startIdx: number,
  delim: string,
): { readonly closed: boolean; readonly endIndex: number } {
  const closeSeq = `)${delim}"`
  const idx = line.indexOf(closeSeq, startIdx)
  return idx === -1
    ? { closed: false, endIndex: line.length }
    : { closed: true, endIndex: idx + closeSeq.length }
}

function skipCharLiteralEnd(line: string, i: number): number | null {
  if (line[i + 1] === '\\') {
    if (line[i + 2] === 'u' && line[i + 3] === '{') {
      const close = line.indexOf("'", i + 4)
      return close > i ? close : null
    }
    if (line[i + 2] === 'x' && line[i + 5] === "'") {
      return i + 5
    }
    if (line[i + 2] === 'u' && line[i + 7] === "'") {
      return i + 7
    }
    return line[i + 3] === "'" ? i + 3 : null
  }
  return line[i + 2] === "'" ? i + 2 : null
}

const CPP_PREPROCESSOR_RE =
  /^#\s*(?:define|include|if|ifdef|ifndef|elif|else|endif|pragma|undef|error|warning|line)\b/u

function isLeadingHashComment(
  line: string,
  i: number,
  lang: CanonDryLang,
): boolean {
  if (line[i + 1] === '[') {
    return false
  }
  const tail = line.slice(i)
  if (lang === 'cpp') {
    return !CPP_PREPROCESSOR_RE.test(tail)
  }
  if (lang === 'js_ts') {
    return /^#(?:\s*canon\b|!)/u.test(tail)
  }
  return true
}

function advanceBlockCommentSpan(
  line: string,
  startIdx: number,
  initialDepth: number,
  allowNested: boolean,
): { readonly nextIndex: number; readonly remainingDepth: number } {
  let depth = initialDepth
  let i = startIdx
  while (i < line.length) {
    if (allowNested && line[i] === '/' && line[i + 1] === '*') {
      depth += 1
      i += 2
      continue
    }
    if (line[i] === '*' && line[i + 1] === '/') {
      depth -= 1
      i += 2
      if (depth === 0) {
        return { nextIndex: i, remainingDepth: 0 }
      }
      continue
    }
    i += 1
  }
  return { nextIndex: line.length, remainingDepth: depth }
}

function hasClosingHashesAt(
  line: string,
  quotePos: number,
  hashes: number,
): boolean {
  for (let h = 1; h <= hashes; h += 1) {
    if (line[quotePos + h] !== '#') {
      return false
    }
  }
  return true
}

function advanceRawStringSpan(
  line: string,
  startIdx: number,
  hashes: number,
): { readonly closed: boolean; readonly endIndex: number } {
  let i = startIdx
  while (i < line.length) {
    if (line[i] === '"' && hasClosingHashesAt(line, i, hashes)) {
      return { closed: true, endIndex: i + 1 + hashes }
    }
    i += 1
  }
  return { closed: false, endIndex: line.length }
}

function advanceBacktickSpan(
  line: string,
  startIdx: number,
  allowEscapes: boolean,
): { readonly closed: boolean; readonly endIndex: number } {
  let i = startIdx
  while (i < line.length) {
    if (allowEscapes && line[i] === '\\') {
      i += 2
      continue
    }
    if (line[i] === '`') {
      return { closed: true, endIndex: i + 1 }
    }
    i += 1
  }
  return { closed: false, endIndex: line.length }
}

function skipSameLineQuoted(line: string, startQuoteIdx: number): number {
  const quote = line[startQuoteIdx]!
  let i = startQuoteIdx + 1
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2
      continue
    }
    if (line[i] === quote) {
      return i + 1
    }
    i += 1
  }
  return line.length
}

interface LineLexAccum {
  code: string
  braceDelta: number
  parenBracketDelta: number
  parenDepth: number
  braceDepth: number
  hasTopLevelAssign: boolean
  trailingComment: string | null
  readonly pragmaComments: string[]
  state: LexerCarryState
}

function stepCarryStateOnLine(
  acc: LineLexAccum,
  line: string,
  i: number,
  lang: CanonDryLang,
): number {
  const allowNested = lang === 'rust' || lang === 'rattle'
  if (acc.state.kind === 'block-comment') {
    const res = advanceBlockCommentSpan(line, i, acc.state.depth, allowNested)
    const seg = line
      .slice(i, res.nextIndex)
      .replace(/^\s*\*(?!\/)\s?/u, ' ')
      .trim()
    const merged = `${acc.state.commentBuf ?? '/*'} ${seg}`
    if (res.remainingDepth === 0) {
      acc.pragmaComments.push(merged)
      acc.code += ' '
      acc.state = CODE_LEXER_STATE
    } else {
      acc.state = {
        kind: 'block-comment',
        depth: res.remainingDepth,
        commentBuf: merged,
      }
    }
    return res.nextIndex
  }
  if (acc.state.kind === 'raw-string') {
    const res = advanceRawStringSpan(line, i, acc.state.depth)
    acc.code += line.slice(i, res.endIndex)
    if (res.closed) {
      acc.state = CODE_LEXER_STATE
    }
    return res.endIndex
  }
  if (acc.state.kind === 'cpp-raw-string') {
    const res = advanceCppRawStringSpan(line, i, acc.state.delim ?? '')
    acc.code += line.slice(i, res.endIndex)
    if (res.closed) {
      acc.state = CODE_LEXER_STATE
    }
    return res.endIndex
  }
  const res = advanceBacktickSpan(line, i, lang === 'js_ts')
  acc.code += line.slice(i, res.endIndex)
  if (res.closed) {
    acc.state = CODE_LEXER_STATE
  }
  return res.endIndex
}

function stepSlashInCode(
  acc: LineLexAccum,
  line: string,
  i: number,
  lang: CanonDryLang,
): number {
  const next = line[i + 1]
  if (next === '/') {
    const cmt = line.slice(i)
    acc.trailingComment = cmt
    acc.pragmaComments.push(cmt)
    return line.length
  }
  if (next === '*') {
    const allowNested = lang === 'rust' || lang === 'rattle'
    const res = advanceBlockCommentSpan(line, i + 2, 1, allowNested)
    const chunk = line.slice(i, res.nextIndex)
    acc.code += ' '
    if (res.remainingDepth > 0) {
      acc.state = {
        kind: 'block-comment',
        depth: res.remainingDepth,
        commentBuf: chunk,
      }
    } else {
      acc.pragmaComments.push(chunk)
    }
    return res.nextIndex
  }
  if (lang === 'js_ts' && isRegexStartAt(line, i)) {
    const end = skipLiteralSpan(line, i, '/')
    acc.code += line.slice(i, end)
    return end
  }
  acc.code += '/'
  return i + 1
}

function stepSingleQuoteInCode(
  acc: LineLexAccum,
  line: string,
  i: number,
  lang: CanonDryLang,
): number {
  if (lang === 'js_ts') {
    const end = skipSameLineQuoted(line, i)
    acc.code += line.slice(i, end)
    return end
  }
  if (!isNonLiteralSingleQuote(line, i, false)) {
    const charEnd = skipCharLiteralEnd(line, i)
    if (charEnd !== null) {
      acc.code += line.slice(i, charEnd + 1)
      return charEnd + 1
    }
  }
  acc.code += "'"
  return i + 1
}

function stepRawStringInCode(
  acc: LineLexAccum,
  line: string,
  i: number,
  lang: CanonDryLang,
): number | null {
  const ch = line[i]!
  if (lang === 'cpp' && ch === 'R') {
    const cppRaw = tryMatchCppRawStringStart(line, i)
    if (!cppRaw) {
      return null
    }
    const res = advanceCppRawStringSpan(line, cppRaw.bodyStartIdx, cppRaw.delim)
    acc.code += line.slice(i, res.endIndex)
    if (!res.closed) {
      acc.state = { kind: 'cpp-raw-string', depth: 0, delim: cppRaw.delim }
    }
    return res.endIndex
  }
  if (
    (lang === 'rust' || lang === 'rattle') &&
    (ch === 'r' || ch === 'b' || ch === 'c')
  ) {
    const raw = tryMatchRawStringStart(line, i)
    if (!raw) {
      return null
    }
    const res = advanceRawStringSpan(line, raw.quoteIdx + 1, raw.hashes)
    acc.code += line.slice(i, res.endIndex)
    if (!res.closed) {
      acc.state = { kind: 'raw-string', depth: raw.hashes }
    }
    return res.endIndex
  }
  return null
}

function stepQuoteOrRawInCode(
  acc: LineLexAccum,
  line: string,
  i: number,
  lang: CanonDryLang,
): number | null {
  const rawEnd = stepRawStringInCode(acc, line, i, lang)
  if (rawEnd !== null) {
    return rawEnd
  }
  const ch = line[i]!
  if (ch === '"') {
    const end = skipSameLineQuoted(line, i)
    acc.code += line.slice(i, end)
    return end
  }
  if (ch === '`' && (lang === 'js_ts' || lang === 'go')) {
    const res = advanceBacktickSpan(line, i + 1, lang === 'js_ts')
    acc.code += line.slice(i, res.endIndex)
    if (!res.closed) {
      acc.state = { kind: 'backtick-string', depth: 0 }
    }
    return res.endIndex
  }
  return ch === "'" ? stepSingleQuoteInCode(acc, line, i, lang) : null
}

function recordCodeDelimiterOrAssign(
  acc: LineLexAccum,
  line: string,
  i: number,
  ch: string,
): void {
  if (ch === '(' || ch === '[') {
    acc.parenBracketDelta += 1
    acc.parenDepth += 1
  } else if (ch === ')' || ch === ']') {
    acc.parenBracketDelta -= 1
    acc.parenDepth = Math.max(0, acc.parenDepth - 1)
  } else if (ch === '{') {
    acc.braceDelta += 1
    acc.braceDepth += 1
  } else if (ch === '}') {
    acc.braceDelta -= 1
    acc.braceDepth = Math.max(0, acc.braceDepth - 1)
  } else if (ch === '=' && acc.parenDepth === 0 && acc.braceDepth === 0) {
    const prev = i > 0 ? line[i - 1]! : ''
    const next = line[i + 1] ?? ''
    if (next !== '=' && next !== '>' && !COMPOUND_OR_CMP_BEFORE_EQ.has(prev)) {
      acc.hasTopLevelAssign = true
    }
  }
}

function lexSingleCanonLine(
  line: string,
  lang: CanonDryLang,
  carry: LexerCarryState,
): { readonly lexed: CanonLexedLine; readonly nextCarry: LexerCarryState } {
  const acc: LineLexAccum = {
    code: '',
    braceDelta: 0,
    parenBracketDelta: 0,
    parenDepth: 0,
    braceDepth: 0,
    hasTopLevelAssign: false,
    trailingComment: null,
    pragmaComments: [],
    state: carry,
  }
  let i = 0
  while (i < line.length) {
    if (acc.state.kind !== 'code') {
      i = stepCarryStateOnLine(acc, line, i, lang)
      continue
    }
    const ch = line[i]!
    if (
      ch === '#' &&
      acc.code.trim().length === 0 &&
      isLeadingHashComment(line, i, lang)
    ) {
      const cmt = line.slice(i)
      acc.trailingComment = cmt
      acc.pragmaComments.push(cmt)
      break
    }
    if (ch === '/') {
      i = stepSlashInCode(acc, line, i, lang)
      continue
    }
    const quotedNext = stepQuoteOrRawInCode(acc, line, i, lang)
    if (quotedNext !== null) {
      i = quotedNext
      continue
    }
    recordCodeDelimiterOrAssign(acc, line, i, ch)
    acc.code += ch
    i += 1
  }
  return {
    lexed: {
      code: acc.code,
      braceDelta: acc.braceDelta,
      parenBracketDelta: acc.parenBracketDelta,
      hasTopLevelAssign: acc.hasTopLevelAssign,
      trailingComment: acc.trailingComment,
      pragmaComments: acc.pragmaComments,
    },
    nextCarry: acc.state,
  }
}

export function lexCanonSourceLines(
  lines: readonly string[],
  lang: CanonDryLang,
): CanonLexedLine[] {
  const out: CanonLexedLine[] = []
  let carry: LexerCarryState = CODE_LEXER_STATE
  for (let idx = 0, { length } = lines; idx < length; idx += 1) {
    const step = lexSingleCanonLine(lines[idx]!, lang, carry)
    out.push(step.lexed)
    carry = step.nextCarry
  }
  return out
}

// Explicit 3-state machine for brace-scoped inline test block masking.
type TestMaskMode = 'prod' | 'pending-test-item' | 'in-test-block'

interface TestMaskTracker {
  mode: TestMaskMode
  braceDepth: number
}

function isInlineTestHeader(trimmedCode: string, lang: CanonDryLang): boolean {
  if (lang === 'rust' || lang === 'rattle' || lang === 'blood') {
    if (
      /^#\[cfg\((?:test\b|all\(test\b)/u.test(trimmedCode) ||
      /^#\[(?:\w+::)*test\s*(?:\([^)]*\))?\]/u.test(trimmedCode) ||
      /^mod\s+tests\s*\{/u.test(trimmedCode)
    ) {
      return true
    }
  }
  return lang === 'blood' && /^test\s+(?:fn\b|")/u.test(trimmedCode)
}

function enterTestHeaderOrBlock(
  tracker: TestMaskTracker,
  info: CanonLexedLine,
): void {
  if (info.code.includes('{')) {
    if (info.braceDelta > 0) {
      tracker.mode = 'in-test-block'
      tracker.braceDepth = info.braceDelta
    } else {
      tracker.mode = 'prod'
      tracker.braceDepth = 0
    }
  } else {
    tracker.mode = 'pending-test-item'
    tracker.braceDepth = 0
  }
}

function stepTestMaskTracker(
  tracker: TestMaskTracker,
  info: CanonLexedLine,
  trimmed: string,
  lang: CanonDryLang,
): boolean {
  if (tracker.mode === 'in-test-block') {
    tracker.braceDepth += info.braceDelta
    if (tracker.braceDepth <= 0) {
      tracker.mode = 'prod'
      tracker.braceDepth = 0
    }
    return false
  }
  if (tracker.mode === 'pending-test-item') {
    if (trimmed.startsWith('#[')) {
      return false
    }
    if (info.code.includes('{')) {
      enterTestHeaderOrBlock(tracker, info)
    } else if (trimmed.endsWith(';')) {
      tracker.mode = 'prod'
    }
    return false
  }
  if (isInlineTestHeader(trimmed, lang)) {
    enterTestHeaderOrBlock(tracker, info)
    return false
  }
  return true
}

export function computeCanonProductionMask(
  lines: readonly string[],
  lang: CanonDryLang,
  lexed?: readonly CanonLexedLine[],
): boolean[] {
  const lexedLines = lexed ?? lexCanonSourceLines(lines, lang)
  const mask = Array.from({ length: lines.length }, () => true)
  const hasScopedTests =
    lang === 'rust' || lang === 'rattle' || lang === 'blood'
  const tracker: TestMaskTracker = { mode: 'prod', braceDepth: 0 }

  for (let i = 0, { length } = lines; i < length; i += 1) {
    const info = lexedLines[i]!
    const trimmed = info.code.trim()
    if (trimmed.length === 0) {
      mask[i] = false
      continue
    }
    if (hasScopedTests) {
      mask[i] = stepTestMaskTracker(tracker, info, trimmed, lang)
    }
  }
  return mask
}

function extractDeclaredSymbolOnLine(
  rawLine: string,
  lang: CanonDryLang,
): string | null {
  const clean = stripTrailingCommentOutsideLiterals(rawLine.trim())
  if (!clean) {
    return null
  }
  const defineHit = /^#\s*define\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/u.exec(clean)
  if (defineHit) {
    return defineHit[1]!
  }
  if (lang === 'go') {
    const goHit =
      /^(?:const|var)\s+([A-Za-z_][A-Za-z0-9_]{2,})\b/u.exec(clean) ??
      /^([A-Za-z_][A-Za-z0-9_]{2,})\s*(?:(?:\[(?:\d*|\.\.\.)\])?[A-Za-z0-9_.*]+\s*)?=/u.exec(
        clean,
      )
    return goHit?.[1] ?? null
  }
  const hasConstKeyword =
    /^(?:export\s+|pub(?:\([^)]*\))?\s+|static\s+|inline\s+)*(?:constexpr|const|static)\b/u.test(
      clean,
    )
  if (!hasConstKeyword) {
    return null
  }
  const eqIdx = clean.indexOf('=')
  const lhs = eqIdx === -1 ? clean : clean.slice(0, eqIdx)
  const typeColon = lhs.search(/(?<!:):(?!:)/u)
  if (eqIdx === -1 && typeColon === -1) {
    return null
  }
  const head = (typeColon === -1 ? lhs : lhs.slice(0, typeColon)).replace(
    /(?:\s*\[[^\]]*\])+\s*$/u,
    '',
  )
  return /\b([A-Za-z_][A-Za-z0-9_]{2,})\s*$/u.exec(head)?.[1] ?? null
}

function scanCodeTokensOnLine(
  rawLine: string,
  onCodeChar: (ch: string, index: number) => void,
): void {
  let i = 0
  while (i < rawLine.length) {
    const ch = rawLine[i]!
    if (
      ch === '"' ||
      ch === '`' ||
      (ch === "'" && !isNonLiteralSingleQuote(rawLine, i))
    ) {
      i = skipLiteralSpan(rawLine, i, ch)
      continue
    }
    if (ch === '/' && rawLine[i + 1] === '/') {
      break
    }
    if (ch === '/' && rawLine[i + 1] === '*') {
      const end = rawLine.indexOf('*/', i + 2)
      if (end === -1) {
        break
      }
      i = end + 2
      continue
    }
    if (isRegexStartAt(rawLine, i)) {
      i = skipLiteralSpan(rawLine, i, '/')
      continue
    }
    onCodeChar(ch, i)
    i += 1
  }
}

function countLineDelimiterDelta(
  rawLine: string,
  table: Readonly<Record<string, number>> = DELIM_DELTA,
): number {
  let delta = 0
  scanCodeTokensOnLine(rawLine, ch => {
    delta += table[ch] ?? 0
  })
  return delta
}

function hasTopLevelAssignmentOutsideLiterals(rawLine: string): boolean {
  let found = false
  let depth = 0
  scanCodeTokensOnLine(rawLine, (ch, i) => {
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1
      return
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1)
      return
    }
    if (ch !== '=' || depth > 0) {
      return
    }
    const prev = i > 0 ? rawLine[i - 1]! : ''
    const next = rawLine[i + 1] ?? ''
    if (next !== '=' && next !== '>' && !COMPOUND_OR_CMP_BEFORE_EQ.has(prev)) {
      found = true
    }
  })
  return found
}

function getLineContinuationDelta(
  lines: readonly string[],
  index: number,
  isInitializer: boolean,
  lexed?: readonly CanonLexedLine[],
): number {
  const info = lexed?.[index]
  if (info && info.parenBracketDelta !== undefined) {
    return isInitializer
      ? info.parenBracketDelta + info.braceDelta
      : info.parenBracketDelta
  }
  const raw = info ? info.code : lines[index]!
  return countLineDelimiterDelta(
    raw,
    isInitializer ? DELIM_DELTA : PAREN_BRACKET_DELTA,
  )
}

function findNextCodeLineIndex(
  lines: readonly string[],
  afterIndex: number,
  lexed?: readonly CanonLexedLine[],
): number {
  for (let k = afterIndex + 1, { length } = lines; k < length; k += 1) {
    if (!lineIsBlankOrCommentOnly(lines, k, lexed)) {
      return k
    }
  }
  return -1
}

function collectMultiLineContinuation(
  lines: readonly string[],
  startIndex: number,
  lexed?: readonly CanonLexedLine[],
): number[] {
  const firstInfo = lexed?.[startIndex]
  const firstClean = firstInfo
    ? firstInfo.code.trim()
    : stripTrailingCommentOutsideLiterals(lines[startIndex]!.trim())
  const covered = [startIndex + 1]
  const isInitializer =
    !NON_INITIALIZER_HEADER_RE.test(firstClean) &&
    (firstInfo?.hasTopLevelAssign ??
      hasTopLevelAssignmentOutsideLiterals(firstClean))
  let idx = startIndex
  let depth = getLineContinuationDelta(lines, startIndex, isInitializer, lexed)
  if (isInitializer && firstClean.endsWith('=') && depth <= 0) {
    const nextIdx = findNextCodeLineIndex(lines, startIndex, lexed)
    if (nextIdx !== -1) {
      covered.push(nextIdx + 1)
      idx = nextIdx
      depth += getLineContinuationDelta(lines, nextIdx, isInitializer, lexed)
    }
  }
  const limit = Math.min(lines.length, idx + MAX_MULTILINE_INIT_LINES)
  for (let k = idx + 1; depth > 0 && k < limit; k += 1) {
    depth += getLineContinuationDelta(lines, k, isInitializer, lexed)
    covered.push(k + 1)
  }
  return covered
}

function lineIsBlankOrCommentOnly(
  lines: readonly string[],
  index: number,
  lexed?: readonly CanonLexedLine[],
): boolean {
  if (lexed) {
    return lexed[index]!.code.trim().length === 0
  }
  return isPureCommentOrBlank(lines[index]!.trim())
}

function collectNextStatementLines(
  lines: readonly string[],
  afterIndex: number,
  lexed?: readonly CanonLexedLine[],
): number[] {
  for (let j = afterIndex + 1, { length } = lines; j < length; j += 1) {
    if (lineIsBlankOrCommentOnly(lines, j, lexed)) {
      continue
    }
    return collectMultiLineContinuation(lines, j, lexed)
  }
  return []
}

function parseRuleTag(rawTag: string): {
  readonly rawRule: string
  readonly rule: string
  readonly explicitSymbol: string | null
} {
  const colonIdx = rawTag.indexOf(':')
  if (colonIdx === -1) {
    return { rawRule: rawTag, rule: rawTag || 'floor', explicitSymbol: null }
  }
  const head = rawTag.slice(0, colonIdx).trim()
  return {
    rawRule: head,
    rule: head || 'floor',
    explicitSymbol: rawTag.slice(colonIdx + 1).trim() || null,
  }
}

interface ParsedDryPragma {
  readonly scope: DryExcuseScope
  readonly codePrefix: string
  readonly rawRule: string
  readonly rule: string
  readonly explicitSymbol: string | null
  readonly reason: string
  readonly malformedMessage?: string
}

function makeMalformedDryPragma(
  codePrefix: string,
  malformedMessage: string,
): ParsedDryPragma {
  return {
    scope: 'next',
    codePrefix,
    rawRule: '',
    rule: '',
    explicitSymbol: null,
    reason: '',
    malformedMessage,
  }
}

function buildParsedDryPragmaFromMatch(
  m: RegExpExecArray,
  codePrefix: string,
): ParsedDryPragma {
  const rawTail = (m[6] ?? '').trimStart()
  if (
    m[4] === undefined &&
    m[5] === undefined &&
    (rawTail.startsWith('(') || rawTail.startsWith('['))
  ) {
    return makeMalformedDryPragma(
      codePrefix,
      `Malformed canon ignore directive: unclosed "${rawTail[0]}" in rule tag.`,
    )
  }
  const effectivePrefix = (codePrefix || m[1]!).trim()
  const rawScope = (m[2] ?? m[3] ?? '') as DryExcuseScope | ''
  const scope: DryExcuseScope =
    rawScope || (effectivePrefix.length > 0 ? 'line' : 'next')
  const { rawRule, rule, explicitSymbol } = parseRuleTag(
    (m[4] ?? m[5] ?? '').trim(),
  )
  return {
    scope,
    codePrefix: effectivePrefix,
    rawRule,
    rule,
    explicitSymbol,
    reason: cleanPragmaReason(m[6] ?? ''),
  }
}

function parsePragmaCommentText(
  commentText: string,
  codePrefix: string,
): ParsedDryPragma | null {
  if (!commentText.includes('canon') || !commentText.includes('ignore')) {
    return null
  }
  const badScope = CANON_BAD_SCOPE_RE.exec(commentText)
  if (badScope && (!badScope[1] || !VALID_PRAGMA_SCOPES.has(badScope[1]))) {
    const token = badScope[1] ? `ignore-${badScope[1]}` : `ignore${badScope[2]}`
    return makeMalformedDryPragma(
      codePrefix,
      `Malformed canon ignore scope "${token}"; expected ignore-{line,next,start,stop,file}(<rule>) -- <reason>.`,
    )
  }
  const m = CANON_PRAGMA_RE.exec(commentText)
  if (!m) {
    return CANON_RAW_HEAD_RE.test(commentText)
      ? makeMalformedDryPragma(
          codePrefix,
          'Malformed canon ignore directive; expected ignore-{line,next,start,stop,file}(<rule>) -- <reason>.',
        )
      : null
  }
  return buildParsedDryPragmaFromMatch(m, codePrefix)
}

export interface ScanDryExcusesOptions {
  readonly validRuleIds?: ReadonlySet<string>
  readonly patternRuleIds?: ReadonlySet<string>
  readonly citationRoots?: readonly string[]
  readonly requireSymbolMatch?: boolean
  readonly lexed?: readonly CanonLexedLine[]
  readonly prodMask?: readonly boolean[]
}

// Explicit state machine for excuse pragma block/file scoping (`agents/architecture.md`).
type ExcuseScannerMode = 'open' | 'in-block' | 'file-excused'

interface OpenDryStart {
  readonly line: number
  readonly rule: string
  readonly explicitSymbol: string | null
  readonly reason: string
  readonly hasReason: boolean
}

interface ExcuseScanState {
  readonly relPath: string
  readonly lang: CanonDryLang
  readonly citationRoots: readonly string[]
  readonly minReasonLength: number
  readonly validRuleIds: ReadonlySet<string> | undefined
  readonly patternRuleIds: ReadonlySet<string> | undefined
  readonly requireSymbolMatch: boolean
  readonly lines: readonly string[]
  readonly lexed: readonly CanonLexedLine[]
  readonly prodMask: readonly boolean[]
  readonly excuses: DryExcuseRecord[]
  readonly issues: DryExcuseIssue[]
  readonly excusedLineSet: Set<number>
  readonly excusedSymbolSet: Set<string>
  readonly fileExcusedRules: Set<string>
  openBlocks: OpenDryStart[]
  mode: ExcuseScannerMode
}

function recordExcuseInState(
  st: ExcuseScanState,
  line: number,
  scope: Exclude<DryExcuseScope, 'stop'>,
  meta: {
    readonly rule: string
    readonly explicitSymbol: string | null
    readonly reason: string
    readonly hasReason: boolean
  },
  coveredLines: readonly number[],
): void {
  const isPatternRule = Boolean(st.patternRuleIds?.has(meta.rule))
  const symbols = new Set<string>()
  if (!isPatternRule) {
    if (meta.explicitSymbol) {
      symbols.add(meta.explicitSymbol)
    }
    for (const ln of coveredLines) {
      if (!st.prodMask[ln - 1]) {
        continue
      }
      st.excusedLineSet.add(ln)
      const sym = extractDeclaredSymbolOnLine(st.lines[ln - 1] ?? '', st.lang)
      if (sym) {
        symbols.add(sym)
      }
    }
    if (
      st.requireSymbolMatch &&
      coveredLines.length > 0 &&
      symbols.size === 0
    ) {
      st.issues.push({
        file: st.relPath,
        line,
        kind: 'unused-excuse',
        message:
          'Canon ignore directive does not cover any constant declaration.',
      })
    }
    for (const s of symbols) {
      st.excusedSymbolSet.add(s)
    }
  }
  st.excuses.push({
    file: st.relPath,
    line,
    scope,
    rule: meta.rule,
    reason: meta.reason,
    hasReason: meta.hasReason,
    excusedLines: coveredLines,
    symbols: [...symbols],
  })
}

function collectCodeLinesInRange(
  lines: readonly string[],
  lexed: readonly CanonLexedLine[],
  startLineInclusive: number,
  endLineInclusive: number,
  skipLine?: number,
): number[] {
  const covered: number[] = []
  for (let ln = startLineInclusive; ln <= endLineInclusive; ln += 1) {
    if (ln !== skipLine && !lineIsBlankOrCommentOnly(lines, ln - 1, lexed)) {
      covered.push(ln)
    }
  }
  return covered
}

function findMatchingOpenBlockIndex(
  openBlocks: readonly OpenDryStart[],
  rawStopRule: string,
): number {
  if (!rawStopRule) {
    return openBlocks.length - 1
  }
  return openBlocks.findLastIndex(b => b.rule === rawStopRule)
}

function handleDryStopPragma(
  st: ExcuseScanState,
  lineNum: number,
  rawStopRule: string,
): void {
  if (
    rawStopRule &&
    st.validRuleIds !== undefined &&
    !st.validRuleIds.has(rawStopRule)
  ) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'unknown-rule',
      message: `Unknown floor rule "${rawStopRule}" in canon ignore-stop directive.`,
    })
    return
  }
  const isFileCovered =
    st.mode === 'file-excused' ||
    (Boolean(rawStopRule) && st.fileExcusedRules.has(rawStopRule))
  if (st.openBlocks.length === 0) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: isFileCovered ? 'redundant-excuse' : 'orphan-stop',
      message: isFileCovered
        ? 'Redundant canon ignore-stop in file already covered by ignore-file.'
        : 'Orphan canon ignore-stop without matching ignore-start.',
    })
    return
  }
  const matchIdx = findMatchingOpenBlockIndex(st.openBlocks, rawStopRule)
  if (matchIdx === -1) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'orphan-stop',
      message: `Orphan canon ignore-stop(${rawStopRule}) does not match open ignore-start(${st.openBlocks.at(-1)!.rule}).`,
    })
    return
  }
  const startEntry = st.openBlocks[matchIdx]!
  st.openBlocks = st.openBlocks.toSpliced(matchIdx, 1)
  if (st.openBlocks.length === 0 && st.mode === 'in-block') {
    st.mode = 'open'
  }
  const covered = collectCodeLinesInRange(
    st.lines,
    st.lexed,
    startEntry.line + 1,
    lineNum - 1,
  )
  if (covered.length === 0) {
    st.issues.push({
      file: st.relPath,
      line: startEntry.line,
      kind: 'empty-excuse',
      message: 'Canon ignore-start..ignore-stop block wraps zero code lines.',
    })
  }
  recordExcuseInState(st, startEntry.line, 'start', startEntry, covered)
}

function citationExistsInAnyRoot(
  roots: readonly string[],
  ref: string,
): boolean {
  for (const root of roots) {
    if (existsSync(path.resolve(root, ref))) {
      return true
    }
  }
  return false
}

function validateNonStopPragmaReason(
  st: ExcuseScanState,
  lineNum: number,
  reason: string,
): boolean {
  const hasMinLen = reason.length >= st.minReasonLength
  if (!hasMinLen) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'unreasoned-excuse',
      message: `Canon ignore directive requires "-- <reason>" (>= ${st.minReasonLength} chars) explaining why this line hit the DRY floor.`,
    })
  } else if (DRY_PLACEHOLDER_REASON_RE.test(reason)) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'placeholder-reason',
      message: `Canon ignore reason must explain the real floor constraint, not a placeholder ("${reason}").`,
    })
  }
  for (const ref of extractCoverReasonRefs(reason)) {
    if (!citationExistsInAnyRoot(st.citationRoots, ref)) {
      st.issues.push({
        file: st.relPath,
        line: lineNum,
        kind: 'broken-citation',
        message: `Cited repo path "${ref}" in canon ignore reason no longer exists.`,
      })
    }
  }
  return hasMinLen && !DRY_PLACEHOLDER_REASON_RE.test(reason)
}

function rejectDisallowedModeTransition(
  st: ExcuseScanState,
  lineNum: number,
  scope: Exclude<DryExcuseScope, 'stop'>,
  rule: string,
): boolean {
  const ruleScoped = st.validRuleIds !== undefined
  if (
    st.mode === 'file-excused' ||
    (ruleScoped && st.fileExcusedRules.has(rule))
  ) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'redundant-excuse',
      message:
        'Redundant canon ignore directive in file already covered by ignore-file.',
    })
    return true
  }
  const conflictingBlock = ruleScoped
    ? st.openBlocks.find(b => b.rule === rule)
    : st.openBlocks.at(-1)
  if (conflictingBlock) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: scope === 'start' ? 'nested-start' : 'redundant-excuse',
      message:
        scope === 'start'
          ? `Nested canon ignore-start inside open block from line ${conflictingBlock.line} is not allowed.`
          : `Redundant canon ignore-${scope} inside open ignore-start block from line ${conflictingBlock.line}.`,
    })
    return true
  }
  return false
}

function handleFileScopePragma(
  st: ExcuseScanState,
  lineNum: number,
  meta: {
    readonly rule: string
    readonly explicitSymbol: string | null
    readonly reason: string
    readonly hasReason: boolean
  },
): void {
  const ruleScoped = st.validRuleIds !== undefined
  const hasOverlap = ruleScoped
    ? st.excuses.some(e => e.rule === meta.rule) ||
      st.openBlocks.some(b => b.rule === meta.rule)
    : st.excuses.length > 0 || st.openBlocks.length > 0
  if (hasOverlap) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'redundant-excuse',
      message:
        'Canon ignore-file overlaps earlier canon ignore directive(s) in the same file.',
    })
    if (ruleScoped) {
      st.fileExcusedRules.add(meta.rule)
    } else {
      st.mode = 'file-excused'
    }
    return
  }
  if (ruleScoped) {
    st.fileExcusedRules.add(meta.rule)
  } else {
    st.mode = 'file-excused'
  }
  const covered = collectCodeLinesInRange(
    st.lines,
    st.lexed,
    1,
    st.lines.length,
    lineNum,
  )
  if (covered.length === 0) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'empty-excuse',
      message: 'Canon ignore-file directive covers zero code lines.',
    })
  }
  recordExcuseInState(st, lineNum, 'file', meta, covered)
}

function handleLineScopePragma(
  st: ExcuseScanState,
  lineNum: number,
  codePrefix: string,
  meta: {
    readonly rule: string
    readonly explicitSymbol: string | null
    readonly reason: string
    readonly hasReason: boolean
  },
): void {
  if (codePrefix.length === 0) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'empty-excuse',
      message:
        'Canon ignore-line directive has no code on the same line to excuse.',
    })
    recordExcuseInState(st, lineNum, 'line', meta, [])
    return
  }
  const ruleScoped = st.validRuleIds !== undefined
  const alreadyCovered = st.excuses.some(
    e =>
      e.excusedLines.includes(lineNum) && (!ruleScoped || e.rule === meta.rule),
  )
  if (alreadyCovered) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'redundant-excuse',
      message: `Redundant canon ignore-line(${meta.rule}) on line ${lineNum} already covered by an earlier directive.`,
    })
    return
  }
  recordExcuseInState(st, lineNum, 'line', meta, [lineNum])
}

function handleNextScopePragma(
  st: ExcuseScanState,
  lineIndex: number,
  lineNum: number,
  meta: {
    readonly rule: string
    readonly explicitSymbol: string | null
    readonly reason: string
    readonly hasReason: boolean
  },
): void {
  const nextCovered = collectNextStatementLines(st.lines, lineIndex, st.lexed)
  if (nextCovered.length === 0) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'empty-excuse',
      message:
        'Canon ignore-next directive has no subsequent code line to excuse.',
    })
    recordExcuseInState(st, lineNum, 'next', meta, [])
    return
  }
  const targetLine = nextCovered[0]!
  const ruleScoped = st.validRuleIds !== undefined
  const duplicateStack = st.excuses.some(
    e =>
      e.scope === 'next' &&
      e.excusedLines[0] === targetLine &&
      (!ruleScoped || e.rule === meta.rule),
  )
  if (duplicateStack) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'redundant-excuse',
      message: `Duplicate stacked canon ignore-next(${meta.rule}) targeting line ${targetLine}.`,
    })
    return
  }
  recordExcuseInState(st, lineNum, 'next', meta, nextCovered)
}

function processDryPragmaLine(
  st: ExcuseScanState,
  lineIndex: number,
  pragma: ParsedDryPragma,
): void {
  const lineNum = lineIndex + 1
  if (pragma.malformedMessage) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'unknown-rule',
      message: pragma.malformedMessage,
    })
    return
  }
  if (pragma.scope === 'stop') {
    handleDryStopPragma(st, lineNum, pragma.rawRule)
    return
  }
  if (
    st.validRuleIds !== undefined &&
    (!pragma.rawRule || !st.validRuleIds.has(pragma.rawRule))
  ) {
    st.issues.push({
      file: st.relPath,
      line: lineNum,
      kind: 'unknown-rule',
      message: `Unknown or missing floor rule "${pragma.rawRule}" in canon ignore directive.`,
    })
    return
  }
  if (rejectDisallowedModeTransition(st, lineNum, pragma.scope, pragma.rule)) {
    return
  }
  const hasReason = validateNonStopPragmaReason(st, lineNum, pragma.reason)
  const meta = {
    rule: pragma.rule,
    explicitSymbol: pragma.explicitSymbol,
    reason: pragma.reason,
    hasReason,
  }
  if (pragma.scope === 'start') {
    st.mode = 'in-block'
    st.openBlocks.push({ line: lineNum, ...meta })
    return
  }
  if (pragma.scope === 'file') {
    handleFileScopePragma(st, lineNum, meta)
    return
  }
  if (pragma.scope === 'line') {
    handleLineScopePragma(st, lineNum, pragma.codePrefix, meta)
    return
  }
  handleNextScopePragma(st, lineIndex, lineNum, meta)
}

function createExcuseScanState(
  relPath: string,
  text: string,
  rootDir: string,
  minReasonLength: number,
  options: ScanDryExcusesOptions | undefined,
): ExcuseScanState {
  const lang = classifyCanonDryLang(relPath)
  const lines = text.split('\n')
  const lexed = options?.lexed ?? lexCanonSourceLines(lines, lang)
  const prodMask =
    options?.prodMask ?? computeCanonProductionMask(lines, lang, lexed)
  const citationRoots = options?.citationRoots?.length
    ? options.citationRoots
    : [rootDir]
  const requireSymbolMatch =
    options?.requireSymbolMatch ??
    (options?.validRuleIds === undefined ||
      options.patternRuleIds !== undefined)
  return {
    relPath,
    lang,
    citationRoots,
    minReasonLength,
    validRuleIds: options?.validRuleIds,
    patternRuleIds: options?.patternRuleIds,
    requireSymbolMatch,
    lines,
    lexed,
    prodMask,
    excuses: [],
    issues: [],
    excusedLineSet: new Set(),
    excusedSymbolSet: new Set(),
    fileExcusedRules: new Set(),
    openBlocks: [],
    mode: 'open',
  }
}

export function scanDryExcusesInFile(
  relPath: string,
  text: string,
  rootDir: string,
  minReasonLength = DEFAULT_DRY_MIN_REASON_LEN,
  options?: ScanDryExcusesOptions,
): {
  excuses: DryExcuseRecord[]
  issues: DryExcuseIssue[]
  excusedLineSet: Set<number>
  excusedSymbolSet: Set<string>
} {
  if (!text.includes('canon') || !text.includes('ignore')) {
    return {
      excuses: [],
      issues: [],
      excusedLineSet: new Set(),
      excusedSymbolSet: new Set(),
    }
  }
  const st = createExcuseScanState(
    relPath,
    text,
    rootDir,
    minReasonLength,
    options,
  )
  for (let i = 0, { length } = st.lines; i < length; i += 1) {
    const lineInfo = st.lexed[i]!
    const codePrefix = lineInfo.code.trim()
    for (const commentText of lineInfo.pragmaComments) {
      const pragma = parsePragmaCommentText(commentText, codePrefix)
      if (pragma) {
        processDryPragmaLine(st, i, pragma)
      }
    }
  }
  for (const unclosed of st.openBlocks) {
    st.issues.push({
      file: relPath,
      line: unclosed.line,
      kind: 'unclosed-start',
      message: `Unclosed canon ignore-start(${unclosed.rule}) block (missing matching ignore-stop).`,
    })
  }
  return {
    excuses: st.excuses,
    issues: st.issues,
    excusedLineSet: st.excusedLineSet,
    excusedSymbolSet: st.excusedSymbolSet,
  }
}

export function normalizeConstantName(rawName: string): string | null {
  const unprefixed = /^k[A-Z][a-z0-9]/u.test(rawName)
    ? rawName.slice(1)
    : rawName
  const normalized = unprefixed
    .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .toLowerCase()
  if (normalized.length < 3 || IGNORED_CONST_NAMES.has(normalized)) {
    return null
  }
  return normalized
}

function stripNumericSeparators(raw: string): string {
  return raw
    .replaceAll('_', '')
    .replace(/(?<=[0-9a-fA-F])'(?=[0-9a-fA-F])/gu, '')
}

function parseIntAtom(atom: string): bigint | null {
  const cleaned = stripNumericSeparators(
    atom
      .trim()
      .replace(/(?:usize|isize|[ui](?:8|16|32|64|128)|ull|ul|ll|u|l)$/iu, ''),
  )
  if (!cleaned) {
    return null
  }
  const validInt =
    /^-?\d+$/u.test(cleaned) ||
    /^0x[0-9a-f]+$/iu.test(cleaned) ||
    /^0b[01]+$/iu.test(cleaned) ||
    /^0o[0-7]+$/iu.test(cleaned)
  return validInt ? BigInt(cleaned) : null
}

function formatNonTrivialBigInt(val: bigint): string | null {
  const str = val.toString()
  return TRIVIAL_NUMS.has(str) ? null : `#num:${str}`
}

function evaluateProductExpr(compact: string): string | null {
  if (!/^[0-9a-fxbo_A-FXBO'*\s]+$/u.test(compact) || !compact.includes('*')) {
    return null
  }
  let acc = 1n
  for (const part of compact.split('*')) {
    const val = parseIntAtom(part)
    if (val === null) {
      return null
    }
    acc *= val
  }
  return formatNonTrivialBigInt(acc)
}

function evaluateShiftExpr(compact: string): string | null {
  const shift = /^([^<>]+)\s*(<<|>>)\s*([^<>]+)$/u.exec(compact)
  if (!shift) {
    return null
  }
  const lhs = parseIntAtom(shift[1]!)
  const rhs = parseIntAtom(shift[3]!)
  if (lhs === null || rhs === null || rhs < 0n || rhs > 62n) {
    return null
  }
  return formatNonTrivialBigInt(shift[2] === '<<' ? lhs << rhs : lhs >> rhs)
}

function evaluatePureIntExpr(expr: string): string | null {
  const compact = expr.replace(/^\((.+)\)$/u, '$1').trim()
  const single = parseIntAtom(compact)
  if (single !== null) {
    return formatNonTrivialBigInt(single)
  }
  return evaluateProductExpr(compact) ?? evaluateShiftExpr(compact)
}

function skipLiteralSpan(raw: string, start: number, delim: string): number {
  let i = start + 1
  if (delim === '/') {
    let inCharClass = false
    while (i < raw.length) {
      const ch = raw[i]!
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '[') {
        inCharClass = true
      } else if (ch === ']') {
        inCharClass = false
      } else if (ch === '/' && !inCharClass) {
        return i + 1
      }
      i += 1
    }
    return raw.length
  }
  while (i < raw.length && raw[i] !== delim) {
    i += raw[i] === '\\' ? 2 : 1
  }
  return i + 1
}

function stripTrailingCommentOutsideLiterals(raw: string): string {
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]!
    if (
      ch === '"' ||
      ch === '`' ||
      (ch === "'" && !isNonLiteralSingleQuote(raw, i))
    ) {
      i = skipLiteralSpan(raw, i, ch)
      continue
    }
    if (ch === '/' && (raw[i + 1] === '/' || raw[i + 1] === '*')) {
      if (raw[i + 1] === '*') {
        const end = raw.indexOf('*/', i + 2)
        if (end !== -1 && end + 2 < raw.length) {
          i = end + 2
          continue
        }
      }
      return raw.slice(0, i).trim()
    }
    if (isRegexStartAt(raw, i)) {
      i = skipLiteralSpan(raw, i, '/')
      continue
    }
    i += 1
  }
  return raw.trim()
}

function isRegexStartAt(inner: string, idx: number): boolean {
  if (inner[idx] !== '/' || inner[idx + 1] === '/' || inner[idx + 1] === '*') {
    return false
  }
  let hasPrev = false
  for (let p = idx - 1; p >= 0; p -= 1) {
    const prev = inner[p]!
    if (prev === ' ' || prev === '\t' || prev === '\n' || prev === '\r') {
      continue
    }
    if (!REGEX_PRECEDING_CHARS.has(prev)) {
      return false
    }
    hasPrev = true
    break
  }
  if (!hasPrev && idx > 0 && inner.slice(0, idx).trim().length > 0) {
    return false
  }
  const end = skipLiteralSpan(inner, idx, '/')
  return end > idx + 2 && end <= inner.length && inner[end - 1] === '/'
}

function splitTopLevelCommas(inner: string): string[] {
  const items: string[] = []
  let spanStart = 0
  let i = 0
  while (i < inner.length) {
    const ch = inner[i]!
    if (
      ch === '"' ||
      ch === '`' ||
      (ch === "'" && !isNonLiteralSingleQuote(inner, i))
    ) {
      i = skipLiteralSpan(inner, i, ch)
      continue
    }
    if (isRegexStartAt(inner, i)) {
      i = skipLiteralSpan(inner, i, '/')
      continue
    }
    if (ch === ',') {
      const item = inner.slice(spanStart, i).trim()
      if (item) {
        items.push(item)
      }
      spanStart = i + 1
    }
    i += 1
  }
  const tail = inner.slice(spanStart).trim()
  if (tail) {
    items.push(tail)
  }
  return items
}

function normalizeCollectionElements(inner: string): string | null {
  const unwrapped = /^\{\s*([\s\S]*)\s*\}$/u.exec(inner.trim())
  const body = unwrapped ? unwrapped[1]! : inner
  const items = splitTopLevelCommas(body)
  if (items.length < 2) {
    return null
  }
  const normalized: string[] = []
  for (const item of items) {
    const val = normalizeConstantValue(item)
    if (!val || val.startsWith('#arr:')) {
      return null
    }
    normalized.push(val)
  }
  return `#arr:[${normalized.join(',')}]`
}

function normalizeStringOrRegexLiteral(expr: string): string | null {
  if (
    /^\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[dgimsuvy]*$/u.test(expr)
  ) {
    return `#re:${expr}`
  }
  const byteStr = /^\*?b(["'])(.+)\1$/u.exec(expr)
  if (byteStr && byteStr[2]!.length >= 2) {
    return `#str:${byteStr[2]}`
  }
  const strMatch = /^(["'`])(.*)\1$/u.exec(expr)
  if (!strMatch) {
    return null
  }
  const body = strMatch[2]!
  if (body.length < 2 || (strMatch[1] === '`' && body.includes('${'))) {
    return null
  }
  return `#str:${body}`
}

function normalizeNumericLiteral(expr: string): string | null {
  const intVal = evaluatePureIntExpr(expr)
  if (intVal) {
    return intVal
  }
  const floatCleaned = stripNumericSeparators(
    expr.replace(/(?:f32|f64)$/iu, ''),
  )
  if (!/^-?\d+\.\d+$/u.test(floatCleaned)) {
    return null
  }
  const n = Number(floatCleaned)
  return Number.isFinite(n) && !TRIVIAL_NUMS.has(String(n)) ? `#num:${n}` : null
}

export function normalizeConstantValue(rawExpr: string): string | null {
  const expr = stripTrailingCommentOutsideLiterals(rawExpr)
    .replace(/;\s*$/u, '')
    .replace(/\s+as\s+const$/u, '')
    .trim()
  if (!expr || expr === 'true' || expr === 'false' || expr === 'iota') {
    return null
  }
  const literal =
    normalizeStringOrRegexLiteral(expr) ?? normalizeNumericLiteral(expr)
  if (literal) {
    return literal
  }
  const wrappedCollection =
    /^(?:new\s+Set(?:\s*<[^>]+>)?|Object\.freeze)\s*\(\s*\[([\s\S]*)\]\s*\)$/u.exec(
      expr,
    ) ??
    /^&?\s*\[([\s\S]*)\]$/u.exec(expr) ??
    /^(?:\[(?:\d*|\.\.\.)\][A-Za-z0-9_*]+)?\s*\{([\s\S]*)\}$/u.exec(expr)
  return wrappedCollection
    ? normalizeCollectionElements(wrappedCollection[1]!)
    : null
}

// Explicit 3-state machine for scanning Go top-level vs `const (...)` and `var (...)` blocks.
type GoScanState = 'top-level' | 'in-const-block' | 'in-var-block'

function readContinuationValue(
  lines: readonly string[],
  startIdx: number,
  initialRhs: string,
): { readonly rhs: string; readonly endIndex: number } {
  let idx = startIdx
  let rhs = stripTrailingCommentOutsideLiterals(initialRhs.trim())
  if (!rhs) {
    for (let k = idx + 1, { length } = lines; k < length; k += 1) {
      const nextTrimmed = lines[k]!.trim()
      if (isPureCommentOrBlank(nextTrimmed)) {
        continue
      }
      rhs = stripTrailingCommentOutsideLiterals(nextTrimmed)
      idx = k
      break
    }
  }
  let depth = countLineDelimiterDelta(rhs)
  if (depth <= 0) {
    return { rhs, endIndex: idx }
  }
  const parts = [rhs]
  const limit = Math.min(lines.length, idx + MAX_MULTILINE_INIT_LINES)
  let endIndex = idx
  for (let j = idx + 1; j < limit; j += 1) {
    endIndex = j
    const rawTrimmed = lines[j]!.trim()
    if (isPureCommentOrBlank(rawTrimmed)) {
      continue
    }
    const seg = stripTrailingCommentOutsideLiterals(rawTrimmed)
    if (seg) {
      parts.push(seg)
      depth += countLineDelimiterDelta(seg)
    }
    if (depth <= 0) {
      break
    }
  }
  return { rhs: parts.join(' '), endIndex }
}

const GO_COLLECTION_TYPE_RE =
  /^var\s+([A-Za-z][A-Za-z0-9_]{2,})\s*(?:\[(?:\d*|\.\.\.)\][A-Za-z0-9_*]+\s*)?=\s*(\[(?:\d*|\.\.\.)\][A-Za-z0-9_*]+\s*\{.*)$/u

const GO_BLOCK_COLLECTION_RE =
  /^([A-Za-z][A-Za-z0-9_]{2,})\s*(?:\[(?:\d*|\.\.\.)\][A-Za-z0-9_*]+\s*)?=\s*(\[(?:\d*|\.\.\.)\][A-Za-z0-9_*]+\s*\{.*)$/u

function matchGoTopLevelLine(
  line: string,
  clean: string,
): {
  readonly nextState: GoScanState
  readonly match?: readonly [string, string]
} {
  if (line.startsWith(' ') || line.startsWith('\t')) {
    return { nextState: 'top-level' }
  }
  if (/^const\s*\(\s*$/u.test(clean)) {
    return { nextState: 'in-const-block' }
  }
  if (/^var\s*\(\s*$/u.test(clean)) {
    return { nextState: 'in-var-block' }
  }
  const m =
    /^const\s+([A-Za-z][A-Za-z0-9_]{2,})\s*(?:[A-Za-z0-9_[\].*]+\s*)?=\s*(.*)$/u.exec(
      clean,
    ) ?? GO_COLLECTION_TYPE_RE.exec(clean)
  return m
    ? { nextState: 'top-level', match: [m[1]!, m[2]!] }
    : { nextState: 'top-level' }
}

function matchGoConstantLine(
  line: string,
  trimmed: string,
  state: GoScanState,
): {
  readonly nextState: GoScanState
  readonly match?: readonly [string, string]
} {
  const clean = stripTrailingCommentOutsideLiterals(trimmed)
  if (state === 'top-level') {
    return matchGoTopLevelLine(line, clean)
  }
  if (clean.startsWith(')')) {
    return { nextState: 'top-level' }
  }
  const m =
    state === 'in-var-block'
      ? GO_BLOCK_COLLECTION_RE.exec(clean)
      : /^([A-Za-z][A-Za-z0-9_]{2,})\s*(?:[A-Za-z0-9_[\].*]+\s*)?=\s*(.*)$/u.exec(
          clean,
        )
  return m ? { nextState: state, match: [m[1]!, m[2]!] } : { nextState: state }
}

function isNativeRustLikeLang(lang: CanonDryLang): boolean {
  return lang === 'rust' || lang === 'blood' || lang === 'rattle'
}

function matchNonGoConstantLine(
  lang: Exclude<CanonDryLang, 'go'>,
  line: string,
  trimmed: string,
): readonly [string, string] | null {
  if (lang === 'cpp') {
    if (line.startsWith('  ') || line.startsWith('\t')) {
      return null
    }
    const m =
      /^#\s*define\s+([A-Z][A-Z0-9_]{2,})\s+([^\n(].*)$/u.exec(trimmed) ??
      /^(?:static\s+)?(?:inline\s+)?constexpr\s+[^=;()]+?\b([A-Z][A-Za-z0-9_]{2,}|k[A-Z][A-Za-z0-9_]{2,})\s*(?:\[[^\]]*\])?\s*=\s*(.*)$/u.exec(
        trimmed,
      ) ??
      /^(?:static\s+)?(?:inline\s+)?const\s+[^=;()]+?\b([A-Z][A-Z0-9_]{2,}|k[A-Z][A-Za-z0-9_]{2,})\s*(?:\[[^\]]*\])?\s*=\s*(.*)$/u.exec(
        trimmed,
      )
    return m ? [m[1]!, m[2]!] : null
  }
  if (isNativeRustLikeLang(lang)) {
    if (line.startsWith('    ') || line.startsWith('\t')) {
      return null
    }
    const m =
      /^(?:pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z][A-Z0-9_]{2,})\s*(?::[^=\n]+)?=\s*(.*)$/u.exec(
        line.trimStart(),
      )
    return m ? [m[1]!, m[2]!] : null
  }
  if (line.startsWith(' ') || line.startsWith('\t')) {
    return null
  }
  const m =
    /^(?:export\s+)?const\s+([A-Z][A-Z0-9_]{2,})\s*(?::[^=\n]+)?=\s*(.*)$/u.exec(
      line,
    )
  return m ? [m[1]!, m[2]!] : null
}

export function scanConstantsInFile(
  relPath: string,
  text: string,
  lexedArg?: readonly CanonLexedLine[],
  prodMaskArg?: readonly boolean[],
): RawFileConstant[] {
  const lang = classifyCanonDryLang(relPath)
  const lines = text.split('\n')
  const lexed = lexedArg ?? lexCanonSourceLines(lines, lang)
  const prodMask = prodMaskArg ?? computeCanonProductionMask(lines, lang, lexed)
  const found: RawFileConstant[] = []
  let goState: GoScanState = 'top-level'

  for (let i = 0, { length } = lines; i < length; i += 1) {
    if (!prodMask[i]) {
      continue
    }
    const line = lexed[i]!.code
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      continue
    }

    let hit: readonly [string, string] | null | undefined
    if (lang === 'go') {
      const step = matchGoConstantLine(line, trimmed, goState)
      goState = step.nextState
      hit = step.match
    } else {
      hit = matchNonGoConstantLine(lang, line, trimmed)
    }
    if (!hit) {
      continue
    }

    const declLine = i + 1
    const cont = readContinuationValue(lines, i, hit[1])
    i = cont.endIndex
    const normalizedName = normalizeConstantName(hit[0])
    if (!normalizedName) {
      continue
    }
    const normalizedValue = normalizeConstantValue(cont.rhs)
    if (normalizedValue) {
      found.push({
        line: declLine,
        rawName: hit[0],
        rawValue: cont.rhs,
        normalizedName,
        normalizedValue,
      })
    }
  }

  return found
}

interface MutableBucket {
  files: number
  generatedConstants: number
  constants: number
  canonicalConstants: number
  excusedDuplicates: number
  unexcusedDuplicates: number
  excusedDirectives: number
  excusedLines: number
}

function createBucket(): MutableBucket {
  return {
    files: 0,
    generatedConstants: 0,
    constants: 0,
    canonicalConstants: 0,
    excusedDuplicates: 0,
    unexcusedDuplicates: 0,
    excusedDirectives: 0,
    excusedLines: 0,
  }
}

function getOrCreateBucket<K>(
  map: Map<K, MutableBucket>,
  key: K,
): MutableBucket {
  let b = map.get(key)
  if (!b) {
    b = createBucket()
    map.set(key, b)
  }
  return b
}

function computePct(num: number, den: number): number {
  return den === 0 ? 100 : Number(((num / den) * 100).toFixed(2))
}

function finalizeBucket(key: string, b: MutableBucket): CanonDryBucketFloor {
  const effectiveFloor = b.canonicalConstants + b.excusedDuplicates
  return {
    key,
    files: b.files,
    generatedConstants: b.generatedConstants,
    constants: b.constants,
    canonicalConstants: b.canonicalConstants,
    excusedDuplicates: b.excusedDuplicates,
    unexcusedDuplicates: b.unexcusedDuplicates,
    excusedDirectives: b.excusedDirectives,
    excusedLines: b.excusedLines,
    effectiveFloor,
    distanceToFloor: b.unexcusedDuplicates,
    floorProximityPct: computePct(effectiveFloor, b.constants),
  }
}

function isValidDryBudgetSchema(b: CanonDryBudget): boolean {
  return (
    b.schemaVersion === 1 &&
    typeof b.maxExcusedSymbols === 'number' &&
    typeof b.maxExcusedDirectives === 'number' &&
    typeof b.maxExcusedLines === 'number'
  )
}

interface DryBudgetActualCounts {
  readonly excusedSymbols: number
  readonly excusedDirectives: number
  readonly excusedLines: number
  readonly unexcusedDuplicates: number
  readonly excusedHits?: number
  readonly unexcusedHits?: number
}

function collectDryBudgetViolations(
  budget: CanonDryBudget,
  counts: DryBudgetActualCounts,
): { readonly violations: string[]; readonly dropped: boolean } {
  const checks: ReadonlyArray<
    readonly [string, number | undefined, number | undefined]
  > = [
    ['Excused DRY symbols', counts.excusedSymbols, budget.maxExcusedSymbols],
    [
      'Excused DRY directives',
      counts.excusedDirectives,
      budget.maxExcusedDirectives,
    ],
    ['Excused DRY lines', counts.excusedLines, budget.maxExcusedLines],
    [
      'Unexcused duplicated constants',
      counts.unexcusedDuplicates,
      budget.maxUnexcusedDuplicates,
    ],
    ['Excused DRY rule hits', counts.excusedHits, budget.maxExcusedHits],
    ['Unexcused DRY rule hits', counts.unexcusedHits, budget.maxUnexcusedHits],
  ]
  const violations: string[] = []
  let dropped = false
  for (const [label, actual, limit] of checks) {
    if (typeof limit !== 'number' || typeof actual !== 'number') {
      continue
    }
    if (actual > limit) {
      violations.push(`${label} (${actual}) exceed budget (${limit})`)
    } else if (actual < limit) {
      dropped = true
    }
  }
  return { violations, dropped }
}

function evaluateDryBudget(
  rootDir: string,
  budgetRel: string,
  counts: DryBudgetActualCounts,
): CanonDryBudgetCheck | undefined {
  const budgetAbs = path.resolve(rootDir, budgetRel)
  if (!existsSync(budgetAbs)) {
    return undefined
  }
  const budget = JSON.parse(readFileSync(budgetAbs, 'utf8')) as CanonDryBudget
  if (!isValidDryBudgetSchema(budget)) {
    return {
      budgetPath: budgetRel,
      budget,
      violations: [`Invalid DRY budget schema in ${budgetRel}`],
      canRatchet: false,
    }
  }
  const { violations, dropped } = collectDryBudgetViolations(budget, counts)
  return {
    budgetPath: budgetRel,
    budget,
    violations,
    canRatchet: violations.length === 0 && dropped,
  }
}

interface PendingOccurrence {
  readonly file: string
  readonly line: number
  readonly lang: CanonDryLang
  readonly scope: string
  readonly rawName: string
  readonly rawValue: string
  readonly normalizedName: string
  readonly normalizedValue: string
  readonly excused: boolean
}

function comparePendingOccurrences(
  a: PendingOccurrence,
  b: PendingOccurrence,
): number {
  if (a.excused !== b.excused) {
    return a.excused ? 1 : -1
  }
  const f = a.file.localeCompare(b.file)
  return f !== 0 ? f : a.line - b.line
}

function compareDuplicateGroups(
  a: DuplicatedConstantGroup,
  b: DuplicatedConstantGroup,
): number {
  if (b.unexcusedDuplicates !== a.unexcusedDuplicates) {
    return b.unexcusedDuplicates - a.unexcusedDuplicates
  }
  if (b.occurrences.length !== a.occurrences.length) {
    return b.occurrences.length - a.occurrences.length
  }
  return a.normalizedName.localeCompare(b.normalizedName)
}

function recordBucketRole(
  lb: MutableBucket,
  sb: MutableBucket,
  role: ConstantOccurrenceRole,
): void {
  lb.constants += 1
  sb.constants += 1
  if (role === 'canonical') {
    lb.canonicalConstants += 1
    sb.canonicalConstants += 1
  } else if (role === 'excused-duplicate') {
    lb.excusedDuplicates += 1
    sb.excusedDuplicates += 1
  } else {
    lb.unexcusedDuplicates += 1
    sb.unexcusedDuplicates += 1
  }
}

function partitionConstantGroups(
  groups: ReadonlyMap<string, readonly PendingOccurrence[]>,
  generatedByKey: ReadonlyMap<string, string>,
  langBuckets: Map<CanonDryLang, MutableBucket>,
  scopeBuckets: Map<string, MutableBucket>,
): {
  readonly handAuthoredConstants: number
  readonly uniqueConstants: number
  readonly excusedDuplicates: number
  readonly unexcusedDuplicates: number
  readonly duplicateGroups: DuplicatedConstantGroup[]
} {
  let handAuthoredConstants = 0
  let uniqueConstants = 0
  let excusedDuplicates = 0
  let unexcusedDuplicates = 0
  const duplicateGroups: DuplicatedConstantGroup[] = []

  for (const [groupKey, rawList] of groups.entries()) {
    const ordered = rawList.toSorted(comparePendingOccurrences)
    const hasGeneratedCanonical = generatedByKey.has(groupKey)
    if (!hasGeneratedCanonical) {
      uniqueConstants += 1
    }
    let groupExcusedDups = 0
    let groupUnexcusedDups = 0
    const finalized: ConstantOccurrence[] = []

    for (let idx = 0, { length } = ordered; idx < length; idx += 1) {
      const item = ordered[idx]!
      handAuthoredConstants += 1
      const role: ConstantOccurrenceRole =
        idx === 0 && !hasGeneratedCanonical
          ? 'canonical'
          : item.excused
            ? 'excused-duplicate'
            : 'unexcused-duplicate'
      if (role === 'excused-duplicate') {
        excusedDuplicates += 1
        groupExcusedDups += 1
      } else if (role === 'unexcused-duplicate') {
        unexcusedDuplicates += 1
        groupUnexcusedDups += 1
      }
      recordBucketRole(
        getOrCreateBucket(langBuckets, item.lang),
        getOrCreateBucket(scopeBuckets, item.scope),
        role,
      )
      finalized.push({
        file: item.file,
        line: item.line,
        lang: item.lang,
        scope: item.scope,
        rawName: item.rawName,
        rawValue: item.rawValue,
        excused: item.excused,
        role,
      })
    }

    if (ordered.length >= 2 || hasGeneratedCanonical) {
      duplicateGroups.push({
        normalizedName: ordered[0]!.normalizedName,
        normalizedValue: ordered[0]!.normalizedValue,
        languages: CANON_DRY_LANG_ORDER.filter(l =>
          finalized.some(o => o.lang === l),
        ),
        excusedDuplicates: groupExcusedDups,
        unexcusedDuplicates: groupUnexcusedDups,
        occurrences: finalized,
      })
    }
  }

  return {
    handAuthoredConstants,
    uniqueConstants,
    excusedDuplicates,
    unexcusedDuplicates,
    duplicateGroups: duplicateGroups.toSorted(compareDuplicateGroups),
  }
}

interface ResolvedDryFileItem {
  readonly baseRoot: string
  readonly relInBase: string
  readonly displayRel: string
  readonly usePrimaryCache: boolean
}

function hasSpecialRootSpecs(
  rootDir: string,
  roots: readonly string[],
): boolean {
  const absPrimary = path.resolve(rootDir)
  for (const raw of roots) {
    const spec = parseCanonRootSpec(raw)
    if (spec.langFilter !== null) {
      return true
    }
    const resolved = path.resolve(absPrimary, spec.rootPath)
    if (
      resolved !== absPrimary &&
      !resolved.startsWith(`${absPrimary}${path.sep}`)
    ) {
      return true
    }
  }
  return false
}

function resolveDryScanTargets(
  rootDir: string,
  roots: readonly string[],
  excludePaths: readonly string[],
  cache?: CanonScanCache,
): {
  readonly files: ResolvedDryFileItem[]
  readonly citationRoots: string[]
} {
  const absPrimary = path.resolve(rootDir)
  if (!hasSpecialRootSpecs(rootDir, roots)) {
    const rels = collectFilesUnder(rootDir, roots, false, {
      includeGenerated: true,
      ...(cache ? { cache } : {}),
    }).filter(rel => !isExcludedRelPath(rel, excludePaths))
    return {
      files: rels.map(rel => ({
        baseRoot: absPrimary,
        relInBase: rel,
        displayRel: rel,
        usePrimaryCache: true,
      })),
      citationRoots: [absPrimary],
    }
  }

  const citationRootSet = new Set<string>([absPrimary])
  const seenKeys = new Set<string>()
  const items: ResolvedDryFileItem[] = []

  for (const raw of roots) {
    const { langFilter, rootPath } = parseCanonRootSpec(raw)
    const absTarget = path.resolve(absPrimary, rootPath)
    citationRootSet.add(absTarget)
    const insidePrimary =
      absTarget === absPrimary ||
      absTarget.startsWith(`${absPrimary}${path.sep}`)
    const baseRoot = insidePrimary ? absPrimary : absTarget
    const subRoots = insidePrimary
      ? [toPosix(path.relative(absPrimary, absTarget)) || '.']
      : ['.']
    const collected = collectFilesUnder(baseRoot, subRoots, false, {
      includeGenerated: true,
      ...(insidePrimary && cache ? { cache } : {}),
    })
    for (const rel of collected) {
      const cleanRel = rel.replace(/^\.\//u, '')
      if (isExcludedRelPath(cleanRel, excludePaths)) {
        continue
      }
      if (
        langFilter !== null &&
        classifyCanonDryLang(cleanRel) !== langFilter
      ) {
        continue
      }
      const dedupKey = `${baseRoot}\0${cleanRel}`
      if (seenKeys.has(dedupKey)) {
        continue
      }
      seenKeys.add(dedupKey)
      items.push({
        baseRoot,
        relInBase: cleanRel,
        displayRel: cleanRel,
        usePrimaryCache: insidePrimary,
      })
    }
  }

  return { files: items, citationRoots: [...citationRootSet] }
}

interface MutableRuleExcuseTracker {
  readonly index: number
  readonly record: DryExcuseRecord
  readonly lineSet: ReadonlySet<number>
  usedCount: number
}

function scanPluggableRulesOnFile(
  displayRel: string,
  lang: CanonDryLang,
  lines: readonly string[],
  lexed: readonly CanonLexedLine[],
  prodMask: readonly boolean[],
  rules: ReadonlyArray<CanonDryRule<CanonDryLang>>,
  patternRuleIds: ReadonlySet<string>,
  rawExcuses: readonly DryExcuseRecord[],
  issues: DryExcuseIssue[],
): {
  readonly hits: Array<CanonDryRuleHit<CanonDryLang>>
  readonly excuses: DryExcuseRecord[]
} {
  const activeRules = rules.filter(r => !r.sites || r.sites.includes(lang))
  const trackers: MutableRuleExcuseTracker[] = rawExcuses.map(
    (record, index) => ({
      index,
      record,
      lineSet: new Set(record.excusedLines),
      usedCount: patternRuleIds.has(record.rule) ? 0 : record.symbols.length,
    }),
  )
  const hits: Array<CanonDryRuleHit<CanonDryLang>> = []

  for (let i = 0, { length } = lines; i < length; i += 1) {
    if (!prodMask[i]) {
      continue
    }
    const code = lexed[i]!.code.trim()
    if (code.length === 0) {
      continue
    }
    const lineNo = i + 1
    for (const rule of activeRules) {
      const matched = rule.matchLine(code, displayRel, lang)
      if (matched === null) {
        continue
      }
      const matchedTracker = trackers.find(
        t => t.record.rule === rule.id && t.lineSet.has(lineNo),
      )
      if (matchedTracker) {
        matchedTracker.usedCount += 1
      }
      hits.push({
        ruleId: rule.id,
        site: lang,
        file: displayRel,
        line: lineNo,
        match: matched,
        snippet: lines[i]!.trim().slice(0, 120),
        excuse: matchedTracker
          ? {
              line: matchedTracker.record.line,
              scope: matchedTracker.record.scope,
              reason: matchedTracker.record.reason,
            }
          : null,
      })
    }
  }

  const updatedExcuses: DryExcuseRecord[] = []
  for (const t of trackers) {
    if (
      t.record.excusedLines.length > 0 &&
      t.usedCount === 0 &&
      patternRuleIds.has(t.record.rule)
    ) {
      issues.push({
        file: displayRel,
        line: t.record.line,
        kind: 'unused-excuse',
        message: `Canon ignore(${t.record.rule}) directive matched zero hits for rule "${t.record.rule}".`,
      })
    }
    updatedExcuses.push({ ...t.record, usedCount: t.usedCount })
  }

  return { hits, excuses: updatedExcuses }
}

function summarizePluggableRules(
  rules: ReadonlyArray<CanonDryRule<CanonDryLang>>,
  hits: ReadonlyArray<CanonDryRuleHit<CanonDryLang>>,
): CanonDryRuleSummary[] {
  return rules.map(rule => {
    const shared = rule.sharedCount ? rule.sharedCount() : 0
    const ruleHits = hits.filter(h => h.ruleId === rule.id)
    const excusedHits = ruleHits.filter(h => h.excuse !== null).length
    const unexcusedHits = ruleHits.length - excusedHits
    const denom = shared + unexcusedHits
    return {
      ruleId: rule.id,
      name: rule.name,
      shared,
      rawHits: ruleHits.length,
      excusedHits,
      unexcusedHits,
      floorProximityPct: computePct(shared, denom),
      atFloor: unexcusedHits === 0,
    }
  })
}

interface CollectedDryFiles {
  readonly scannedFiles: number
  readonly generatedFiles: number
  readonly generatedConstants: number
  readonly generatedByKey: Map<string, string>
  readonly totalExcusedLines: number
  readonly allExcusedSymbols: Set<string>
  readonly excuses: DryExcuseRecord[]
  readonly issues: DryExcuseIssue[]
  readonly ruleHits: Array<CanonDryRuleHit<CanonDryLang>>
  readonly groups: Map<string, PendingOccurrence[]>
  readonly langBuckets: Map<CanonDryLang, MutableBucket>
  readonly scopeBuckets: Map<string, MutableBucket>
}

function isExcludedRelPath(
  relFile: string,
  excludePaths: readonly string[],
): boolean {
  for (const raw of excludePaths) {
    const prefix = toPosix(raw).replace(/\/+$/u, '')
    if (prefix && (relFile === prefix || relFile.startsWith(`${prefix}/`))) {
      return true
    }
  }
  return false
}

function recordGeneratedFileConstants(
  relFile: string,
  text: string,
  lb: MutableBucket,
  sb: MutableBucket,
  generatedByKey: Map<string, string>,
): number {
  const genConsts = scanConstantsInFile(relFile, text)
  lb.generatedConstants += genConsts.length
  sb.generatedConstants += genConsts.length
  for (const c of genConsts) {
    const key = `${c.normalizedName}\0${c.normalizedValue}`
    if (!generatedByKey.has(key)) {
      generatedByKey.set(key, `${relFile}:${c.line}`)
    }
  }
  return genConsts.length
}

interface MutableDryCollector {
  scannedFiles: number
  generatedFiles: number
  generatedConstants: number
  totalExcusedLines: number
  readonly generatedByKey: Map<string, string>
  readonly allExcusedSymbols: Set<string>
  readonly excuses: DryExcuseRecord[]
  readonly issues: DryExcuseIssue[]
  readonly ruleHits: Array<CanonDryRuleHit<CanonDryLang>>
  readonly groups: Map<string, PendingOccurrence[]>
  readonly langBuckets: Map<CanonDryLang, MutableBucket>
  readonly scopeBuckets: Map<string, MutableBucket>
}

interface DryFileScanEnv {
  readonly roots: readonly string[]
  readonly citationRoots: readonly string[]
  readonly minReasonLength: number
  readonly rules: ReadonlyArray<CanonDryRule<CanonDryLang>> | undefined
  readonly patternRuleIds: ReadonlySet<string>
  readonly validRuleIds: ReadonlySet<string> | undefined
  readonly cache: CanonScanCache | undefined
}

function readDryTargetText(
  item: ResolvedDryFileItem,
  cache: CanonScanCache | undefined,
): string {
  return item.usePrimaryCache
    ? readCanonFileCached(item.baseRoot, item.relInBase, cache)
    : readFileSync(path.resolve(item.baseRoot, item.relInBase), 'utf8')
}

function isGeneratedSourcePath(relFile: string): boolean {
  return relFile.includes('.generated.') || relFile.includes('engine_constants')
}

function recordHandAuthoredConstantsForFile(
  relFile: string,
  lang: CanonDryLang,
  scope: string,
  text: string,
  lexed: readonly CanonLexedLine[],
  prodMask: readonly boolean[],
  excusedLineSet: ReadonlySet<number>,
  excusedSymbolSet: ReadonlySet<string>,
  groups: Map<string, PendingOccurrence[]>,
): void {
  for (const c of scanConstantsInFile(relFile, text, lexed, prodMask)) {
    const excused =
      excusedLineSet.has(c.line) || excusedSymbolSet.has(c.rawName)
    const key = `${c.normalizedName}\0${c.normalizedValue}`
    const list = groups.get(key) ?? []
    list.push({
      file: relFile,
      line: c.line,
      lang,
      scope,
      rawName: c.rawName,
      rawValue: c.rawValue,
      normalizedName: c.normalizedName,
      normalizedValue: c.normalizedValue,
      excused,
    })
    groups.set(key, list)
  }
}

function processSingleDryTargetFile(
  item: ResolvedDryFileItem,
  env: DryFileScanEnv,
  col: MutableDryCollector,
): void {
  const text = readDryTargetText(item, env.cache)
  const relFile = item.displayRel
  const lang = classifyCanonDryLang(relFile)
  const scope = deriveScopeKey(relFile, env.roots)
  const lb = getOrCreateBucket(col.langBuckets, lang)
  const sb = getOrCreateBucket(col.scopeBuckets, scope)

  if (isGeneratedSourcePath(relFile)) {
    col.generatedFiles += 1
    col.generatedConstants += recordGeneratedFileConstants(
      relFile,
      text,
      lb,
      sb,
      col.generatedByKey,
    )
    return
  }

  col.scannedFiles += 1
  lb.files += 1
  sb.files += 1

  const lines = text.split('\n')
  const lexed = lexCanonSourceLines(lines, lang)
  const prodMask = computeCanonProductionMask(lines, lang, lexed)
  const ex = scanDryExcusesInFile(
    relFile,
    text,
    item.baseRoot,
    env.minReasonLength,
    {
      ...(env.validRuleIds ? { validRuleIds: env.validRuleIds } : {}),
      patternRuleIds: env.patternRuleIds,
      citationRoots: env.citationRoots,
      requireSymbolMatch: true,
      lexed,
      prodMask,
    },
  )

  col.issues.push(...ex.issues)
  let fileExcuses = ex.excuses
  if (env.rules && env.rules.length > 0) {
    const ruleScan = scanPluggableRulesOnFile(
      relFile,
      lang,
      lines,
      lexed,
      prodMask,
      env.rules,
      env.patternRuleIds,
      ex.excuses,
      col.issues,
    )
    col.ruleHits.push(...ruleScan.hits)
    fileExcuses = ruleScan.excuses
  }

  col.excuses.push(...fileExcuses)
  col.totalExcusedLines += ex.excusedLineSet.size
  lb.excusedDirectives += fileExcuses.length
  lb.excusedLines += ex.excusedLineSet.size
  sb.excusedDirectives += fileExcuses.length
  sb.excusedLines += ex.excusedLineSet.size
  for (const sym of ex.excusedSymbolSet) {
    col.allExcusedSymbols.add(`${relFile}\0${sym}`)
  }

  recordHandAuthoredConstantsForFile(
    relFile,
    lang,
    scope,
    text,
    lexed,
    prodMask,
    ex.excusedLineSet,
    ex.excusedSymbolSet,
    col.groups,
  )
}

function collectDryFilesData(
  rootDir: string,
  roots: readonly string[],
  excludePaths: readonly string[],
  minReasonLength: number,
  rules: ReadonlyArray<CanonDryRule<CanonDryLang>> | undefined,
  explicitValidRuleIds: ReadonlySet<string> | undefined,
  cache?: CanonScanCache,
): CollectedDryFiles {
  const { files, citationRoots } = resolveDryScanTargets(
    rootDir,
    roots,
    excludePaths,
    cache,
  )
  const patternRuleIds = new Set((rules ?? []).map(r => r.id))
  const validRuleIds =
    explicitValidRuleIds ??
    (rules && rules.length > 0 ? patternRuleIds : undefined)

  const col: MutableDryCollector = {
    scannedFiles: 0,
    generatedFiles: 0,
    generatedConstants: 0,
    totalExcusedLines: 0,
    generatedByKey: new Map(),
    allExcusedSymbols: new Set(),
    excuses: [],
    issues: [],
    ruleHits: [],
    groups: new Map(),
    langBuckets: new Map(),
    scopeBuckets: new Map(),
  }
  const env: DryFileScanEnv = {
    roots,
    citationRoots,
    minReasonLength,
    rules,
    patternRuleIds,
    validRuleIds,
    cache,
  }
  for (const item of files) {
    processSingleDryTargetFile(item, env, col)
  }
  return col
}

function finalizeScopeBuckets(
  scopeBuckets: ReadonlyMap<string, MutableBucket>,
): CanonDryBucketFloor[] {
  return [...scopeBuckets.entries()]
    .map(([k, b]) => finalizeBucket(k, b))
    .toSorted((a, b) =>
      b.distanceToFloor !== a.distanceToFloor
        ? b.distanceToFloor - a.distanceToFloor
        : a.key.localeCompare(b.key),
    )
}

function buildDryFloorSummary(
  collected: CollectedDryFiles,
  partitioned: ReturnType<typeof partitionConstantGroups>,
): CanonDryFloorSummary {
  const effectiveFloor =
    partitioned.uniqueConstants + partitioned.excusedDuplicates
  const totalWithGen =
    partitioned.handAuthoredConstants + collected.generatedConstants
  const byLanguage = CANON_DRY_LANG_ORDER.filter(l =>
    collected.langBuckets.has(l),
  ).map(l => finalizeBucket(l, collected.langBuckets.get(l)!))
  const byScope = finalizeScopeBuckets(collected.scopeBuckets)
  return {
    generatedConstants: collected.generatedConstants,
    handAuthoredConstants: partitioned.handAuthoredConstants,
    uniqueConstants: partitioned.uniqueConstants,
    excusedDuplicates: partitioned.excusedDuplicates,
    unexcusedDuplicates: partitioned.unexcusedDuplicates,
    effectiveFloor,
    distanceToFloor: partitioned.unexcusedDuplicates,
    floorProximityPct: computePct(
      effectiveFloor,
      partitioned.handAuthoredConstants,
    ),
    overallSharedPct: computePct(
      effectiveFloor + collected.generatedConstants,
      totalWithGen,
    ),
    byLanguage,
    byScope,
  }
}

function resolveNormalizedDryConfig(config: CanonDryConfig) {
  return {
    roots: config.portRoots ?? config.scanRoots ?? DEFAULT_SCAN_ROOTS,
    excludePaths: config.excludePaths ?? [],
    minReasonLength: config.minReasonLength ?? DEFAULT_DRY_MIN_REASON_LEN,
    budgetRel: config.budgetPath ?? DEFAULT_DRY_BUDGET_REL,
    rules: config.rules && config.rules.length > 0 ? config.rules : undefined,
  }
}

export function runCanonDryAudit(
  rootDir: string,
  config: CanonDryConfig = {},
  cache?: CanonScanCache,
): CanonDryReport {
  const norm = resolveNormalizedDryConfig(config)
  const collected = collectDryFilesData(
    rootDir,
    norm.roots,
    norm.excludePaths,
    norm.minReasonLength,
    norm.rules,
    config.validRuleIds,
    cache,
  )
  const partitioned = partitionConstantGroups(
    collected.groups,
    collected.generatedByKey,
    collected.langBuckets,
    collected.scopeBuckets,
  )
  const floor = buildDryFloorSummary(collected, partitioned)
  const excusedRuleHits = collected.ruleHits.filter(
    h => h.excuse !== null,
  ).length
  const unexcusedRuleHits = collected.ruleHits.length - excusedRuleHits
  const ruleCounts = norm.rules
    ? { excusedHits: excusedRuleHits, unexcusedHits: unexcusedRuleHits }
    : {}
  const budgetCheck = evaluateDryBudget(rootDir, norm.budgetRel, {
    excusedSymbols: collected.allExcusedSymbols.size,
    excusedDirectives: collected.excuses.length,
    excusedLines: collected.totalExcusedLines,
    unexcusedDuplicates: partitioned.unexcusedDuplicates,
    ...ruleCounts,
  })
  const ruleReportFields = norm.rules
    ? {
        excusedRuleHits,
        unexcusedRuleHits,
        ruleHits: collected.ruleHits,
        ruleSummaries: summarizePluggableRules(norm.rules, collected.ruleHits),
      }
    : {}
  const ok =
    collected.issues.length === 0 &&
    (budgetCheck?.violations.length ?? 0) === 0 &&
    (!norm.rules || unexcusedRuleHits === 0)

  return {
    ok,
    scannedFiles: collected.scannedFiles,
    generatedFiles: collected.generatedFiles,
    excusedSymbols: collected.allExcusedSymbols.size,
    excusedDirectives: collected.excuses.length,
    excusedLines: collected.totalExcusedLines,
    unreasonedDirectives: collected.excuses.filter(e => !e.hasReason).length,
    floor,
    duplicateGroups: partitioned.duplicateGroups,
    excuses: collected.excuses,
    issues: collected.issues,
    ...ruleReportFields,
    ...(budgetCheck ? { budgetCheck } : {}),
  }
}

export function formatCanonDryFloorBreakdown(report: CanonDryReport): string[] {
  const { floor } = report
  const lines: string[] = [
    `Floor breakdown: ${floor.effectiveFloor}/${floor.handAuthoredConstants} hand-authored constants at floor (${floor.floorProximityPct}% proximity, distance=${floor.distanceToFloor} unexcused dup(s), +${floor.generatedConstants} generated shared, overall=${floor.overallSharedPct}%)`,
  ]
  if (floor.byLanguage.length > 0) {
    lines.push(
      `By language: ${floor.byLanguage
        .map(
          b =>
            `${b.key}=${b.floorProximityPct}% (${b.effectiveFloor}/${b.constants}, dist=${b.distanceToFloor}, gen=${b.generatedConstants}, excusedLines=${b.excusedLines})`,
        )
        .join(' · ')}`,
    )
  }
  if (report.ruleSummaries && report.ruleSummaries.length > 0) {
    lines.push(
      `By rule: ${report.ruleSummaries
        .map(
          r =>
            `${r.ruleId}=${r.floorProximityPct}% (shared=${r.shared}, excused=${r.excusedHits}, unexcused=${r.unexcusedHits})`,
        )
        .join(' · ')}`,
    )
  }
  const activeScopes = floor.byScope.filter(
    b =>
      b.distanceToFloor > 0 || b.excusedLines > 0 || b.generatedConstants > 0,
  )
  for (const s of activeScopes.slice(0, 8)) {
    lines.push(
      `Scope ${s.key}: ${s.floorProximityPct}% (${s.effectiveFloor}/${s.constants} at floor, dist=${s.distanceToFloor}, gen=${s.generatedConstants}, excusedLines=${s.excusedLines})`,
    )
  }
  for (const dup of report.duplicateGroups
    .filter(g => g.unexcusedDuplicates > 0)
    .slice(0, 6)) {
    const locs = dup.occurrences
      .slice(0, 4)
      .map(o => `${o.file}:${o.line}${o.excused ? ' (excused)' : ''}`)
      .join(', ')
    lines.push(
      `Above floor: ${dup.normalizedName} (${dup.occurrences.length}x across ${dup.languages.join('/')}, unexcused=${dup.unexcusedDuplicates}) -> ${locs}`,
    )
  }
  return lines
}

export function ratchetCanonDryBudget(
  rootDir: string,
  report: CanonDryReport,
  budgetRel = DEFAULT_DRY_BUDGET_REL,
): { ok: boolean; message: string } {
  if (
    report.issues.length > 0 ||
    (report.unexcusedRuleHits ?? 0) > 0 ||
    (report.budgetCheck && report.budgetCheck.violations.length > 0)
  ) {
    return {
      ok: false,
      message:
        'Cannot ratchet DRY canon budget while excuse issues or budget violations remain.',
    }
  }
  const nextBudget: CanonDryBudget = {
    schemaVersion: 1,
    maxExcusedSymbols: report.excusedSymbols,
    maxExcusedDirectives: report.excusedDirectives,
    maxExcusedLines: report.excusedLines,
    maxUnexcusedDuplicates: report.floor.unexcusedDuplicates,
    ...(report.excusedRuleHits !== undefined
      ? {
          maxExcusedHits: report.excusedRuleHits,
          maxUnexcusedHits: report.unexcusedRuleHits ?? 0,
        }
      : {}),
  }
  const budgetAbs = path.resolve(rootDir, budgetRel)
  mkdirSync(path.dirname(budgetAbs), { recursive: true })
  writeFileSync(budgetAbs, `${JSON.stringify(nextBudget, null, 2)}\n`, 'utf8')
  return {
    ok: true,
    message: `Ratcheted ${budgetRel} to symbols=${nextBudget.maxExcusedSymbols}, directives=${nextBudget.maxExcusedDirectives}, lines=${nextBudget.maxExcusedLines}, unexcusedDuplicates=${nextBudget.maxUnexcusedDuplicates}.`,
  }
}

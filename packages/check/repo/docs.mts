import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

type CheckTimelessDocsFn = (
  file: string,
  content: string,
) => Array<{ line: number; message: string }>
type ScanAgentsBulletIndexFn = (
  markdown: string,
  options?: { maxBulletChars?: number; checkProseParagraphs?: boolean },
) => Array<{ line: number; rule: string; message: string }>
type ScanDocUnlinkedPrRefsFn = (
  relPath: string,
  markdown: string,
) => Array<{ line: number; col: number; ref: string; suggestion: string }>

interface CodifyDocsHelpers {
  readonly checkTimelessDocsText: CheckTimelessDocsFn
  readonly scanAgentsBulletIndexLines?: ScanAgentsBulletIndexFn
  readonly scanDocUnlinkedPrRefs?: ScanDocUnlinkedPrRefsFn
}

let cachedCodifyHelpers: CodifyDocsHelpers | undefined

const CODIFY_BUNDLE_FALLBACK_SPECS = [
  '../codify/codify.generated.mjs',
  '../codify/dist/codify.generated.mjs',
] as const

function resolveCodifyExport<T>(
  req: NodeRequire,
  sourceSpec: string,
  exportName: string,
): T | undefined {
  for (const spec of [sourceSpec, ...CODIFY_BUNDLE_FALLBACK_SPECS]) {
    try {
      const mod = req(spec) as Record<string, unknown>
      if (typeof mod[exportName] === 'function') {
        return mod[exportName] as T
      }
    } catch {
      // Module absent in standalone consumer checkouts; try next fallback.
    }
  }
  return undefined
}

function loadCodifyDocsHelpers(): CodifyDocsHelpers {
  if (cachedCodifyHelpers) {
    return cachedCodifyHelpers
  }
  const req = createRequire(import.meta.url)
  const timelessFn = resolveCodifyExport<CheckTimelessDocsFn>(
    req,
    '../codify/check-timeless-docs.mts',
    'checkTimelessDocsText',
  )
  const agentsFn = resolveCodifyExport<ScanAgentsBulletIndexFn>(
    req,
    '../codify/agents-index-rules.mts',
    'scanAgentsBulletIndexLines',
  )
  const prRefsFn = resolveCodifyExport<ScanDocUnlinkedPrRefsFn>(
    req,
    '../codify/pr-ref-links.mts',
    'scanDocUnlinkedPrRefs',
  )
  cachedCodifyHelpers = {
    checkTimelessDocsText: timelessFn ?? (() => []),
    ...(agentsFn ? { scanAgentsBulletIndexLines: agentsFn } : {}),
    ...(prRefsFn ? { scanDocUnlinkedPrRefs: prRefsFn } : {}),
  }
  return cachedCodifyHelpers
}

export type DocIssueKind = 'placement' | 'link' | 'readability' | 'style'

export interface DocIssue {
  kind: DocIssueKind
  file: string
  line?: number
  message: string
}

export interface DocStyleOptions {
  maxGradeLevel?: number
  maxSentenceWords?: number
  includeArchives?: boolean
  forceStandaloneFallbacks?: boolean
}

export interface DocStyleReport {
  filesChecked: number
  proseFilesChecked: number
  errors: DocIssue[]
  warnings: DocIssue[]
}

const STANDARD_DOC_BASENAMES = new Set([
  'AGENTS.md',
  'ATTRIBUTION.md',
  'CHANGELOG.md',
  'CLAUDE.md',
  'CODE_OF_CONDUCT.md',
  'CONTRIBUTING.md',
  'LICENSE.md',
  'README.md',
  'SECURITY.md',
])

const SKIP_DIRS = new Set([
  '.cache',
  '.git',
  '.github',
  '.repo-map',
  'build',
  'dist',
  'node_modules',
  'target',
  'test262',
  'third_party',
  'upstream',
])

const PULK_SENTINEL_FILES = new Set([
  '.pulk/scripts/setup/disabled-ca-dir/README.md',
])

const STYLE_RULES: ReadonlyArray<{
  pattern: RegExp
  message: string
}> = [
  {
    pattern:
      /\b(simply|easily|obviously|trivially|effortlessly|straightforward)\b/i,
    message:
      'Avoid minimizing or hype words (Google developer style); remove "$0"',
  },
  {
    pattern:
      /\bjust\s+(?:run|call|use|add|pass|set|import|install|open|click|copy|type|put|create)\b/i,
    message:
      'Avoid minimizing "just <verb>" in instructions (Google developer style); use direct imperative instead of "$0"',
  },
  {
    pattern: /\b(e\.g\.|i\.e\.|etc\.|et\s+al\.)/i,
    message:
      'Avoid Latin abbreviation "$0" (Google developer style); write plain English ("for example", "that is", "and more")',
  },
  {
    pattern: /\blet['’]s\b/i,
    message:
      'Avoid "let\'s" (Google developer style); address the reader directly with "you" or imperative verbs',
  },
  {
    pattern:
      /\bwill\s+(?:return|output|throw|fail|parse|emit|create|produce|run|print|exit|reject|accept)\b/i,
    message:
      'Use present tense instead of future tense "$0" (Google developer style)',
  },
]

const BARE_LINK_TEXT_RE = /\[(?:click\s+here|here)\]\(/i
const DEFAULT_MAX_GRADE = 3.9
const DEFAULT_MAX_SENTENCE_WORDS = 28
const MIN_PROSE_WORDS_FOR_FK = 40

function normalizeRel(root: string, file: string): string {
  return path.relative(root, file).replaceAll(path.sep, '/')
}

function isSkippedDocRelPath(rel: string): boolean {
  const segments = rel.split('/')
  for (let i = 0; i + 1 < segments.length; i += 1) {
    if (SKIP_DIRS.has(segments[i]!)) {
      return true
    }
  }
  return false
}

function listGitMarkdownFiles(root: string): string[] | undefined {
  if (!existsSync(path.join(root, '.git'))) {
    return undefined
  }
  const res = spawnSync(
    'git',
    [
      '-C',
      root,
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') {
    return undefined
  }
  const files: string[] = []
  for (const raw of res.stdout.split('\0')) {
    if (!raw || !raw.endsWith('.md')) {
      continue
    }
    const rel = raw.replaceAll('\\', '/')
    if (isSkippedDocRelPath(rel)) {
      continue
    }
    try {
      if (statSync(path.join(root, rel)).isFile()) {
        files.push(rel)
      }
    } catch {
      // Unstaged deleted path; skip.
    }
  }
  return files.toSorted()
}

function walkMarkdownFiles(root: string, dir = root): string[] {
  const results: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) {
        continue
      }
      results.push(...walkMarkdownFiles(root, full))
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(normalizeRel(root, full))
    }
  }
  return results.toSorted()
}

function listAllMarkdownFiles(root: string): string[] {
  return listGitMarkdownFiles(root) ?? walkMarkdownFiles(root)
}

function readPulkManagedFiles(root: string): Set<string> {
  const lockPath = path.join(root, '.pulk/snippets.lock.json')
  if (!existsSync(lockPath)) {
    return new Set()
  }
  const parsed = JSON.parse(readFileSync(lockPath, 'utf8')) as {
    files?: Record<string, unknown>
  }
  return new Set(Object.keys(parsed.files ?? {}))
}

function isTemplateSourceFile(rel: string): boolean {
  return (
    rel.startsWith('packages/ai/catalog/') ||
    rel.startsWith('template/')
  )
}

function isActiveGuideFile(rel: string): boolean {
  if (
    rel.includes('/archive/') ||
    rel.includes('/experiments/') ||
    rel.startsWith('docs/audit/') ||
    rel.startsWith('docs/perf/') ||
    rel.startsWith('lang/rs/docs/performance/') ||
    rel.startsWith('conformance/') ||
    rel.startsWith('.config/') ||
    rel === 'AGENTS.md'
  ) {
    return false
  }
  return (
    rel === 'README.md' ||
    rel.startsWith('docs/') ||
    /^lang\/[^/]+\/README\.md$/u.test(rel)
  )
}

export function countSyllables(rawWord: string): number {
  const word = rawWord.toLowerCase().replace(/[^a-z]/g, '')
  if (word.length === 0) {
    return 0
  }
  if (word.length <= 3) {
    return 1
  }
  const stripped = word
    .replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/u, '')
    .replace(/^y/u, '')
  const groups = stripped.match(/[aeiouy]{1,2}/gu)
  return Math.max(1, groups ? groups.length : 1)
}

function stripNonProseLines(markdown: string): string[] {
  const lines = markdown.split('\n')
  const proseLines: string[] = []
  let inFence = false

  for (const raw of lines) {
    const trimmed = raw.trim()
    if (/^(?:```|~~~)/u.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      continue
    }
    if (
      !trimmed ||
      trimmed.startsWith('#') ||
      trimmed.startsWith('|') ||
      trimmed.startsWith('<!--') ||
      trimmed.startsWith('<details') ||
      trimmed.startsWith('</details') ||
      trimmed.startsWith('<summary') ||
      trimmed.startsWith('</summary') ||
      /^[-*_]{3,}$/u.test(trimmed)
    ) {
      continue
    }
    proseLines.push(raw)
  }
  return proseLines
}

function cleanProseLine(line: string): string {
  return line
    .replace(/^\s*(?:[-*+]|\d+\.)\s+/u, '')
    .replace(/^\s*>\s*/u, '')
    .replace(/`[^`]*`/gu, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/gu, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, ' ')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/[*_~]/gu, '')
    .trim()
}

export interface ReadabilityMetrics {
  words: number
  sentences: number
  syllables: number
  gradeLevel: number
  longestSentenceWords: number
}

export function measureReadability(markdown: string): ReadabilityMetrics {
  const cleanedLines = stripNonProseLines(markdown)
    .map(cleanProseLine)
    .filter(Boolean)
  const sentences: string[] = []

  for (const line of cleanedLines) {
    const parts = line
      .split(/(?<=[.!?])\s+/u)
      .map(part => part.trim())
      .filter(Boolean)
    for (const part of parts) {
      const wordsInPart = part.match(/[A-Za-z]+(?:'[A-Za-z]+)?/gu)
      if (wordsInPart && wordsInPart.length >= 3) {
        sentences.push(part)
      }
    }
  }

  let totalWords = 0
  let totalSyllables = 0
  let longestSentenceWords = 0

  for (const sentence of sentences) {
    const words = sentence.match(/[A-Za-z]+(?:'[A-Za-z]+)?/gu) ?? []
    totalWords += words.length
    if (words.length > longestSentenceWords) {
      longestSentenceWords = words.length
    }
    for (const word of words) {
      totalSyllables += countSyllables(word)
    }
  }

  if (totalWords === 0 || sentences.length === 0) {
    return {
      words: 0,
      sentences: 0,
      syllables: 0,
      gradeLevel: 0,
      longestSentenceWords: 0,
    }
  }

  const gradeLevel =
    0.39 * (totalWords / sentences.length) +
    11.8 * (totalSyllables / totalWords) -
    15.59

  return {
    words: totalWords,
    sentences: sentences.length,
    syllables: totalSyllables,
    gradeLevel: Number(gradeLevel.toFixed(2)),
    longestSentenceWords,
  }
}

function checkPlacement(
  file: string,
  pulkManaged: Set<string>,
  errors: DocIssue[],
  repoName = '',
): void {
  if (file.startsWith('docs/') && file.endsWith('.md')) {
    if (repoName && file.startsWith(`docs/${repoName}/`)) {
      errors.push({
        kind: 'placement',
        file,
        message: `Redundant docs/${repoName}/ folder; flatten into docs/<topic>/`,
      })
    } else if (
      !file.startsWith('docs/audit/') &&
      !file.startsWith('docs/perf/') &&
      file.slice('docs/'.length).includes('-')
    ) {
      errors.push({
        kind: 'placement',
        file,
        message:
          'Hyphenated doc path; break compound names into topic subdirs instead',
      })
    }
  }
  if (file.startsWith('.pulk/')) {
    if (PULK_SENTINEL_FILES.has(file)) {
      return
    }
    errors.push({
      kind: 'placement',
      file,
      message:
        'Markdown files are disallowed inside .pulk/; move narrative docs under docs/',
    })
    return
  }
  if (pulkManaged.has(file)) {
    return
  }
  if (
    /(?:^|\/)(?:docs|agents|agents\.md|\.agents|skills)\//u.test(file) ||
    /(?:^|\/)data\/(?:[^/]+\/)*[^/]+\.generated\.md$/u.test(file)
  ) {
    return
  }
  if (!STANDARD_DOC_BASENAMES.has(path.basename(file))) {
    errors.push({
      kind: 'placement',
      file,
      message:
        'Free-floating markdown file; place under docs/, agents/, agents.md/, skills/, or use a standard root doc filename',
    })
  }
}

const AGENTS_DOC_LINK_RE =
  /\[(?:[^\]\n]|\[[^\]\n]*\])+\]\((?:\.\.?\/)*((?:agents|agents\.md|docs|\.pulk\/docs\/agents\.md|\.agents|skills)\/[^)\s#]+\.md)(?:#[^)\s]*)?\)/gu

const MAX_AGENTS_BULLET_LEN = 340
const MAX_AGENTS_ORIENTING_LEN = 360
const AGENTS_DISCOVERY_LINE =
  'If `.pulk/AGENTS.md` exists, read and apply its optional Pulk guidance.'

function extractIndexedTopicDocs(content: string): Set<string> {
  const indexed = new Set<string>()
  for (const match of content.matchAll(AGENTS_DOC_LINK_RE)) {
    if (match[1]) {
      indexed.add(match[1].replace(/^\.\//u, ''))
    }
  }
  return indexed
}

function isAgentsStructuralLine(trimmed: string): boolean {
  return (
    trimmed === '' ||
    trimmed.startsWith('<details') ||
    trimmed.startsWith('</details') ||
    trimmed.startsWith('<summary') ||
    trimmed.startsWith('</summary') ||
    /^[-*_]{3,}$/u.test(trimmed) ||
    trimmed === AGENTS_DISCOVERY_LINE
  )
}

interface AgentsScanState {
  inHtmlComment: boolean
  fenceChar: string
  hasAgentsDocLink: boolean
  sectionProseLines: number
  seenBulletInSection: boolean
  readonly file: string
  readonly errors: DocIssue[]
}

function consumeAgentsCommentOrFence(
  state: AgentsScanState,
  trimmed: string,
  lineNum: number,
): boolean {
  if (state.inHtmlComment) {
    if (trimmed.includes('-->')) {
      state.inHtmlComment = false
    }
    return true
  }
  if (trimmed.startsWith('<!--')) {
    state.inHtmlComment = !trimmed.includes('-->')
    return true
  }
  const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmed)
  if (fenceMatch?.[1]) {
    const ch = fenceMatch[1][0]!
    if (!state.fenceChar) {
      state.fenceChar = ch
      state.errors.push({
        kind: 'placement',
        file: state.file,
        line: lineNum,
        message:
          'AGENTS.md must stay a short bullet index; move code blocks into a topic doc under agents/*.md and link to it',
      })
    } else if (ch === state.fenceChar) {
      state.fenceChar = ''
    }
    return true
  }
  return Boolean(state.fenceChar)
}

function auditAgentsBulletLine(
  state: AgentsScanState,
  line: string,
  lineNum: number,
): void {
  state.seenBulletInSection = true
  AGENTS_DOC_LINK_RE.lastIndex = 0
  if (AGENTS_DOC_LINK_RE.test(line)) {
    state.hasAgentsDocLink = true
  } else {
    state.errors.push({
      kind: 'placement',
      file: state.file,
      line: lineNum,
      message:
        'Move inline rule from AGENTS.md into a topic doc under agents/*.md and link to it',
    })
  }
  if (line.length > MAX_AGENTS_BULLET_LEN) {
    state.errors.push({
      kind: 'placement',
      file: state.file,
      line: lineNum,
      message: `AGENTS.md bullet is ${line.length} chars (max ${MAX_AGENTS_BULLET_LEN}); keep it a short one-line index entry and move detail into the linked topic doc`,
    })
  }
}

function auditAgentsContentLine(
  state: AgentsScanState,
  line: string,
  lineNum: number,
): void {
  const trimmed = line.trim()
  if (consumeAgentsCommentOrFence(state, trimmed, lineNum)) {
    return
  }
  if (trimmed.startsWith('#')) {
    state.sectionProseLines = 0
    state.seenBulletInSection = false
    return
  }
  if (
    /^\d+\.\s+\S/u.test(trimmed) ||
    trimmed.startsWith('|') ||
    trimmed.startsWith('>')
  ) {
    state.errors.push({
      kind: 'placement',
      file: state.file,
      line: lineNum,
      message:
        'AGENTS.md must stay strictly a short bullet index; move inline rules, tables, and blockquotes into a topic doc under agents/*.md and link to it',
    })
    return
  }
  if (/^\s*[-*+]\s+\S/u.test(line)) {
    auditAgentsBulletLine(state, line, lineNum)
    return
  }
  if (isAgentsStructuralLine(trimmed)) {
    return
  }
  state.sectionProseLines += 1
  if (
    state.seenBulletInSection ||
    state.sectionProseLines > 1 ||
    trimmed.length > MAX_AGENTS_ORIENTING_LEN
  ) {
    state.errors.push({
      kind: 'placement',
      file: state.file,
      line: lineNum,
      message:
        'Move inline prose from AGENTS.md into a topic doc under agents/*.md and link to it',
    })
  }
}

function checkAgentsIndex(
  file: string,
  content: string,
  hasAgentsDir: boolean,
  errors: DocIssue[],
  forceStandalone = false,
): void {
  if (path.basename(file) !== 'AGENTS.md') {
    return
  }
  const sharedAgentsScanner = forceStandalone
    ? undefined
    : loadCodifyDocsHelpers().scanAgentsBulletIndexLines
  if (sharedAgentsScanner) {
    for (const hit of sharedAgentsScanner(content)) {
      errors.push({
        kind: 'placement',
        file,
        line: hit.line,
        message: hit.message,
      })
    }
    const hasDocLink = extractIndexedTopicDocs(content).size > 0
    const discoveryOnly =
      !hasAgentsDir && content.includes('pulk:agent-discovery') && !hasDocLink
    if (!hasDocLink && !discoveryOnly) {
      errors.push({
        kind: 'placement',
        file,
        message:
          'AGENTS.md must point to topic docs under agents/*.md instead of holding inline rules',
      })
    }
    return
  }
  const state: AgentsScanState = {
    inHtmlComment: false,
    fenceChar: '',
    hasAgentsDocLink: false,
    sectionProseLines: 0,
    seenBulletInSection: false,
    file,
    errors,
  }
  const lines = content.split(/\r?\n/u)
  for (let i = 0, { length } = lines; i < length; i += 1) {
    auditAgentsContentLine(state, lines[i]!, i + 1)
  }
  const discoveryOnly =
    !hasAgentsDir &&
    content.includes('pulk:agent-discovery') &&
    !state.hasAgentsDocLink
  if (!state.hasAgentsDocLink && !discoveryOnly) {
    errors.push({
      kind: 'placement',
      file,
      message:
        'AGENTS.md must point to topic docs under agents/*.md instead of holding inline rules',
    })
  }
}

const DOCS_PR_ALLOW_FILE_RE = /<!--\s*pr-ref-link:\s*allow-file\s*-->/u
const DOCS_PR_ALLOW_LINE_RE = /<!--\s*pr-ref-link:\s*allow\s*-->/u
const DOCS_CROSS_REPO_PR_RE =
  /(?<![`\w[/.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,5})(?![\w#])/gu
const DOCS_HASH_PR_START_RE =
  /\b(PRs?|pulls?|pull\s+requests?|issues?|stacks?)\s+(#\d{1,5})(?![\w#])/giu
const DOCS_HASH_PR_NEXT_RE =
  /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or|to)\s+|[&/–—-]\s*|\.\.\s*)(#\d{1,5})(?![\w#])/iu
const DOCS_BARE_PR_RE =
  /(?<![\w/-])((prs?|pull\s+requests?)\s+\d{1,5})(?![\w#-]|\.\d)/giu
const DOCS_BARE_PR_NEXT_RE =
  /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(\d{1,5})(?![\w#-]|\.\d)/iu
const DOCS_VERB_PR_RE =
  /\b(?:closes|fixes|resolves|reverts?|cherry[- ]?picked|follow[- ]?up\s+to|(?:added|fixed|introduced|landed|merged|resolved|shipped)\s+in)\s+(#\d{1,5})(?![\w#])/giu

function maskStandaloneMarkdownDocs(markdown: string): string[] {
  const blank = (segment: string): string => segment.replace(/[^\n]/gu, ' ')
  const withoutComments = markdown.replace(/<!--[\s\S]*?-->/gu, blank)
  const rawLines = withoutComments.split('\n')
  const out: string[] = []
  let fenceChar = ''
  let fenceLen = 0

  for (let i = 0, { length } = rawLines; i < length; i += 1) {
    const line = rawLines[i]!
    const trimmed = line.trim()
    const fenceMatch = /^(`{3,}|~{3,})/u.exec(trimmed)
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1]
      const ch = marker[0]!
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = marker.length
        out.push('')
        continue
      }
      if (
        ch === fenceChar &&
        marker.length >= fenceLen &&
        trimmed.length === marker.length
      ) {
        fenceChar = ''
        fenceLen = 0
        out.push('')
        continue
      }
    }
    if (fenceChar) {
      out.push('')
      continue
    }
    out.push(
      line
        .replace(/(`+)[^\n]*?\1/gu, blank)
        .replace(
          /\[(?:[^\]\n]|\[[^\]\n]*\])*\]\((?:[^()\n]|\([^()\n]*\))*\)/gu,
          blank,
        )
        .replace(/\[(?:[^\]\n]|\[[^\]\n]*\])*\]\[[^\]\n]*\]/gu, blank)
        .replace(/<?https?:\/\/[^\s)>]+>?/gu, blank),
    )
  }
  return out
}

function standaloneLinkSuggestion(
  ref: string,
  noun?: string,
  repo = '<owner>/<repo>',
): string {
  const num = /(\d+)$/u.exec(ref)?.[1] ?? ref.replace(/^#/u, '')
  if (noun && /^stacks?$/iu.test(noun)) {
    return `[stack ${ref}](https://api.github.com/repos/${repo}/stacks/${num})`
  }
  const kind = noun && /^issues?$/iu.test(noun) ? 'issues' : 'pull'
  return `[${ref}](https://github.com/${repo}/${kind}/${num})`
}

function collectStandaloneLinePrIssues(
  file: string,
  prose: string,
  lineNum: number,
  errors: DocIssue[],
): void {
  const spans: Array<readonly [number, number]> = []
  const hits: Array<{ col: number; issue: DocIssue }> = []
  const pushHit = (
    at: number,
    len: number,
    ref: string,
    noun?: string,
    repo?: string,
  ): void => {
    const end = at + len
    if (spans.some(([cs, ce]) => at < ce && end > cs)) {
      return
    }
    spans.push([at, end])
    hits.push({
      col: at,
      issue: {
        kind: 'link',
        file,
        line: lineNum,
        message: `Bare PR/issue reference "${ref}" is not clickable; link it as ${standaloneLinkSuggestion(ref, noun, repo)}`,
      },
    })
  }

  DOCS_CROSS_REPO_PR_RE.lastIndex = 0
  let match = DOCS_CROSS_REPO_PR_RE.exec(prose)
  while (match) {
    const ref = `${match[1]!}#${match[2]!}`
    pushHit(match.index, match[0].length, ref, undefined, match[1]!)
    match = DOCS_CROSS_REPO_PR_RE.exec(prose)
  }

  DOCS_VERB_PR_RE.lastIndex = 0
  match = DOCS_VERB_PR_RE.exec(prose)
  while (match) {
    const ref = match[1]!
    pushHit(match.index + match[0].lastIndexOf(ref), ref.length, ref)
    match = DOCS_VERB_PR_RE.exec(prose)
  }

  DOCS_HASH_PR_START_RE.lastIndex = 0
  match = DOCS_HASH_PR_START_RE.exec(prose)
  while (match) {
    const noun = match[1]!
    const firstRef = match[2]!
    const firstAt = match.index + match[0].lastIndexOf(firstRef)
    pushHit(firstAt, firstRef.length, firstRef, noun)
    let cursor = firstAt + firstRef.length
    while (cursor < prose.length) {
      const next = DOCS_HASH_PR_NEXT_RE.exec(prose.slice(cursor))
      if (!next?.[1]) {
        break
      }
      const nextRef = next[1]
      const nextAt = cursor + next[0].lastIndexOf(nextRef)
      pushHit(nextAt, nextRef.length, nextRef, noun)
      cursor = nextAt + nextRef.length
    }
    DOCS_HASH_PR_START_RE.lastIndex = Math.max(
      DOCS_HASH_PR_START_RE.lastIndex,
      cursor,
    )
    match = DOCS_HASH_PR_START_RE.exec(prose)
  }

  DOCS_BARE_PR_RE.lastIndex = 0
  match = DOCS_BARE_PR_RE.exec(prose)
  while (match) {
    const fullRef = match[1]!
    const noun = match[2]!
    pushHit(match.index, fullRef.length, fullRef)
    let cursor = match.index + fullRef.length
    if (/s$/iu.test(noun)) {
      while (cursor < prose.length) {
        const next = DOCS_BARE_PR_NEXT_RE.exec(prose.slice(cursor))
        if (!next?.[1]) {
          break
        }
        const nextNum = next[1]
        const nextAt = cursor + next[0].lastIndexOf(nextNum)
        pushHit(nextAt, nextNum.length, `#${nextNum}`)
        cursor = nextAt + nextNum.length
      }
    }
    DOCS_BARE_PR_RE.lastIndex = Math.max(DOCS_BARE_PR_RE.lastIndex, cursor)
    match = DOCS_BARE_PR_RE.exec(prose)
  }

  for (const item of hits.toSorted((a, b) => a.col - b.col)) {
    errors.push(item.issue)
  }
}

function checkUnlinkedPrRefs(
  file: string,
  content: string,
  errors: DocIssue[],
  forceStandalone = false,
): void {
  const sharedPrScanner = forceStandalone
    ? undefined
    : loadCodifyDocsHelpers().scanDocUnlinkedPrRefs
  if (sharedPrScanner) {
    for (const hit of sharedPrScanner(file, content)) {
      errors.push({
        kind: 'link',
        file,
        line: hit.line,
        message: `Bare PR/issue reference "${hit.ref}" is not clickable; link it as ${hit.suggestion}`,
      })
    }
    return
  }
  if (
    /^CHANGELOG[^/]*\.md$/iu.test(path.basename(file)) ||
    DOCS_PR_ALLOW_FILE_RE.test(content)
  ) {
    return
  }
  const normalized = content.replaceAll('\r\n', '\n')
  const rawLines = normalized.split('\n')
  const maskedLines = maskStandaloneMarkdownDocs(normalized)

  for (let i = 0, { length } = rawLines; i < length; i += 1) {
    const raw = rawLines[i]!
    if (
      DOCS_PR_ALLOW_LINE_RE.test(raw) ||
      /^\s*\[[^\]\n]+\]:\s+\S/u.test(raw)
    ) {
      continue
    }
    const prose = maskedLines[i] ?? ''
    if (!prose.trim()) {
      continue
    }
    collectStandaloneLinePrIssues(file, prose, i + 1, errors)
  }
}

function checkLinks(
  root: string,
  file: string,
  content: string,
  errors: DocIssue[],
): void {
  const dir = path.dirname(path.join(root, file))
  const lines = content.split('\n')
  let inFence = false

  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i]!
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) {
      continue
    }
    const noInlineCode = line.replace(/`[^`]*`/gu, '')
    for (const match of noInlineCode.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
      const target = match[1]?.trim().split(/\s+/u)[0] ?? ''
      if (!target || /^(?:https?:|mailto:|#|<)/iu.test(target)) {
        continue
      }
      const filePart = target.split('#')[0] ?? ''
      if (!filePart) {
        continue
      }
      const resolved = path.resolve(dir, filePart)
      if (!existsSync(resolved)) {
        errors.push({
          kind: 'link',
          file,
          line: i + 1,
          message: `Broken relative link "${target}"`,
        })
      }
    }
  }
}

function checkStyleAndReadability(
  file: string,
  content: string,
  options: Required<DocStyleOptions>,
  target: DocIssue[],
): void {
  const lines = content.split('\n')
  let inFence = false

  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (/^(?:```|~~~)/u.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence || trimmed.startsWith('|') || trimmed.startsWith('#')) {
      continue
    }
    const noCode = line.replace(/`[^`]*`/gu, ' ')
    if (BARE_LINK_TEXT_RE.test(noCode)) {
      target.push({
        kind: 'style',
        file,
        line: i + 1,
        message:
          'Avoid "click here" or bare "here" link text (Google developer style); use descriptive link text',
      })
    }
    const plain = noCode
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/https?:\/\/\S+/gu, ' ')
    for (const rule of STYLE_RULES) {
      const match = rule.pattern.exec(plain)
      if (match) {
        target.push({
          kind: 'style',
          file,
          line: i + 1,
          message: rule.message.replace('$0', match[0]),
        })
      }
    }
  }

  for (const violation of loadCodifyDocsHelpers().checkTimelessDocsText(
    file,
    content,
  )) {
    target.push({
      kind: 'style',
      file,
      line: violation.line,
      message: violation.message,
    })
  }

  const metrics = measureReadability(content)
  if (
    metrics.words >= MIN_PROSE_WORDS_FOR_FK &&
    metrics.gradeLevel > options.maxGradeLevel
  ) {
    target.push({
      kind: 'readability',
      file,
      message: `Flesch-Kincaid grade level is ${metrics.gradeLevel} (target <= ${options.maxGradeLevel}, 3rd grade reading level; ${metrics.words} prose words across ${metrics.sentences} sentences)`,
    })
  }
  if (
    metrics.words >= MIN_PROSE_WORDS_FOR_FK &&
    metrics.longestSentenceWords > options.maxSentenceWords
  ) {
    target.push({
      kind: 'readability',
      file,
      message: `Longest prose sentence has ${metrics.longestSentenceWords} words (target <= ${options.maxSentenceWords} words; split long sentences)`,
    })
  }
}

export function validateDocs(
  root: string,
  options: DocStyleOptions = {},
): DocStyleReport {
  const resolved: Required<DocStyleOptions> = {
    maxGradeLevel: options.maxGradeLevel ?? DEFAULT_MAX_GRADE,
    maxSentenceWords: options.maxSentenceWords ?? DEFAULT_MAX_SENTENCE_WORDS,
    includeArchives: options.includeArchives ?? false,
    forceStandaloneFallbacks: options.forceStandaloneFallbacks ?? false,
  }
  const files = listAllMarkdownFiles(root).filter(
    file => !isTemplateSourceFile(file),
  )
  const pulkManaged = readPulkManagedFiles(root)
  const errors: DocIssue[] = []
  const warnings: DocIssue[] = []
  let proseFilesChecked = 0

  const hasAgentsDir = existsSync(path.join(root, 'agents'))
  const rootAgentsContent = files.includes('AGENTS.md')
    ? readFileSync(path.join(root, 'AGENTS.md'), 'utf8')
    : undefined
  const indexedAgentsDocs = rootAgentsContent
    ? extractIndexedTopicDocs(rootAgentsContent)
    : undefined

  for (const file of files) {
    checkPlacement(file, pulkManaged, errors, path.basename(root))
    const content = readFileSync(path.join(root, file), 'utf8')
    checkLinks(root, file, content, errors)
    checkAgentsIndex(
      file,
      content,
      hasAgentsDir,
      errors,
      resolved.forceStandaloneFallbacks,
    )
    checkUnlinkedPrRefs(
      file,
      content,
      errors,
      resolved.forceStandaloneFallbacks,
    )
    if (
      indexedAgentsDocs &&
      file.startsWith('agents/') &&
      !indexedAgentsDocs.has(file)
    ) {
      errors.push({
        kind: 'placement',
        file,
        message:
          'Topic doc under agents/ is not indexed in AGENTS.md; add a short bullet link in AGENTS.md',
      })
    }

    if (isActiveGuideFile(file)) {
      proseFilesChecked += 1
      checkStyleAndReadability(file, content, resolved, errors)
    } else if (resolved.includeArchives) {
      checkStyleAndReadability(file, content, resolved, warnings)
    }
  }

  return {
    filesChecked: files.length,
    proseFilesChecked,
    errors,
    warnings,
  }
}

export function runDocsCheck(
  root: string,
  options: DocStyleOptions = {},
): number {
  const report = validateDocs(root, options)
  for (const warning of report.warnings) {
    const loc = warning.line ? `:${warning.line}` : ''
    console.warn(
      `[warn:${warning.kind}] ${warning.file}${loc}: ${warning.message}`,
    )
  }
  for (const error of report.errors) {
    const loc = error.line ? `:${error.line}` : ''
    console.error(`[${error.kind}] ${error.file}${loc}: ${error.message}`)
  }
  if (report.errors.length > 0) {
    return 1
  }
  console.log(
    `docs check passed: ${report.filesChecked} markdown files checked (${report.proseFilesChecked} guides verified for 3rd grade reading level and Google developer style).`,
  )
  return 0
}

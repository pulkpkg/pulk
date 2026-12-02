/**
 * @file Strict `AGENTS.md` / `CLAUDE.md` short bullet-index validator: every
 *   rule must be a concise one-line bullet linking out to a topic doc, with no
 *   inline prose paragraphs, code blocks, numbered lists, tables, or
 *   blockquotes.
 */

export const DEFAULT_MAX_INDEX_BULLET_CHARS = 340
export const DEFAULT_MAX_ORIENTING_PROSE_CHARS = 360

const TOPIC_DOC_LINK_TEST_RE =
  /\[(?:[^\]\n]|\[[^\]\n]*\])+\]\((?:\.\.?\/)*(?:agents|agents\.md|docs|\.pulk\/docs\/agents\.md|\.agents|skills)\/[^)\s#]+\.md(?:#[^)\s]*)?\)/u

const PULK_AGENT_DISCOVERY_SENTENCE =
  'If `.pulk/AGENTS.md` exists, read and apply its optional Pulk guidance.'

export interface AgentsBulletIndexViolation {
  line: number
  rule:
    | 'unlinked-agent-bullet'
    | 'agent-bullet-too-long'
    | 'agents-index-inline-bloat'
  message: string
}

export function isAgentsIndexPath(relPath: string): boolean {
  return /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/u.test(relPath)
}

function isStructuralAgentsLine(trimmed: string): boolean {
  return (
    trimmed === '' ||
    trimmed.startsWith('<details') ||
    trimmed.startsWith('</details') ||
    trimmed.startsWith('<summary') ||
    trimmed.startsWith('</summary') ||
    /^[-*_]{3,}$/u.test(trimmed) ||
    trimmed === PULK_AGENT_DISCOVERY_SENTENCE
  )
}

interface AgentsLineScanState {
  inHtmlComment: boolean
  fenceMarker: string
  fenceLen: number
  sectionProseCount: number
  seenBulletInSection: boolean
  readonly maxBulletChars: number
  readonly checkProseParagraphs: boolean
  readonly violations: AgentsBulletIndexViolation[]
}

function consumeCommentOrFence(
  state: AgentsLineScanState,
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
    const marker = fenceMatch[1]
    const ch = marker[0]!
    if (!state.fenceMarker) {
      state.fenceMarker = ch
      state.fenceLen = marker.length
      state.violations.push({
        line: lineNum,
        rule: 'agents-index-inline-bloat',
        message:
          'Fenced code blocks are disallowed in AGENTS.md; keep AGENTS.md a short bullet index and move code examples into a linked topic doc.',
      })
    } else if (
      ch === state.fenceMarker &&
      marker.length >= state.fenceLen &&
      trimmed.length === marker.length
    ) {
      state.fenceMarker = ''
      state.fenceLen = 0
    }
    return true
  }
  return Boolean(state.fenceMarker)
}

function checkBulletLine(
  state: AgentsLineScanState,
  line: string,
  lineNum: number,
): void {
  state.seenBulletInSection = true
  if (!TOPIC_DOC_LINK_TEST_RE.test(line)) {
    state.violations.push({
      line: lineNum,
      rule: 'unlinked-agent-bullet',
      message:
        'Bullet in AGENTS.md must link out to a topic doc under agents/*.md (or docs/{pulk,repo}/agents.md/*.md); no inline rule bloat.',
    })
  }
  if (line.length > state.maxBulletChars) {
    state.violations.push({
      line: lineNum,
      rule: 'agent-bullet-too-long',
      message: `AGENTS.md bullet is ${line.length} chars (limit ${state.maxBulletChars}); state a short index summary and move detail into the linked topic doc.`,
    })
  }
}

function scanSingleAgentsLine(
  state: AgentsLineScanState,
  line: string,
  lineNum: number,
): void {
  const trimmed = line.trim()
  if (consumeCommentOrFence(state, trimmed, lineNum)) {
    return
  }
  if (trimmed.startsWith('#')) {
    state.sectionProseCount = 0
    state.seenBulletInSection = false
    return
  }
  if (
    /^\d+\.\s+\S/u.test(trimmed) ||
    trimmed.startsWith('|') ||
    trimmed.startsWith('>')
  ) {
    state.violations.push({
      line: lineNum,
      rule: 'agents-index-inline-bloat',
      message:
        'AGENTS.md must stay strictly a short bullet index; move inline lists, tables, and blockquotes into a linked topic doc.',
    })
    return
  }
  if (/^\s*[-*+]\s+\S/u.test(line)) {
    checkBulletLine(state, line, lineNum)
    return
  }
  if (isStructuralAgentsLine(trimmed)) {
    return
  }
  state.sectionProseCount += 1
  if (
    state.checkProseParagraphs &&
    (state.seenBulletInSection ||
      state.sectionProseCount > 1 ||
      trimmed.length > DEFAULT_MAX_ORIENTING_PROSE_CHARS)
  ) {
    state.violations.push({
      line: lineNum,
      rule: 'agents-index-inline-bloat',
      message:
        'Inline prose is disallowed in AGENTS.md; keep AGENTS.md strictly as a short bullet index pointing out to topic docs.',
    })
  }
}

export function scanAgentsBulletIndexLines(
  markdown: string,
  options: {
    maxBulletChars?: number
    checkProseParagraphs?: boolean
  } = {},
): AgentsBulletIndexViolation[] {
  const state: AgentsLineScanState = {
    inHtmlComment: false,
    fenceMarker: '',
    fenceLen: 0,
    sectionProseCount: 0,
    seenBulletInSection: false,
    maxBulletChars: options.maxBulletChars ?? DEFAULT_MAX_INDEX_BULLET_CHARS,
    checkProseParagraphs: options.checkProseParagraphs ?? true,
    violations: [],
  }
  const lines = markdown.split(/\r?\n/u)
  for (let index = 0, { length } = lines; index < length; index += 1) {
    scanSingleAgentsLine(state, lines[index]!, index + 1)
  }
  return state.violations
}

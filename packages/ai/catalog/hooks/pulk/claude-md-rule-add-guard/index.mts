/*
 * @file Claude Code PreToolUse hook — claude-md-rule-add-guard.
 *
 * AGENTS.md and CLAUDE.md are strict short bullet indexes: every rule is a
 * concise one-line `- ` bullet linking out to a topic doc (`agents/<topic>.md`
 * or `docs/<path>.md`), with no inline prose paragraphs, code fences, tables,
 * blockquotes, numbered lists, or unlinked bullets.
 *
 * Evaluates the full post-edit document (Write, Edit, and MultiEdit via
 * `resolveEditedText`) and blocks any edit that introduces new bullet-index
 * violations while allowing edits that remediate pre-existing violations or
 * run under sanctioned writers (`PULK_SYNC=1`, `PULK_CODIFY_RULE=1`).
 */

import { readFileSync } from 'node:fs'
import process from 'node:process'

import { block, defineHook, editGuard, runHook } from '../shared/guard.mts'
import { normalizePath } from '../shared/normalize-path.mts'
import { resolveEditedText } from '../shared/payload.mts'
import { verdictLine } from '../shared/verdict.mts'

// Topic doc link target accepted in AGENTS.md / CLAUDE.md index bullets.
const TOPIC_DOC_LINK_RE =
  /\[(?:[^\]\n]|\[[^\]\n]*\])+\]\((?:\.\.?\/)*(?:agents|agents\.md|docs|\.pulk\/docs\/agents\.md|\.agents|skills)\/[^)\s#]+\.md(?:#[^)\s]*)?\)/

const MAX_BULLET_CHARS = 340
const MAX_ORIENTING_PROSE_CHARS = 360
const PULK_DISCOVERY_LINE =
  'If `.pulk/AGENTS.md` exists, read and apply its optional Pulk guidance.'

// True when the edited path is AGENTS.md or CLAUDE.md (repo-root, nested, or template copy).
export function isClaudeMd(filePath: string): boolean {
  return /(?:^|\/)(?:AGENTS|CLAUDE)\.md$/.test(normalizePath(filePath))
}

function isStructuralIndexLine(trimmed: string): boolean {
  return (
    trimmed === '' ||
    trimmed.startsWith('<details') ||
    trimmed.startsWith('</details') ||
    trimmed.startsWith('<summary') ||
    trimmed.startsWith('</summary') ||
    /^[-*_]{3,}$/.test(trimmed) ||
    trimmed === PULK_DISCOVERY_LINE
  )
}

interface IndexScanState {
  inHtmlComment: boolean
  fenceChar: string
  fenceLen: number
  pendingSubheading: string | undefined
  subheadingLinked: boolean
  proseLines: number
  seenBullet: boolean
  readonly badLines: string[]
}

function flushSubheading(state: IndexScanState): void {
  if (state.pendingSubheading !== undefined && !state.subheadingLinked) {
    state.badLines.push(state.pendingSubheading)
  }
  state.pendingSubheading = undefined
  state.subheadingLinked = false
}

function consumeIndexCommentOrFence(
  state: IndexScanState,
  trimmed: string,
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
  const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed)
  if (fenceMatch?.[1]) {
    const marker = fenceMatch[1]
    const ch = marker[0]!
    if (!state.fenceChar) {
      state.fenceChar = ch
      state.fenceLen = marker.length
      state.badLines.push(trimmed)
    } else if (
      ch === state.fenceChar &&
      marker.length >= state.fenceLen &&
      trimmed.length === marker.length
    ) {
      state.fenceChar = ''
      state.fenceLen = 0
    }
    return true
  }
  return Boolean(state.fenceChar)
}

function scanIndexLine(state: IndexScanState, line: string): void {
  const trimmed = line.trim()
  if (consumeIndexCommentOrFence(state, trimmed)) {
    return
  }
  if (/^#{3,4}\s+\S/.test(line)) {
    flushSubheading(state)
    state.pendingSubheading = trimmed
    state.proseLines = 0
    state.seenBullet = false
    return
  }
  if (trimmed.startsWith('#')) {
    flushSubheading(state)
    state.proseLines = 0
    state.seenBullet = false
    return
  }
  if (TOPIC_DOC_LINK_RE.test(line)) {
    state.subheadingLinked = true
  }
  if (
    /^\d+\.\s+\S/.test(trimmed) ||
    trimmed.startsWith('|') ||
    trimmed.startsWith('>')
  ) {
    state.badLines.push(trimmed)
    return
  }
  if (/^\s*[-*+]\s+\S/.test(line)) {
    state.seenBullet = true
    if (!TOPIC_DOC_LINK_RE.test(line) || line.length > MAX_BULLET_CHARS) {
      state.badLines.push(trimmed)
    }
    return
  }
  if (isStructuralIndexLine(trimmed)) {
    return
  }
  state.proseLines += 1
  if (
    state.seenBullet ||
    state.proseLines > 1 ||
    trimmed.length > MAX_ORIENTING_PROSE_CHARS
  ) {
    state.badLines.push(trimmed)
  }
}

export function findUndeferredRuleLines(content: string): string[] {
  const state: IndexScanState = {
    inHtmlComment: false,
    fenceChar: '',
    fenceLen: 0,
    pendingSubheading: undefined,
    subheadingLinked: false,
    proseLines: 0,
    seenBullet: false,
    badLines: [],
  }
  const lines = content.split(/\r?\n/)
  for (let i = 0, { length } = lines; i < length; i += 1) {
    scanIndexLine(state, lines[i]!)
  }
  flushSubheading(state)
  return state.badLines
}

// True when content contains any inline rule bloat in AGENTS.md / CLAUDE.md.
export function addsUndeferredRule(content: string): boolean {
  return findUndeferredRuleLines(content).length > 0
}

function introducesUndeferredRule(
  before: string | undefined,
  after: string,
): boolean {
  const afterBad = findUndeferredRuleLines(after)
  if (afterBad.length === 0) {
    return false
  }
  if (before === undefined) {
    return true
  }
  const priorCounts = new Map<string, number>()
  for (const item of findUndeferredRuleLines(before)) {
    priorCounts.set(item, (priorCounts.get(item) ?? 0) + 1)
  }
  for (const item of afterBad) {
    const remaining = priorCounts.get(item) ?? 0
    if (remaining === 0) {
      return true
    }
    priorCounts.set(item, remaining - 1)
  }
  return false
}

// The lines the edit ADDS or REWRITES, taken from the full post-edit document.
export function resultingChangedLines(
  before: string | undefined,
  after: string,
): string {
  if (before === undefined) {
    return after
  }
  const beforeLines = new Set(before.split(/\r?\n/))
  return after
    .split(/\r?\n/)
    .filter(line => !beforeLines.has(line))
    .join('\n')
}

export const check = editGuard((filePath, content, payload) => {
  if (!isClaudeMd(filePath)) {
    return undefined
  }
  if (
    process.env['PULK_SYNC'] === '1' ||
    process.env['PULK_CODIFY_RULE'] === '1'
  ) {
    return undefined
  }
  const after = resolveEditedText(payload)
  if (after !== undefined) {
    let before: string | undefined
    try {
      before = readFileSync(filePath, 'utf8')
    } catch {}
    if (!introducesUndeferredRule(before, after)) {
      return undefined
    }
  } else if (!content || !addsUndeferredRule(content)) {
    return undefined
  }
  return block(
    [
      verdictLine(
        'block',
        'claude-md-rule-add-guard',
        'AGENTS.md / CLAUDE.md must stay a short bullet index linking out to topic docs (no inline rule bloat).',
      ),
      `File: ${filePath}`,
      'fix: write one short `- ` bullet linking `agents/<topic>.md` or `docs/{pulk,repo}/agents.md/<topic>.md`, and move the rule detail there.',
      '',
    ].join('\n'),
  )
})

export const hook = defineHook({
  bypass: ['claude-md-rule-add'],
  bypassOptional: true,
  check,
  event: 'PreToolUse',
  matcher: ['Edit', 'Write', 'MultiEdit'],
  scope: 'convention',
  type: 'guard',
})

void runHook(hook, import.meta.url)

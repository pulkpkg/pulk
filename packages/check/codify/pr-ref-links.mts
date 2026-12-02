/**
 * @file Shared clickable PR/issue link scanners across Markdown docs,
 *   PreToolUse write hooks, and Stop reply hooks.
 */

import {
  PR_LINK_SENTINEL,
  maskDocMarkdownProse,
  maskReplyMarkdownProse,
} from './markdown-prose-mask.mts'

export { extractLastAssistantTextFromTranscript } from './transcript-turn.mts'

const PR_LINK_ALLOW_FILE_RE = /<!--\s*pr-ref-link:\s*allow-file\s*-->/u
const PR_LINK_ALLOW_LINE_RE = /<!--\s*pr-ref-link:\s*allow\s*-->/u
const CHANGELOG_DOC_PATH_RE = /(?:^|\/)CHANGELOG[^/]*\.md$/iu

const EXPLICIT_PR_ONLY_HASH_START_RE =
  /(?:\b(PRs?|pulls?|pull\s+requests?)\s+|\u0001\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+|[&/]\s*))(#\d{1,5})(?![\w#])/giu
const LABELED_TRACKER_HASH_START_RE =
  /(?:\b(PRs?|pulls?|pull\s+requests?|issues?|stacks?)\s+|\u0001\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+|[&/]\s*))(#\d{1,5})(?![\w#])/giu
const HASH_LIST_NEXT_RE =
  /^\s*(?:(?:,\s*|\s+)[\u0001 ]*(?:,\s*)?(?:(?:and|or)\s+)?|(?:and|or|to)\s+|[&/–—-]\s*|\.\.\s*)(#\d{1,5})(?![\w#])/iu
const BARE_PR_NUM_RE =
  /(?<![\w/-])((prs?|pull\s+requests?)\s+(\d{1,5}))(?![\w#-]|\.\d)/giu
const BARE_PR_LIST_NEXT_RE =
  /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(\d{1,5})(?![\w#-]|\.\d)/iu
const DOC_VERB_FRAMED_PR_RE =
  /\b(?:closes|fixes|resolves|reverts?|cherry[- ]?picked|follow[- ]?up\s+to|(?:added|fixed|introduced|landed|merged|resolved|shipped)\s+in)\s+(#\d{1,5})(?![\w#])/giu

const CROSS_REPO_PR_RE =
  /(?<![`\w[/.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,5})(?![\w#])/gu
const REPLY_LONE_HASH_PR_RE = /(?<![`\w[/#])#(\d{2,5})(?![\w#])/gu

export interface UnlinkedPrRefHit {
  line: number
  col: number
  ref: string
  suggestion: string
}

const GITHUB_URL_OWNER_REPO_RE =
  /github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#]|$)/iu
const GITHUB_SLUG_RE =
  /^(<owner>|[A-Za-z0-9_.-]+)\/(<repo>|[A-Za-z0-9_.-]+?)(?:\.git)?$/u

function parseGitHubOwnerRepo(
  repoUrlOrSlug: string,
): { owner: string; repo: string } | undefined {
  const trimmed = repoUrlOrSlug.trim()
  if (!trimmed) {
    return undefined
  }
  const match =
    GITHUB_URL_OWNER_REPO_RE.exec(trimmed) ?? GITHUB_SLUG_RE.exec(trimmed)
  return match?.[1] && match[2]
    ? { owner: match[1], repo: match[2] }
    : undefined
}

export function githubRefLink(
  repoUrlOrSlug: string,
  n: number | string,
  kind: 'pull' | 'issues' | 'stack' = 'pull',
  label?: string,
): string {
  const num = String(n).trim().replace(/^#/u, '')
  const parsed = parseGitHubOwnerRepo(repoUrlOrSlug)
  if (!parsed || !num) {
    return label ?? `#${num}`
  }
  if (kind === 'stack') {
    return `[${label ?? `stack #${num}`}](https://api.github.com/repos/${parsed.owner}/${parsed.repo}/stacks/${num})`
  }
  return `[${label ?? `#${num}`}](https://github.com/${parsed.owner}/${parsed.repo}/${kind}/${num})`
}

function classifyLabeledKind(
  noun: string | undefined,
): 'pull' | 'issues' | 'stack' {
  if (!noun) {
    return 'pull'
  }
  if (/^stacks?$/iu.test(noun)) {
    return 'stack'
  }
  if (/^issues?$/iu.test(noun)) {
    return 'issues'
  }
  return 'pull'
}

function buildRefLinkSuggestion(
  ref: string,
  kind: 'pull' | 'issues' | 'stack' = 'pull',
  repo?: string,
): string {
  const num = /(\d+)$/u.exec(ref)?.[1] ?? ref.replace(/^#/u, '')
  if (kind === 'stack') {
    return githubRefLink(repo ?? '<owner>/<repo>', num, 'stack', `stack ${ref}`)
  }
  return githubRefLink(repo ?? '<owner>/<repo>', num, kind, ref)
}

function scanHashListRefs(
  prose: string,
  startRe: RegExp,
  onHit: (at: number, ref: string, noun: string | undefined) => void,
): void {
  startRe.lastIndex = 0
  let match = startRe.exec(prose)
  while (match) {
    const noun = match[1]
    const firstRef = match[2]!
    const firstAt = match.index + match[0].lastIndexOf(firstRef)
    onHit(firstAt, firstRef, noun)
    let cursor = firstAt + firstRef.length
    while (cursor < prose.length) {
      const next = HASH_LIST_NEXT_RE.exec(prose.slice(cursor))
      if (!next?.[1]) {
        break
      }
      const nextRef = next[1]
      const nextAt = cursor + next[0].lastIndexOf(nextRef)
      onHit(nextAt, nextRef, noun)
      cursor = nextAt + nextRef.length
    }
    startRe.lastIndex = Math.max(startRe.lastIndex, cursor)
    match = startRe.exec(prose)
  }
}

function scanBarePrNumRefs(
  prose: string,
  onHit: (start: number, end: number, ref: string, num: string) => void,
): void {
  BARE_PR_NUM_RE.lastIndex = 0
  let match = BARE_PR_NUM_RE.exec(prose)
  while (match) {
    const fullRef = match[1]!
    const noun = match[2]!
    const num = match[3]!
    let cursor = match.index + fullRef.length
    onHit(match.index, cursor, fullRef, num)
    if (/s$/iu.test(noun)) {
      while (cursor < prose.length) {
        const next = BARE_PR_LIST_NEXT_RE.exec(prose.slice(cursor))
        if (!next?.[1]) {
          break
        }
        const nextNum = next[1]
        const nextAt = cursor + next[0].lastIndexOf(nextNum)
        cursor = nextAt + nextNum.length
        onHit(nextAt, cursor, `#${nextNum}`, nextNum)
      }
    }
    BARE_PR_NUM_RE.lastIndex = Math.max(BARE_PR_NUM_RE.lastIndex, cursor)
    match = BARE_PR_NUM_RE.exec(prose)
  }
}

/**
 * Shared explicit PR-noun line scanner (`PR #N`, `PR N`, `pr N`,
 * `pull request #N`, `pull request N`, and list continuations), reused by
 * `.pulk/scripts/check/pr-refs-in-docs-are-linked.mts`.
 */
export function collectExplicitDocPrRefHits(
  prose: string,
  lineNumber: number,
  covered: Set<number>,
): Array<{ line: number; col: number; ref: string }> {
  const hits: Array<{ line: number; col: number; ref: string }> = []
  const pushHit = (at: number, ref: string): void => {
    if (!covered.has(at)) {
      covered.add(at)
      hits.push({ line: lineNumber, col: at + 1, ref })
    }
  }
  scanHashListRefs(prose, EXPLICIT_PR_ONLY_HASH_START_RE, (at, ref) =>
    pushHit(at, ref),
  )
  scanBarePrNumRefs(prose, (start, _end, ref) => pushHit(start, ref))
  return hits
}

function collectDocLineHits(
  prose: string,
  lineNum: number,
  out: UnlinkedPrRefHit[],
): void {
  const coveredSpans: Array<readonly [number, number]> = []
  const lineHits: UnlinkedPrRefHit[] = []

  const addHit = (
    at: number,
    len: number,
    ref: string,
    kind: 'pull' | 'issues' | 'stack' = 'pull',
    repo?: string,
  ): void => {
    const end = at + len
    if (coveredSpans.some(([cs, ce]) => at < ce && end > cs)) {
      return
    }
    coveredSpans.push([at, end])
    lineHits.push({
      line: lineNum,
      col: at + 1,
      ref,
      suggestion: buildRefLinkSuggestion(ref, kind, repo),
    })
  }

  CROSS_REPO_PR_RE.lastIndex = 0
  let match = CROSS_REPO_PR_RE.exec(prose)
  while (match) {
    const repo = match[1]!
    const ref = `${repo}#${match[2]!}`
    addHit(match.index, match[0].length, ref, 'pull', repo)
    match = CROSS_REPO_PR_RE.exec(prose)
  }

  DOC_VERB_FRAMED_PR_RE.lastIndex = 0
  match = DOC_VERB_FRAMED_PR_RE.exec(prose)
  while (match) {
    const ref = match[1]!
    addHit(match.index + match[0].lastIndexOf(ref), ref.length, ref)
    match = DOC_VERB_FRAMED_PR_RE.exec(prose)
  }

  scanHashListRefs(prose, LABELED_TRACKER_HASH_START_RE, (at, ref, noun) =>
    addHit(at, ref.length, ref, classifyLabeledKind(noun)),
  )
  scanBarePrNumRefs(prose, (start, end, ref) => addHit(start, end - start, ref))

  out.push(...lineHits.toSorted((a, b) => a.col - b.col))
}

export function scanDocUnlinkedPrRefs(
  relPath: string,
  markdown: string,
): UnlinkedPrRefHit[] {
  if (
    CHANGELOG_DOC_PATH_RE.test(relPath) ||
    PR_LINK_ALLOW_FILE_RE.test(markdown)
  ) {
    return []
  }
  const normalized = markdown.replaceAll('\r\n', '\n')
  const rawLines = normalized.split('\n')
  const maskedLines = maskDocMarkdownProse(normalized).split('\n')
  const hits: UnlinkedPrRefHit[] = []

  for (let i = 0, { length } = rawLines; i < length; i += 1) {
    const raw = rawLines[i]!
    if (PR_LINK_ALLOW_LINE_RE.test(raw)) {
      continue
    }
    const prose = maskedLines[i] ?? ''
    if (!prose.trim() && !prose.includes(PR_LINK_SENTINEL)) {
      continue
    }
    collectDocLineHits(prose, i + 1, hits)
  }

  return hits
}

interface ReplyScanAccumulator {
  readonly seen: Set<string>
  readonly spans: Array<readonly [number, number]>
  readonly collected: Array<UnlinkedPrRefHit & { offset: number }>
}

function overlapsSpan(
  spans: ReadonlyArray<readonly [number, number]>,
  start: number,
  end: number,
): boolean {
  return spans.some(([cs, ce]) => start < ce && end > cs)
}

function recordReplyHashHit(
  acc: ReplyScanAccumulator,
  at: number,
  ref: string,
  kind: 'pull' | 'issues' | 'stack',
): void {
  if (overlapsSpan(acc.spans, at, at + ref.length)) {
    return
  }
  acc.spans.push([at, at + ref.length])
  if (!acc.seen.has(ref)) {
    acc.seen.add(ref)
    acc.collected.push({
      offset: at,
      line: 1,
      col: at + 1,
      ref,
      suggestion: buildRefLinkSuggestion(ref, kind),
    })
  }
}

function collectCrossRepoReplyRefs(
  masked: string,
  acc: ReplyScanAccumulator,
): void {
  CROSS_REPO_PR_RE.lastIndex = 0
  let match = CROSS_REPO_PR_RE.exec(masked)
  while (match) {
    const repo = match[1]!
    const num = match[2]!
    const ref = `${repo}#${num}`
    acc.spans.push([match.index, match.index + match[0].length])
    if (!acc.seen.has(ref) && !acc.seen.has(`#${num}`)) {
      acc.seen.add(ref)
      acc.collected.push({
        offset: match.index,
        line: 1,
        col: match.index + 1,
        ref,
        suggestion: buildRefLinkSuggestion(ref, 'pull', repo),
      })
    }
    match = CROSS_REPO_PR_RE.exec(masked)
  }
}

function collectLabeledReplyRefs(
  masked: string,
  acc: ReplyScanAccumulator,
): void {
  LABELED_TRACKER_HASH_START_RE.lastIndex = 0
  let match = LABELED_TRACKER_HASH_START_RE.exec(masked)
  while (match) {
    const kind = classifyLabeledKind(match[1])
    const firstRef = match[2]!
    const firstAt = match.index + match[0].lastIndexOf(firstRef)
    recordReplyHashHit(acc, firstAt, firstRef, kind)
    let cursor = firstAt + firstRef.length
    while (cursor < masked.length) {
      const next = HASH_LIST_NEXT_RE.exec(masked.slice(cursor))
      if (!next?.[1]) {
        break
      }
      const nextRef = next[1]
      const nextAt = cursor + next[0].lastIndexOf(nextRef)
      recordReplyHashHit(acc, nextAt, nextRef, kind)
      cursor = nextAt + nextRef.length
    }
    LABELED_TRACKER_HASH_START_RE.lastIndex = Math.max(
      LABELED_TRACKER_HASH_START_RE.lastIndex,
      cursor,
    )
    match = LABELED_TRACKER_HASH_START_RE.exec(masked)
  }
}

function recordBareNumHit(
  acc: ReplyScanAccumulator,
  start: number,
  end: number,
  ref: string,
  num: string,
): void {
  if (overlapsSpan(acc.spans, start, end)) {
    return
  }
  acc.spans.push([start, end])
  const dedupKey = `pr:${num}`
  if (
    !acc.seen.has(ref) &&
    !acc.seen.has(`#${num}`) &&
    !acc.seen.has(dedupKey)
  ) {
    acc.seen.add(ref)
    acc.seen.add(dedupKey)
    acc.collected.push({
      offset: start,
      line: 1,
      col: start + 1,
      ref,
      suggestion: buildRefLinkSuggestion(ref, 'pull'),
    })
  }
}

function collectBareNumReplyRefs(
  masked: string,
  acc: ReplyScanAccumulator,
): void {
  BARE_PR_NUM_RE.lastIndex = 0
  let match = BARE_PR_NUM_RE.exec(masked)
  while (match) {
    const ref = match[1]!
    const noun = match[2]!
    const num = match[3]!
    const start = match.index
    let cursor = start + ref.length
    recordBareNumHit(acc, start, cursor, ref, num)
    if (/s$/iu.test(noun)) {
      while (cursor < masked.length) {
        const next = BARE_PR_LIST_NEXT_RE.exec(masked.slice(cursor))
        if (!next?.[1]) {
          break
        }
        const nextNum = next[1]
        const nextAt = cursor + next[0].lastIndexOf(nextNum)
        recordBareNumHit(
          acc,
          nextAt,
          nextAt + nextNum.length,
          `#${nextNum}`,
          nextNum,
        )
        cursor = nextAt + nextNum.length
      }
    }
    BARE_PR_NUM_RE.lastIndex = Math.max(BARE_PR_NUM_RE.lastIndex, cursor)
    match = BARE_PR_NUM_RE.exec(masked)
  }
}

function collectLoneHashReplyRefs(
  masked: string,
  acc: ReplyScanAccumulator,
): void {
  REPLY_LONE_HASH_PR_RE.lastIndex = 0
  let match = REPLY_LONE_HASH_PR_RE.exec(masked)
  while (match) {
    const num = match[1]!
    const ref = `#${num}`
    const start = match.index
    if (
      !overlapsSpan(acc.spans, start, start + ref.length) &&
      !acc.seen.has(ref)
    ) {
      acc.seen.add(ref)
      const isStack = /\bstack\s*$/iu.test(
        masked.slice(Math.max(0, start - 8), start),
      )
      acc.collected.push({
        offset: start,
        line: 1,
        col: start + 1,
        ref,
        suggestion: buildRefLinkSuggestion(ref, isStack ? 'stack' : 'pull'),
      })
    }
    match = REPLY_LONE_HASH_PR_RE.exec(masked)
  }
}

export function scanReplyUnlinkedPrRefs(replyText: string): UnlinkedPrRefHit[] {
  if (!replyText.trim()) {
    return []
  }
  const masked = maskReplyMarkdownProse(replyText)
  const acc: ReplyScanAccumulator = {
    seen: new Set(),
    spans: [],
    collected: [],
  }
  collectCrossRepoReplyRefs(masked, acc)
  collectLabeledReplyRefs(masked, acc)
  collectBareNumReplyRefs(masked, acc)
  collectLoneHashReplyRefs(masked, acc)

  return acc.collected
    .toSorted((a, b) => a.offset - b.offset)
    .map(({ line, col, ref, suggestion }) => ({ line, col, ref, suggestion }))
}

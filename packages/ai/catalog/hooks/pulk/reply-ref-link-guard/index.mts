#!/usr/bin/env node
// Claude Code Stop hook — reply-ref-link-guard.
//
// Blocks turn-end when the chat reply references a GitHub PR or issue by bare
// number (`#42`, `PR #3`, `PR 42`, `pull request #3`, `pull request 42`,
// `issue #3`, `stack #2`, `owner/repo#3`) instead of a clickable link, or a
// Linear issue as a bare `TEAM-N` id. Outside GitHub's own auto-linking
// surfaces a bare ref renders as dead text the owner cannot click
// (`AGENTS.md` / `public-surface-hygiene.md`: always link PRs and issues with
// a clickable Markdown link or URL), and a bare Linear id is dead text
// anywhere. The rewrite is mechanical: a `[#N](…)` / `[PR #N](…)` link to the
// pull, or a `[TEAM-N](…)` link to the Linear issue — or backtick a literal
// that is not a reference (a shard label, an ordinal, an acronym). The Linear
// scan carries a denylist so standards that share the `CAPS-NUMBER` shape are
// not mistaken for Linear ids.
//
// Digit floors: a LONE single digit after `#` is usually an ordinal ("the #1
// priority"), so lone `#N` keeps a two-digit floor (`#10`–`#99999`), whereas
// explicitly labeled refs (`PR #3`, `PR 3`, `pull request #3`, `issue #3`,
// `stack #1`, `owner/repo#3`) fire from one digit up (`1`–`99999`). A ref
// already inside a markdown link (`[#123](…)` / `[PR #3](…)`) or bare URL
// never fires, and code is exempt twice over — fenced blocks and inline spans
// are both stripped before the scan.
//
// No bypass: linking or backticking the ref always satisfies the guard, so
// it can never deadlock against another Stop guard (the same argument that
// keeps anti-prose-guard's reply path bypass-free).

import { SNIPPET_RADIUS } from '../shared/code-format-parser.mts'
import { block, defineHook, runHook } from '../shared/guard.mts'
import type { GuardCheck, GuardResult } from '../shared/guard.mts'
import type { ToolCallPayload } from '../shared/payload.mts'
import { readLastAssistantTurnText } from '../shared/transcript.mts'
import { verdictContinuation, verdictLine } from '../shared/verdict.mts'

// Cross-repo bare GitHub shorthand `owner/repo#N` (1–5 digits) outside links,
// inline code, and URLs. Captures `owner/repo` so the rewrite hint can fill in
// the exact GitHub pull URL.
const CROSS_REPO_REF_RE =
  /(?<![`\w[/.-])([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d{1,5})(?![\w#])/g

// Explicitly labeled `#N` refs (`PR #3`, `PRs #3 and #4`, `PRs #3 or #4`,
// `[PR #3](url) and #5`, `pull #3`, `pull request #3`, `issue #3`, `stack #1`):
// 1–5 digits because the leading noun or preceding PR link disambiguates
// single-digit tracker numbers from ordinals like "#1 goal".
const LABELED_HASH_START_RE =
  /(?:\b(PRs?|pulls?|pull\s+requests?|issues?|stacks?)\s+|\u0001\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+|[&/]\s*))(#\d{1,5})(?![\w#])/gi

// List or range continuation item following a labeled `#N` ref.
const LABELED_HASH_NEXT_RE =
  /^\s*(?:(?:,\s*|\s+)[\u0001 ]*(?:,\s*)?(?:(?:and|or)\s+)?|(?:and|or|to)\s+|[&/–—-]\s*|\.\.\s*)(#\d{1,5})(?![\w#])/i

// `#`-less explicit PR references (`PR 3`, `pr 42`, `pull request 3`,
// `pull request 42`, `PRs 3 and 4`), excluding CLI flags (`--max-prs 5`) and
// decimals (`PR 3.14`).
const HASHLESS_PR_RE =
  /(?<![\w/-])(prs?|pull\s+requests?)\s+(\d{1,5})(?![\w#-]|\.\d)/gi

// Additional `#`-less numbers after a plural `PRs` / `pull requests` lead.
const HASHLESS_PR_NEXT_RE =
  /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(\d{1,5})(?![\w#-]|\.\d)/i

// A lone bare `#N` of two to five digits that is NOT already link text
// (`[#123]`), NOT inside inline code (spans are stripped before scanning;
// the backtick exclusion is a second belt for unbalanced ticks), and NOT
// part of a word or longer token (`abc#12`, `v1.2#34`). A following word
// char (`#12abc`, a hex color like `#12ab34`) disqualifies the match, and
// the five-digit cap keeps an all-numeric hex color (`#112233`) out: a
// six-digit token after `#` is far more likely a color than a ref, and no
// backtracked shorter match survives the trailing-digit lookahead.
const BARE_REF_RE = /(?<![`\w[/#])#(\d{2,5})(?![\w#])/g

// A bare Linear issue identifier `TEAM-N` (2–8 uppercase letters, a hyphen,
// 1–6 digits) that is NOT already link text (`[ACME-40]`), NOT inside inline
// code (spans are stripped before scanning; the backtick exclusion is a second
// belt), and NOT part of a longer token. The lookbehind excludes backtick,
// word char, `[` (so `[ACME-40](…)` link text never fires), and `-` (so a
// hyphenated token like `x-ACME-40` does not fire). The lookahead excludes
// word char and `-`, so `ACME-40x` and a multi-hyphen `CVE-2026-42215` (the
// `-` after `2026` disqualifies the match) never fire. The denylist below then
// drops standards/acronyms that share the `CAPS-NUMBER` shape but are not
// Linear teams (UTF-8, SHA-256, ISO-8601). A prefix that is both a real Linear
// team key and standards-shaped is intentionally NOT denied.
const LINEAR_REF_RE = /(?<![`\w[-])[A-Z]{2,8}-\d{1,6}(?![\w-])/g

// All-caps prefixes that look like `TEAM-N` but are standards/protocols/etc,
// not Linear teams. A false positive on an unlisted acronym is recoverable:
// backticking the literal always satisfies the guard. Kept as a Set so the
// per-match membership check is O(1).
const LINEAR_DENYLIST = new Set<string>([
  'CCPA',
  'CERT',
  'CPU',
  'CRLF',
  'CSRF',
  'CSS',
  'CVE',
  'CVSS',
  'CWE',
  'DEB',
  'DLL',
  'DNS',
  'ECMA',
  'ES',
  'EXE',
  'FTP',
  'GDPR',
  'GPG',
  'GPU',
  'HIPAA',
  'HMAC',
  'HOTP',
  'HTML',
  'HTTP',
  'HTTPS',
  'IPV',
  'ISO',
  'JSON',
  'MAC',
  'MD',
  'MITRE',
  'MSI',
  'NIST',
  'NVD',
  'OWASP',
  'PGP',
  'RAM',
  'RPM',
  'RSA',
  'SHA',
  'SMTP',
  'SQL',
  'SSH',
  'SSL',
  'TCP',
  'TLS',
  'TOML',
  'TOTP',
  'UDP',
  'ULID',
  'URI',
  'URL',
  'UTF',
  'UUID',
  'WAF',
  'XML',
  'XSS',
  'YAML',
])

// A `#N` immediately preceded by `stack ` names a GitHub STACK, not a PR, so
// the suggested link has to differ: stacks have no HTML page (probed
// /stacks/N, /stack/N, /pulls/stacks/N — all 404 against a live stack), and
// the stack object's API response carries `url` but no `html_url`. The REST
// URL is the only canonical resolvable surface today; if GitHub ships a
// stacks UI page later, swap STACK_URL_TEMPLATE for it.
const STACK_PREFIX_RE = /\bstack\s*$/i

const PULL_URL_TEMPLATE = 'https://github.com/<owner>/<repo>/pull'
const STACK_URL_TEMPLATE = 'https://api.github.com/repos/<owner>/<repo>/stacks'
// Placeholder `<workspace>` (mirrors the GitHub `<owner>/<repo>` placeholder)
// so no internal workspace slug lives in synced hook source. The bundle is
// self-contained on node builtins only — no Pulk utility import.
// Exported so tests can assert the suggestion URL without writing a literal
// `linear.app` URL into a test file. The leak guard would block that literal.
export const LINEAR_URL_TEMPLATE = 'https://linear.app/<workspace>/issue'

export type BareRefKind = 'pull' | 'stack' | 'linear'

export interface BareRefHit {
  kind: BareRefKind
  ref: string
  repo?: string | undefined
  snippet: string
}

const MASK_SENTINEL = '\u0000'
const LINKED_PR_SENTINEL = '\u0001'
const BLANK_GAP_RE = /^\r?\n[ \t]*\r?(?:\n|$)/
const PR_LINK_TARGET_RE = /\/(?:pull|issues|stacks)\/\d+\b/i
const PR_LINK_LABEL_RE =
  /(?:\b(?:prs?|pulls?|pull\s+requests?|issues?|stacks?)\b|#\d{1,5}\b)/i

/**
 * Remove CommonMark fenced code blocks (` ``` ` / ` ~~~ `, matching fence char
 * and opening fence length so a 4-backtick outer fence wrapping a 3-backtick
 * sample stays closed until its 4-backtick terminator).
 */
export function stripFencedBlocks(text: string): string {
  const lines = text.split(/\r?\n/)
  const kept: string[] = []
  let fenceChar = ''
  let fenceLen = 0
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i]!
    const trimmed = line.trim()
    const match = /^(`{3,}|~{3,})/.exec(trimmed)
    if (match?.[1]) {
      const marker = match[1]
      const ch = marker[0]!
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = marker.length
        kept.push('')
        continue
      }
      if (
        ch === fenceChar &&
        marker.length >= fenceLen &&
        trimmed.length === marker.length
      ) {
        fenceChar = ''
        fenceLen = 0
        kept.push('')
        continue
      }
    }
    kept.push(fenceChar ? '' : line)
  }
  return kept.join('\n')
}

/**
 * Remove single- and multi-backtick CommonMark inline code spans so quoted
 * `#123`, `PR #3`, or `` ``PR #3 with `tick`` `` never fires, leaving a
 * sentinel so adjacent tokens never merge.
 */
export function stripInlineCode(text: string): string {
  let out = ''
  let i = 0
  const { length } = text
  while (i < length) {
    if (text[i] !== '`') {
      out += text[i]!
      i += 1
      continue
    }
    let tickLen = 1
    while (i + tickLen < length && text[i + tickLen] === '`') {
      tickLen += 1
    }
    let j = i + tickLen
    let closeEnd = -1
    while (j < length && text[j] !== '\n') {
      if (text[j] === '`') {
        let run = 1
        while (j + run < length && text[j + run] === '`') {
          run += 1
        }
        if (run === tickLen) {
          closeEnd = j + run
          break
        }
        j += run
        continue
      }
      j += 1
    }
    if (closeEnd !== -1) {
      out += MASK_SENTINEL
      i = closeEnd
    } else {
      out += text.slice(i, i + tickLen)
      i += tickLen
    }
  }
  return out
}

function scanBalancedDelimEnd(
  text: string,
  openIndex: number,
  openCh: string,
  closeCh: string,
): number {
  const { length } = text
  let pos = openIndex + 1
  let depth = 1
  while (pos < length && depth > 0) {
    const ch = text[pos]!
    if (ch === '\\') {
      pos += 2
      continue
    }
    if (ch === '\n' && BLANK_GAP_RE.test(text.slice(pos))) {
      return -1
    }
    if (ch === openCh) {
      depth += 1
    } else if (ch === closeCh) {
      depth -= 1
    }
    pos += 1
  }
  return depth === 0 ? pos : -1
}

function scanRefLabelEnd(text: string, openIndex: number): number {
  const { length } = text
  let pos = openIndex + 1
  while (pos < length && text[pos] !== ']' && text[pos] !== '\n') {
    if (text[pos] === '\\') {
      pos += 2
      continue
    }
    if (text[pos] === '[') {
      return -1
    }
    pos += 1
  }
  return text[pos] === ']' ? pos + 1 : -1
}

function scanBalancedLinkAt(
  text: string,
  openBracket: number,
): { end: number; isPr: boolean } | undefined {
  const labelEnd = scanBalancedDelimEnd(text, openBracket, '[', ']')
  if (labelEnd === -1 || labelEnd >= text.length) {
    return undefined
  }
  const label = text.slice(openBracket + 1, labelEnd - 1)
  if (text[labelEnd] === '(') {
    const destEnd = scanBalancedDelimEnd(text, labelEnd, '(', ')')
    if (destEnd === -1) {
      return undefined
    }
    const target = text.slice(labelEnd + 1, destEnd - 1)
    return {
      end: destEnd,
      isPr: PR_LINK_TARGET_RE.test(target) || PR_LINK_LABEL_RE.test(label),
    }
  }
  if (text[labelEnd] === '[') {
    const refEnd = scanRefLabelEnd(text, labelEnd)
    return refEnd === -1
      ? undefined
      : { end: refEnd, isPr: PR_LINK_LABEL_RE.test(label) }
  }
  return undefined
}

/**
 * Remove inline markdown links `[text](url)` (including nested brackets, badge
 * images, and wrapped single-newline links), reference links `[text][ref]`,
 * and link-definition lines `[ref]: https://…` so an already-linked ref never
 * fires while a trailing bare list item (`[PR #3](url) and #5`) still does.
 */
export function stripMarkdownLinks(text: string): string {
  const withoutDefs = text.replace(
    /^\s*\[[^\]\n]+\]:\s+\S+.*$/gm,
    MASK_SENTINEL,
  )
  let out = ''
  let i = 0
  const { length } = withoutDefs
  while (i < length) {
    const isImage =
      withoutDefs[i] === '!' && i + 1 < length && withoutDefs[i + 1] === '['
    const bracket = isImage ? i + 1 : i
    if (withoutDefs[bracket] === '[') {
      const link = scanBalancedLinkAt(withoutDefs, bracket)
      if (link) {
        out += !isImage && link.isPr ? LINKED_PR_SENTINEL : MASK_SENTINEL
        i = link.end
        continue
      }
    }
    out += withoutDefs[i]!
    i += 1
  }
  return out
}

/**
 * Remove bare `http(s)://…` URLs so a PR URL written directly in chat is
 * accepted as a link and numeric `#12` anchors inside URLs never false-fire.
 */
export function stripBareUrls(text: string): string {
  return text.replace(/<?https?:\/\/[^\s)>]+>?/g, MASK_SENTINEL)
}

/**
 * Flattened ±radius snippet around `index..index+ref.length`, newlines to
 * spaces, so a multi-line verdict line stays one line.
 */
function snippetAround(text: string, index: number, ref: string): string {
  const start = Math.max(0, index - SNIPPET_RADIUS)
  const end = Math.min(text.length, index + ref.length + SNIPPET_RADIUS)
  return text
    .slice(start, end)
    .replaceAll(MASK_SENTINEL, '')
    .replaceAll(LINKED_PR_SENTINEL, '')
    .replaceAll('\n', ' ')
}

interface IndexedBareRefHit extends BareRefHit {
  readonly index: number
}

interface BareRefAccumulator {
  readonly hits: IndexedBareRefHit[]
  readonly seen: Set<string>
  readonly covered: Array<readonly [number, number]>
}

function overlapsCovered(
  covered: ReadonlyArray<readonly [number, number]>,
  start: number,
  end: number,
): boolean {
  for (let i = 0, { length } = covered; i < length; i += 1) {
    const [cs, ce] = covered[i]!
    if (start < ce && end > cs) {
      return true
    }
  }
  return false
}

function collectCrossRepoHits(text: string, acc: BareRefAccumulator): void {
  CROSS_REPO_REF_RE.lastIndex = 0
  let match: RegExpExecArray | null = CROSS_REPO_REF_RE.exec(text)
  while (match) {
    const repo = match[1]!
    const num = match[2]!
    const ref = `${repo}#${num}`
    acc.covered.push([match.index, match.index + match[0].length])
    if (!acc.seen.has(ref) && !acc.seen.has(`#${num}`)) {
      acc.seen.add(ref)
      acc.hits.push({
        index: match.index,
        kind: 'pull',
        ref,
        repo,
        snippet: snippetAround(text, match.index, ref),
      })
    }
    match = CROSS_REPO_REF_RE.exec(text)
  }
}

function recordLabeledHashHit(
  text: string,
  acc: BareRefAccumulator,
  at: number,
  ref: string,
  kind: BareRefKind,
): void {
  if (!overlapsCovered(acc.covered, at, at + ref.length)) {
    acc.covered.push([at, at + ref.length])
    if (!acc.seen.has(ref)) {
      acc.seen.add(ref)
      acc.hits.push({
        index: at,
        kind,
        ref,
        snippet: snippetAround(text, at, ref),
      })
    }
  }
}

function collectLabeledHashHits(text: string, acc: BareRefAccumulator): void {
  LABELED_HASH_START_RE.lastIndex = 0
  let match: RegExpExecArray | null = LABELED_HASH_START_RE.exec(text)
  while (match) {
    const kind: BareRefKind =
      match[1] !== undefined && /^stacks?$/i.test(match[1]) ? 'stack' : 'pull'
    const firstRef = match[2]!
    const firstAt = match.index + match[0].lastIndexOf(firstRef)
    recordLabeledHashHit(text, acc, firstAt, firstRef, kind)
    let cursor = firstAt + firstRef.length
    while (cursor < text.length) {
      const next = LABELED_HASH_NEXT_RE.exec(text.slice(cursor))
      if (!next?.[1]) {
        break
      }
      const nextRef = next[1]
      const nextAt = cursor + next[0].lastIndexOf(nextRef)
      recordLabeledHashHit(text, acc, nextAt, nextRef, kind)
      cursor = nextAt + nextRef.length
    }
    LABELED_HASH_START_RE.lastIndex = Math.max(
      LABELED_HASH_START_RE.lastIndex,
      cursor,
    )
    match = LABELED_HASH_START_RE.exec(text)
  }
}

function recordHashlessHit(
  text: string,
  acc: BareRefAccumulator,
  start: number,
  end: number,
  ref: string,
  num: string,
): void {
  if (!overlapsCovered(acc.covered, start, end)) {
    acc.covered.push([start, end])
    const dedupKey = `pr:${num}`
    if (
      !acc.seen.has(ref) &&
      !acc.seen.has(`#${num}`) &&
      !acc.seen.has(dedupKey)
    ) {
      acc.seen.add(ref)
      acc.seen.add(dedupKey)
      acc.hits.push({
        index: start,
        kind: 'pull',
        ref,
        snippet: snippetAround(text, start, ref),
      })
    }
  }
}

function collectHashlessPrHits(text: string, acc: BareRefAccumulator): void {
  HASHLESS_PR_RE.lastIndex = 0
  let match: RegExpExecArray | null = HASHLESS_PR_RE.exec(text)
  while (match) {
    const ref = match[0]
    const noun = match[1]!
    const num = match[2]!
    const start = match.index
    let cursor = start + ref.length
    recordHashlessHit(text, acc, start, cursor, ref, num)
    if (/s$/i.test(noun)) {
      while (cursor < text.length) {
        const next = HASHLESS_PR_NEXT_RE.exec(text.slice(cursor))
        if (!next?.[1]) {
          break
        }
        const nextNum = next[1]
        const nextAt = cursor + next[0].lastIndexOf(nextNum)
        recordHashlessHit(
          text,
          acc,
          nextAt,
          nextAt + nextNum.length,
          `#${nextNum}`,
          nextNum,
        )
        cursor = nextAt + nextNum.length
      }
    }
    HASHLESS_PR_RE.lastIndex = Math.max(HASHLESS_PR_RE.lastIndex, cursor)
    match = HASHLESS_PR_RE.exec(text)
  }
}

function collectLoneHashHits(text: string, acc: BareRefAccumulator): void {
  BARE_REF_RE.lastIndex = 0
  let match: RegExpExecArray | null = BARE_REF_RE.exec(text)
  while (match) {
    const ref = `#${match[1]!}`
    const start = match.index
    if (
      !overlapsCovered(acc.covered, start, start + ref.length) &&
      !acc.seen.has(ref)
    ) {
      acc.seen.add(ref)
      const preceding = text.slice(Math.max(0, start - 8), start)
      acc.hits.push({
        index: start,
        kind: STACK_PREFIX_RE.test(preceding) ? 'stack' : 'pull',
        ref,
        snippet: snippetAround(text, start, ref),
      })
    }
    match = BARE_REF_RE.exec(text)
  }
}

function collectLinearHits(text: string, acc: BareRefAccumulator): void {
  LINEAR_REF_RE.lastIndex = 0
  let match: RegExpExecArray | null = LINEAR_REF_RE.exec(text)
  while (match) {
    const ref = match[0]
    const prefix = ref.slice(0, ref.indexOf('-'))
    if (!acc.seen.has(ref) && !LINEAR_DENYLIST.has(prefix)) {
      acc.seen.add(ref)
      acc.hits.push({
        index: match.index,
        kind: 'linear',
        ref,
        snippet: snippetAround(text, match.index, ref),
      })
    }
    match = LINEAR_REF_RE.exec(text)
  }
}

export function findBareRefHits(text: string): BareRefHit[] {
  const acc: BareRefAccumulator = { hits: [], seen: new Set(), covered: [] }
  collectCrossRepoHits(text, acc)
  collectLabeledHashHits(text, acc)
  collectHashlessPrHits(text, acc)
  collectLoneHashHits(text, acc)
  collectLinearHits(text, acc)

  acc.hits.sort((a, b) => a.index - b.index)
  const ordered: BareRefHit[] = []
  for (let i = 0, { length } = acc.hits; i < length; i += 1) {
    const item = acc.hits[i]!
    ordered.push({
      kind: item.kind,
      ref: item.ref,
      ...(item.repo ? { repo: item.repo } : {}),
      snippet: item.snippet,
    })
  }
  return ordered
}

/**
 * The rewrite hint for one hit, kind-aware: a PR/issue ref links to the pull
 * page; a stack ref links to the stacks REST URL (no HTML page exists — see
 * STACK_PREFIX_RE above). Backticking a literal always satisfies either.
 */
export function linkSuggestionFor(hit: BareRefHit): string {
  if (hit.kind === 'linear') {
    // `hit.ref` is the full `TEAM-N` id (no leading `#`); the Linear URL
    // appends it verbatim after the placeholder workspace.
    return `link "${hit.ref}" as [${hit.ref}](${LINEAR_URL_TEMPLATE}/${hit.ref}) or backtick a literal`
  }
  const n = /(\d+)$/.exec(hit.ref)?.[1] ?? hit.ref.slice(1)
  if (hit.kind === 'stack') {
    return `link "stack ${hit.ref}" as [stack ${hit.ref}](${STACK_URL_TEMPLATE}/${n}) - stacks have no HTML page, the API URL is the canonical surface - or backtick a literal`
  }
  const baseUrl = hit.repo
    ? `https://github.com/${hit.repo}/pull`
    : PULL_URL_TEMPLATE
  return `link "${hit.ref}" as [${hit.ref}](${baseUrl}/${n}) or backtick a literal`
}

export function findReplyRefVerdict(payload: ToolCallPayload): GuardResult {
  const rawText = readLastAssistantTurnText(payload.transcript_path)
  if (!rawText) {
    return undefined
  }
  const hits = findBareRefHits(
    stripBareUrls(
      stripMarkdownLinks(stripInlineCode(stripFencedBlocks(rawText))),
    ),
  )
  if (!hits.length) {
    return undefined
  }
  const lines: string[] = []
  for (let i = 0, { length } = hits; i < length; i += 1) {
    const hit = hits[i]!
    const body = `${linkSuggestionFor(hit)} - …${hit.snippet}…`
    lines.push(
      i === 0
        ? verdictLine('block', 'reply-ref-link-guard', body)
        : verdictContinuation(body),
    )
  }
  // Like anti-prose-guard's reply path, this ignores `stop_hook_active` so
  // the verdict survives another guard's retry: a reply rewritten for a
  // different guard can introduce a fresh bare ref.
  return block(lines.join('\n'))
}

// Stop payloads carry no `tool_name`; nothing else should reach this hook,
// but a tool payload returning undefined keeps a miswired entry harmless.
export const check: GuardCheck = payload =>
  payload?.tool_name === undefined ? findReplyRefVerdict(payload) : undefined

export const hook = defineHook({
  check,
  event: 'Stop',
  // MACHINE-WIDE, same reasoning as anti-prose-guard: the reply surface has
  // no repo, and a dead `#N` is just as unclickable answering from a foreign
  // checkout.
  global: true,
  type: 'guard',
})

void runHook(hook, import.meta.url)

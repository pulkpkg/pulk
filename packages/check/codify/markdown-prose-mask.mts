/**
 * @file Layout-preserving and sentinel-based CommonMark non-prose maskers for
 *   fenced code blocks, HTML comments, multi-backtick inline code spans,
 *   balanced nested Markdown links/badges, link definitions, and bare URLs.
 */

export const NON_PROSE_SENTINEL = '\u0000'
export const PR_LINK_SENTINEL = '\u0001'

const BLANK_LINE_AHEAD_RE = /^\r?\n[ \t]*\r?(?:\n|$)/u
const LINK_DEF_LINE_RE = /^\s*\[[^\]\n]+\]:\s+\S.*$/gmu
const BARE_URL_RE = /<?https?:\/\/[^\s)>]+>?/gu
const PR_OR_ISSUE_LINK_TARGET_RE = /\/(?:pull|issues|stacks)\/\d+\b/iu
const PR_OR_ISSUE_LINK_LABEL_RE =
  /(?:\b(?:prs?|pulls?|pull\s+requests?|issues?|stacks?)\b|#\d{1,5}\b)/iu

function blankPreservingNewlines(segment: string, fill = ' '): string {
  let out = ''
  for (let i = 0, { length } = segment; i < length; i += 1) {
    const ch = segment[i]!
    out += ch === '\n' || ch === '\r' ? ch : fill
  }
  return out
}

export function maskFencedCodeBlocks(
  markdown: string,
  preserveLayout: boolean,
): string {
  const lines = markdown.split('\n')
  const out: string[] = []
  let fenceChar = ''
  let fenceLen = 0

  for (let i = 0, { length } = lines; i < length; i += 1) {
    const raw = lines[i]!
    const trimmed = raw.trim()
    const match = /^(`{3,}|~{3,})/u.exec(trimmed)
    if (match?.[1]) {
      const marker = match[1]
      const ch = marker[0]!
      if (!fenceChar) {
        fenceChar = ch
        fenceLen = marker.length
        out.push(preserveLayout ? blankPreservingNewlines(raw) : '')
        continue
      }
      if (
        ch === fenceChar &&
        marker.length >= fenceLen &&
        trimmed.length === marker.length
      ) {
        fenceChar = ''
        fenceLen = 0
        out.push(preserveLayout ? blankPreservingNewlines(raw) : '')
        continue
      }
    }
    out.push(
      fenceChar ? (preserveLayout ? blankPreservingNewlines(raw) : '') : raw,
    )
  }
  return out.join('\n')
}

export function maskInlineCodeSpans(
  text: string,
  preserveLayout: boolean,
): string {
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
      out += preserveLayout
        ? blankPreservingNewlines(text.slice(i, closeEnd))
        : NON_PROSE_SENTINEL
      i = closeEnd
    } else {
      out += text.slice(i, i + tickLen)
      i += tickLen
    }
  }
  return out
}

interface ParsedMarkdownLink {
  readonly end: number
  readonly label: string
  readonly target: string
}

function findBalancedPairClose(
  text: string,
  openIndex: number,
  openCh: string,
  closeCh: string,
  allowNewlines: boolean,
): number {
  const { length } = text
  let p = openIndex + 1
  let depth = 1
  while (p < length && depth > 0) {
    const ch = text[p]!
    if (ch === '\\') {
      p += 2
      continue
    }
    if (ch === '\n') {
      if (!allowNewlines || BLANK_LINE_AHEAD_RE.test(text.slice(p))) {
        return -1
      }
    } else if (ch === openCh) {
      depth += 1
    } else if (ch === closeCh) {
      depth -= 1
    }
    p += 1
  }
  return depth === 0 ? p : -1
}

function findFlatBracketClose(text: string, openIndex: number): number {
  const { length } = text
  let q = openIndex + 1
  while (q < length && text[q] !== ']' && text[q] !== '\n') {
    if (text[q] === '\\') {
      q += 2
      continue
    }
    if (text[q] === '[') {
      return -1
    }
    q += 1
  }
  return text[q] === ']' ? q + 1 : -1
}

export function parseBalancedMarkdownLink(
  text: string,
  openBracket: number,
): ParsedMarkdownLink | undefined {
  const labelEnd = findBalancedPairClose(text, openBracket, '[', ']', true)
  if (labelEnd === -1 || labelEnd >= text.length) {
    return undefined
  }
  const label = text.slice(openBracket + 1, labelEnd - 1)
  const next = text[labelEnd]
  if (next === '(') {
    const destEnd = findBalancedPairClose(text, labelEnd, '(', ')', true)
    return destEnd === -1
      ? undefined
      : { end: destEnd, label, target: text.slice(labelEnd + 1, destEnd - 1) }
  }
  if (next === '[') {
    const refEnd = findFlatBracketClose(text, labelEnd)
    return refEnd === -1
      ? undefined
      : { end: refEnd, label, target: text.slice(labelEnd + 1, refEnd - 1) }
  }
  return undefined
}

function isPrOrIssueMarkdownLink(link: ParsedMarkdownLink): boolean {
  return (
    PR_OR_ISSUE_LINK_TARGET_RE.test(link.target) ||
    PR_OR_ISSUE_LINK_LABEL_RE.test(link.label)
  )
}

export function maskBalancedMarkdownLinks(
  text: string,
  preserveLayout: boolean,
): string {
  const withDefsMasked = text.replace(LINK_DEF_LINE_RE, segment =>
    preserveLayout ? blankPreservingNewlines(segment) : NON_PROSE_SENTINEL,
  )
  let out = ''
  let i = 0
  const { length } = withDefsMasked

  while (i < length) {
    const isImage =
      withDefsMasked[i] === '!' &&
      i + 1 < length &&
      withDefsMasked[i + 1] === '['
    const bracketIdx = isImage ? i + 1 : i
    if (withDefsMasked[bracketIdx] === '[') {
      const parsed = parseBalancedMarkdownLink(withDefsMasked, bracketIdx)
      if (parsed) {
        const isPr = !isImage && isPrOrIssueMarkdownLink(parsed)
        const rawSpan = withDefsMasked.slice(i, parsed.end)
        if (preserveLayout) {
          const masked = blankPreservingNewlines(rawSpan)
          out +=
            isPr && masked.length > 0
              ? `${masked.slice(0, -1)}${PR_LINK_SENTINEL}`
              : masked
        } else {
          out += isPr ? PR_LINK_SENTINEL : NON_PROSE_SENTINEL
        }
        i = parsed.end
        continue
      }
    }
    out += withDefsMasked[i]!
    i += 1
  }
  return out
}

export function maskDocMarkdownProse(markdown: string): string {
  const noFences = maskFencedCodeBlocks(markdown, true)
  const noComments = noFences.replace(/<!--[\s\S]*?-->/gu, segment =>
    blankPreservingNewlines(segment),
  )
  const noInlineCode = maskInlineCodeSpans(noComments, true)
  const noLinks = maskBalancedMarkdownLinks(noInlineCode, true)
  return noLinks.replace(BARE_URL_RE, segment =>
    blankPreservingNewlines(segment),
  )
}

export function maskReplyMarkdownProse(replyText: string): string {
  const noFences = maskFencedCodeBlocks(replyText, false)
  const noComments = noFences.replace(/<!--[\s\S]*?-->/gu, NON_PROSE_SENTINEL)
  const noInlineCode = maskInlineCodeSpans(noComments, false)
  const noLinks = maskBalancedMarkdownLinks(noInlineCode, false)
  return noLinks.replace(BARE_URL_RE, NON_PROSE_SENTINEL)
}

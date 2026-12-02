import { Buffer } from 'node:buffer'

import { scanEmDashes } from '../em-dash.mts'
import { parseProseDocument } from '../parser/document.mts'
import { writingPolicyRuleById } from '../policy/util.mts'
import { evaluateAgentReply } from '../reply/evaluate.mts'
import { countProseWords } from '../util.mts'

import type { ProseByteRange } from '../parser/document.mts'
import type { AgentReplyProfile } from '../profiles.mts'
import type { ProseResultStatus } from '../receipt/contract.mts'
import type { AgentReplyEvaluationOptions } from '../reply/evaluate.mts'

export interface DeterministicProseFinding extends ProseByteRange {
  readonly detail: string
  readonly location: 'document' | 'exact'
  readonly ruleId: string
  readonly status: 'fail' | 'review-required'
}

export interface DeterministicProseResult {
  readonly coverage: 'partial' | 'none'
  readonly findings: readonly DeterministicProseFinding[]
  readonly ruleId: string
  readonly status: ProseResultStatus
}

export interface DeterministicProseConfig {
  readonly profile?: AgentReplyProfile | undefined
  readonly reply?: AgentReplyEvaluationOptions | undefined
  readonly ruleIds: readonly string[]
}

export interface DeterministicProseEvaluation {
  readonly results: readonly DeterministicProseResult[]
  readonly words: number
}

const LINK_DEF_LINE_RE = /^\s*\[[^\]\r\n]+\]:\s+\S+.*$/gmu
const BARE_URL_SPAN_RE = /<?https?:\/\/[^\s)>]+>?/gu
const BLANK_LINE_GAP_RE = /^\r?\n[ \t]*\r?(?:\n|$)/u

const NM06_CROSS_REPO_RE =
  /(?<![`\w[/.-])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d{1,5}(?![\w#])/gu
const NM06_LABELED_HASH_START_RE =
  /\b(?:issues?|prs?|pull\s+requests?|pulls?|stacks?)\s+(#\d{1,5})(?![\w#])/giu
const NM06_HASH_LIST_NEXT_RE =
  /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or|to)\s+|[&/–—-]\s*|\.\.\s*)(#\d{1,5})(?![\w#])/iu
const NM06_HASHLESS_PR_RE =
  /(?<![\w/-])((prs?|pull\s+requests?)\s+\d{1,5})(?![\w#-]|\.\d)/giu
const NM06_HASHLESS_PR_NEXT_RE =
  /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)(\d{1,5})(?![\w#-]|\.\d)/iu
const NM06_VERB_FRAMED_RE =
  /\b(?:(?:added|fixed|introduced|landed|merged|resolved|shipped)\s+in|cherry[- ]?picked|closes|fixes|follow[- ]?up\s+to|resolves|reverts?)\s+#\d{1,5}(?![\w#])/giu
const NM06_LONE_HASH_RE = /(?<![`\w[/#-])#\d{2,5}(?![\w#])/gu

function toByteRange(
  source: string,
  startChar: number,
  endChar: number,
): ProseByteRange {
  const startByte = Buffer.byteLength(source.slice(0, startChar))
  const endByte = startByte + Buffer.byteLength(source.slice(startChar, endChar))
  return { endByte, startByte }
}

function scanBalancedDelimEnd(
  text: string,
  openIndex: number,
  openCh: string,
  closeCh: string,
): number {
  let pos = openIndex + 1
  let depth = 1
  while (pos < text.length && depth > 0) {
    const ch = text[pos]!
    if (ch === '\\') {
      pos += 2
      continue
    }
    if (ch === '\n' && BLANK_LINE_GAP_RE.test(text.slice(pos))) {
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
  let pos = openIndex + 1
  while (pos < text.length && text[pos] !== ']' && text[pos] !== '\n') {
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

function collectMarkdownLinkAndUrlByteRanges(source: string): ProseByteRange[] {
  const ranges: ProseByteRange[] = []
  LINK_DEF_LINE_RE.lastIndex = 0
  for (const match of source.matchAll(LINK_DEF_LINE_RE)) {
    ranges.push(toByteRange(source, match.index, match.index + match[0].length))
  }
  let idx = 0
  while (idx < source.length) {
    const isImage =
      source[idx] === '!' && idx + 1 < source.length && source[idx + 1] === '['
    const openBracket = isImage ? idx + 1 : idx
    if (source[openBracket] === '[') {
      const labelEnd = scanBalancedDelimEnd(source, openBracket, '[', ']')
      if (labelEnd !== -1 && labelEnd < source.length) {
        const nextEnd =
          source[labelEnd] === '('
            ? scanBalancedDelimEnd(source, labelEnd, '(', ')')
            : source[labelEnd] === '['
              ? scanRefLabelEnd(source, labelEnd)
              : -1
        if (nextEnd !== -1) {
          ranges.push(toByteRange(source, idx, nextEnd))
          idx = nextEnd
          continue
        }
      }
    }
    idx += 1
  }
  BARE_URL_SPAN_RE.lastIndex = 0
  for (const match of source.matchAll(BARE_URL_SPAN_RE)) {
    ranges.push(toByteRange(source, match.index, match.index + match[0].length))
  }
  return ranges
}

function overlapsByteRange(
  ranges: readonly ProseByteRange[],
  startByte: number,
  endByte: number,
): boolean {
  return ranges.some(
    span => span.startByte < endByte && span.endByte > startByte,
  )
}

function collectNm06Findings(
  source: string,
  protectedSpans: readonly ProseByteRange[],
): DeterministicProseFinding[] {
  const linkSpans = collectMarkdownLinkAndUrlByteRanges(source)
  const claimed: ProseByteRange[] = []
  const hits: DeterministicProseFinding[] = []

  const recordCharSpan = (startChar: number, endChar: number): void => {
    const { startByte, endByte } = toByteRange(source, startChar, endChar)
    if (
      overlapsByteRange(protectedSpans, startByte, endByte) ||
      overlapsByteRange(linkSpans, startByte, endByte) ||
      overlapsByteRange(claimed, startByte, endByte)
    ) {
      return
    }
    claimed.push({ endByte, startByte })
    hits.push({
      detail:
        'Replace the bare PR or issue reference with a clickable Markdown link or URL.',
      endByte,
      location: 'exact',
      ruleId: 'NM-06',
      startByte,
      status: 'fail',
    })
  }

  for (const re of [NM06_CROSS_REPO_RE, NM06_VERB_FRAMED_RE]) {
    re.lastIndex = 0
    for (const match of source.matchAll(re)) {
      recordCharSpan(match.index, match.index + match[0].length)
    }
  }

  NM06_LABELED_HASH_START_RE.lastIndex = 0
  let match = NM06_LABELED_HASH_START_RE.exec(source)
  while (match) {
    recordCharSpan(match.index, match.index + match[0].length)
    let cursor = match.index + match[0].length
    while (cursor < source.length) {
      const next = NM06_HASH_LIST_NEXT_RE.exec(source.slice(cursor))
      if (!next?.[1]) {
        break
      }
      const nextRef = next[1]
      const nextAt = cursor + next[0].lastIndexOf(nextRef)
      recordCharSpan(nextAt, nextAt + nextRef.length)
      cursor = nextAt + nextRef.length
    }
    NM06_LABELED_HASH_START_RE.lastIndex = Math.max(
      NM06_LABELED_HASH_START_RE.lastIndex,
      cursor,
    )
    match = NM06_LABELED_HASH_START_RE.exec(source)
  }

  NM06_HASHLESS_PR_RE.lastIndex = 0
  match = NM06_HASHLESS_PR_RE.exec(source)
  while (match) {
    const fullRef = match[1]!
    const noun = match[2]!
    recordCharSpan(match.index, match.index + fullRef.length)
    let cursor = match.index + fullRef.length
    if (/s$/iu.test(noun)) {
      while (cursor < source.length) {
        const next = NM06_HASHLESS_PR_NEXT_RE.exec(source.slice(cursor))
        if (!next?.[1]) {
          break
        }
        const nextNum = next[1]
        const nextAt = cursor + next[0].lastIndexOf(nextNum)
        recordCharSpan(nextAt, nextAt + nextNum.length)
        cursor = nextAt + nextNum.length
      }
    }
    NM06_HASHLESS_PR_RE.lastIndex = Math.max(
      NM06_HASHLESS_PR_RE.lastIndex,
      cursor,
    )
    match = NM06_HASHLESS_PR_RE.exec(source)
  }

  NM06_LONE_HASH_RE.lastIndex = 0
  for (const lone of source.matchAll(NM06_LONE_HASH_RE)) {
    recordCharSpan(lone.index, lone.index + lone[0].length)
  }

  return hits.toSorted((a, b) => a.startByte - b.startByte)
}

export function evaluateDeterministicProse(
  source: string,
  config: DeterministicProseConfig,
): DeterministicProseEvaluation {
  const options = { __proto__: null, ...config }
  const parsed = parseProseDocument(source)
  const findings: DeterministicProseFinding[] = []
  const checked = new Set<string>()
  if (options.ruleIds.includes('ST-08') && parsed.status === 'pass') {
    checked.add('ST-08')
    const lines = source.split(/(?<=\n)/u)
    for (const finding of scanEmDashes(source)) {
      const prefix = lines.slice(0, finding.line - 1).join('')
      const startByte =
        Buffer.byteLength(prefix) +
        Buffer.byteLength(finding.text.slice(0, finding.column - 1))
      const endByte = startByte + Buffer.byteLength('—')
      if (overlapsByteRange(parsed.spans, startByte, endByte)) {
        continue
      }
      findings.push({
        detail: 'Replace the authored em dash with a plain hyphen.',
        endByte,
        location: 'exact',
        ruleId: 'ST-08',
        startByte,
        status: 'fail',
      })
    }
  }
  if (options.ruleIds.includes('NM-06') && parsed.status === 'pass') {
    checked.add('NM-06')
    findings.push(...collectNm06Findings(source, parsed.spans))
  }
  if (options.profile !== undefined) {
    const reply = evaluateAgentReply(source, options.profile, options.reply)
    checked.add('AG-02')
    if (options.profile === 'progress') {
      checked.add('AG-04')
    }
    if (options.reply?.previousReply !== undefined) {
      checked.add('AG-05')
    }
    if (options.reply?.requiredText?.length) {
      checked.add('AG-11')
    }
    for (const finding of reply.findings) {
      findings.push({
        detail: finding.detail,
        endByte: Buffer.byteLength(source),
        location: 'document',
        ruleId: finding.id,
        startByte: 0,
        status: finding.status,
      })
    }
  }
  const results = [...new Set(options.ruleIds)].map(ruleId => {
    const matches = findings.filter(finding => finding.ruleId === ruleId)
    const supported =
      writingPolicyRuleById(ruleId) !== undefined && checked.has(ruleId)
    return {
      __proto__: null,
      coverage: supported ? ('partial' as const) : ('none' as const),
      findings: matches,
      ruleId,
      status: matches.some(finding => finding.status === 'fail')
        ? ('fail' as const)
        : matches.length > 0
          ? ('review-required' as const)
          : ('not-checked' as const),
    }
  })
  const evaluation = {
    __proto__: null,
    results,
    words: countProseWords(source),
  }
  return evaluation
}

/**
 * @file Bounded, provenance-aware JSONL transcript turn reader for Stop hooks.
 *   Extracts the newest assistant turn's authored text back to (excluding) the
 *   preceding human prompt, ignoring tool results, harness-injected reminders,
 *   and cross-actor sidechain turns.
 */

import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs'

export const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024
export const TURN_SCAN_CAP = 400
export const CONTINUATION_RECAP_PREFIX =
  'This session is being continued from a previous conversation'

const INJECTED_TAG_NAMES = [
  'system-reminder',
  'SYSTEM_MESSAGE',
  'agent-message',
] as const

const INJECTED_SPANS = INJECTED_TAG_NAMES.map(name => ({
  closed: new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*?</${name}>`, 'gu'),
  tail: new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*$`, 'u'),
}))

function asObjectRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

export function stripInjectedTranscriptContext(text: string): string {
  if (text.trimStart().startsWith(CONTINUATION_RECAP_PREFIX)) {
    return ''
  }
  let cleaned = text
  for (const span of INJECTED_SPANS) {
    cleaned = cleaned.replace(span.closed, ' ').replace(span.tail, ' ')
  }
  return cleaned
}

function extractAuthoredTextBlocks(content: unknown): string {
  if (typeof content === 'string') {
    return stripInjectedTranscriptContext(content).trim()
  }
  if (!Array.isArray(content)) {
    return ''
  }
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') {
      const text = stripInjectedTranscriptContext(item).trim()
      if (text) {
        parts.push(text)
      }
      continue
    }
    const block = asObjectRecord(item)
    const blockType = block?.['type']
    if (
      (blockType === 'text' || blockType === 'output_text') &&
      typeof block?.['text'] === 'string'
    ) {
      const text = stripInjectedTranscriptContext(block['text']).trim()
      if (text) {
        parts.push(text)
      }
    }
  }
  return parts.join('\n')
}

function isHumanAuthoredRecord(rec: Record<string, unknown>): boolean {
  if (rec['isMeta'] === true) {
    return false
  }
  const origin = asObjectRecord(rec['origin'])
  if (typeof origin?.['kind'] === 'string' && origin['kind'] !== 'human') {
    return false
  }
  const promptSource = rec['promptSource']
  if (
    typeof promptSource === 'string' &&
    promptSource !== 'typed' &&
    promptSource !== 'queued'
  ) {
    return false
  }
  return true
}

interface ParsedTranscriptTurnEntry {
  readonly role: string
  readonly text: string
  readonly isSidechain: boolean
  readonly isHumanAuthored: boolean
}

function parseTranscriptEntry(
  entry: unknown,
): ParsedTranscriptTurnEntry | undefined {
  const outer = asObjectRecord(entry)
  if (!outer) {
    return undefined
  }
  if (outer['type'] === 'queue-operation') {
    if (
      outer['operation'] !== 'enqueue' ||
      typeof outer['content'] !== 'string'
    ) {
      return undefined
    }
    return {
      role: 'user',
      text: stripInjectedTranscriptContext(outer['content']).trim(),
      isSidechain: false,
      isHumanAuthored: true,
    }
  }
  const rec =
    outer['type'] === 'response_item'
      ? (asObjectRecord(outer['payload']) ?? outer)
      : outer
  const message = asObjectRecord(rec['message']) ?? rec
  const rawRole = rec['role'] ?? message['role'] ?? rec['type']
  if (typeof rawRole !== 'string') {
    return undefined
  }
  return {
    role: rawRole,
    text: extractAuthoredTextBlocks(
      rec['content'] ?? message['content'] ?? message['text'],
    ),
    isSidechain: outer['isSidechain'] === true || rec['isSidechain'] === true,
    isHumanAuthored: isHumanAuthoredRecord(outer) && isHumanAuthoredRecord(rec),
  }
}

function readTranscriptTailLines(transcriptPath: string): string[] {
  const { size } = statSync(transcriptPath)
  if (size <= TRANSCRIPT_TAIL_BYTES) {
    return readFileSync(transcriptPath, 'utf8').split(/\r?\n/u).filter(Boolean)
  }
  const fd = openSync(transcriptPath, 'r')
  let raw = ''
  try {
    const buf = Buffer.alloc(TRANSCRIPT_TAIL_BYTES)
    const read = readSync(
      fd,
      buf,
      0,
      TRANSCRIPT_TAIL_BYTES,
      size - TRANSCRIPT_TAIL_BYTES,
    )
    raw = buf.subarray(0, read).toString('utf8')
  } finally {
    closeSync(fd)
  }
  const firstNl = raw.indexOf('\n')
  const tail = firstNl === -1 ? '' : raw.slice(firstNl + 1)
  return tail.split(/\r?\n/u).filter(Boolean)
}

function tryParseTranscriptLine(
  line: string,
): ParsedTranscriptTurnEntry | null {
  try {
    return parseTranscriptEntry(JSON.parse(line)) ?? null
  } catch {
    return null
  }
}

function collectNewestAssistantTurnParts(lines: readonly string[]): string[] {
  const parts: string[] = []
  let scopeSidechain: boolean | undefined
  const stopIndex = Math.max(0, lines.length - TURN_SCAN_CAP)
  for (let i = lines.length - 1; i >= stopIndex; i -= 1) {
    const line = lines[i]?.trim()
    const parsed = line ? tryParseTranscriptLine(line) : null
    if (!parsed) {
      continue
    }
    if (parsed.role === 'assistant') {
      scopeSidechain ??= parsed.isSidechain
      if (parsed.isSidechain === scopeSidechain && parsed.text) {
        parts.push(parsed.text)
      }
    } else if (parsed.isHumanAuthored && parsed.text) {
      break
    }
  }
  return parts
}

export function extractLastAssistantTextFromTranscript(
  transcriptPath: string | undefined,
): string {
  if (!transcriptPath || !existsSync(transcriptPath)) {
    return ''
  }
  try {
    const parts = collectNewestAssistantTurnParts(
      readTranscriptTailLines(transcriptPath),
    )
    return parts.toReversed().join('\n')
  } catch {
    return ''
  }
}

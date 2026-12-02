/**
 * @file Agent-agnostic PreToolUse hook protocol adapters: normalizes tool-call
 *   payloads from any AI coding agent (`.agents/hooks.json`, generic JSON, or
 *   harness-specific wire formats), formats protocol responses, and renders
 *   hook config files from one canonical spec.
 */

import type { HookViolation } from './rules.mts'

export type HookProtocol =
  | 'agents'
  | 'agy'
  | 'claude'
  | 'codex'
  | 'cursor'
  | 'raw'
export type HookConfigTarget = 'agents' | 'claude' | 'codex' | 'cursor'

export interface HookEditHunk {
  readonly oldText: string
  readonly newText: string
}

export interface ParsedHookRequest {
  protocol: HookProtocol
  kind: 'shell' | 'write' | 'stop' | 'other'
  command?: string
  targetPath?: string
  content?: string
  edits?: readonly HookEditHunk[]
  replyText?: string
  transcriptPath?: string
}

export interface HookResponseEvaluation {
  decision: 'allow' | 'block' | 'warn'
  violations: readonly HookViolation[]
  suggestions: readonly string[]
}

const WRITE_TOOLS = new Set([
  'apply_patch',
  'create_file',
  'edit',
  'edit_file',
  'multi_replace_file_content',
  'multiedit',
  'replace_file_content',
  'write',
  'write_file',
  'write_to_file',
])

const SHELL_TOOLS = new Set([
  'bash',
  'exec_command',
  'functions.exec_command',
  'local_shell',
  'run_command',
  'shell',
  'terminal',
  'unified_exec',
])

const CURSOR_SHELL_EVENTS = new Set(['beforeshellexecution'])
const CURSOR_STOP_EVENTS = new Set(['stop'])
const CURSOR_WRITE_EVENTS = new Set([
  'beforefileedit',
  'beforewritefile',
  'beforetabfileedit',
])
const CODEX_TOOLS = new Set([
  'apply_patch',
  'exec_command',
  'functions.exec_command',
  'local_shell',
  'unified_exec',
])

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {}
}

function pickString(
  record: JsonRecord,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = record[key]
    if (typeof val === 'string') {
      return val
    }
  }
  return undefined
}

function extractWriteContent(record: JsonRecord): string | undefined {
  const direct = pickString(record, [
    'Content',
    'Replacement',
    'CodeContent',
    'content',
    'new_string',
    'patch',
    'input',
  ])
  if (direct !== undefined) {
    return direct
  }
  const chunks = record['ReplacementChunks']
  if (Array.isArray(chunks)) {
    const joined = chunks
      .map(c => pickString(asRecord(c), ['ReplacementContent']) ?? '')
      .filter(Boolean)
      .join('\n')
    if (joined) {
      return joined
    }
  }
  const agyEdits = record['Edits']
  if (Array.isArray(agyEdits)) {
    const joined = agyEdits
      .map(
        e =>
          pickString(asRecord(e), [
            'Replacement',
            'ReplacementContent',
            'new_string',
            'newText',
            'text',
          ]) ?? '',
      )
      .filter(Boolean)
      .join('\n')
    if (joined) {
      return joined
    }
  }
  const edits = record['edits']
  if (Array.isArray(edits)) {
    const joined = edits
      .map(
        e => pickString(asRecord(e), ['new_string', 'newText', 'text']) ?? '',
      )
      .filter(Boolean)
      .join('\n')
    if (joined) {
      return joined
    }
  }
  return undefined
}

function extractTargetPath(record: JsonRecord): string {
  return (
    pickString(record, [
      'Path',
      'TargetFile',
      'file_path',
      'filePath',
      'path',
    ]) ?? ''
  )
}

function extractCommand(
  record: JsonRecord,
  fallback?: JsonRecord,
): string | undefined {
  return (
    pickString(record, ['CommandLine', 'command', 'cmd']) ??
    (fallback
      ? pickString(fallback, ['CommandLine', 'command', 'cmd'])
      : undefined)
  )
}

function extractWriteEdits(record: JsonRecord): HookEditHunk[] | undefined {
  const singleOld = pickString(record, [
    'Target',
    'TargetContent',
    'old_string',
  ])
  const singleNew = pickString(record, [
    'Replacement',
    'ReplacementContent',
    'new_string',
  ])
  if (singleOld !== undefined && singleNew !== undefined) {
    return [{ oldText: singleOld, newText: singleNew }]
  }
  const arrays = [record['Edits'], record['ReplacementChunks'], record['edits']]
  for (const arr of arrays) {
    if (!Array.isArray(arr)) {
      continue
    }
    const hunks: HookEditHunk[] = []
    for (const entry of arr) {
      const rec = asRecord(entry)
      const oldText = pickString(rec, [
        'Target',
        'TargetContent',
        'old_string',
        'oldText',
      ])
      const newText = pickString(rec, [
        'Replacement',
        'ReplacementContent',
        'new_string',
        'newText',
        'text',
      ])
      if (oldText !== undefined && newText !== undefined) {
        hunks.push({ oldText, newText })
      }
    }
    if (hunks.length > 0) {
      return hunks
    }
  }
  return undefined
}

function buildWriteRequest(
  protocol: HookProtocol,
  primary: JsonRecord,
  fallback?: JsonRecord,
): ParsedHookRequest {
  const content =
    extractWriteContent(primary) ??
    (fallback ? extractWriteContent(fallback) : undefined)
  const edits =
    extractWriteEdits(primary) ??
    (fallback ? extractWriteEdits(fallback) : undefined)
  const targetPath =
    extractTargetPath(primary) || (fallback ? extractTargetPath(fallback) : '')
  return {
    protocol,
    kind: 'write',
    targetPath,
    ...(content !== undefined ? { content } : {}),
    ...(edits !== undefined ? { edits } : {}),
  }
}

function parseCamelToolCall(toolCall: JsonRecord): ParsedHookRequest {
  const toolName = (pickString(toolCall, ['name']) ?? '').toLowerCase()
  const args = asRecord(toolCall['args'])
  if (WRITE_TOOLS.has(toolName)) {
    return buildWriteRequest('agy', args)
  }
  const cmd = extractCommand(args)
  if (SHELL_TOOLS.has(toolName) || cmd !== undefined) {
    return { protocol: 'agy', kind: 'shell', command: cmd ?? '' }
  }
  return { protocol: 'agy', kind: 'other' }
}

function extractStopFields(payload: JsonRecord): {
  replyText?: string
  transcriptPath?: string
} {
  const replyText = pickString(payload, [
    'last_assistant_message',
    'assistant_message',
    'response',
    'message',
  ])
  const transcriptPath = pickString(payload, [
    'transcript_path',
    'transcriptPath',
    'rollout_path',
    'rolloutPath',
  ])
  return {
    ...(replyText !== undefined ? { replyText } : {}),
    ...(transcriptPath !== undefined ? { transcriptPath } : {}),
  }
}

function parseCursorPayload(
  payload: JsonRecord,
  eventLower: string,
): ParsedHookRequest {
  if (CURSOR_STOP_EVENTS.has(eventLower)) {
    return {
      protocol: 'cursor',
      kind: 'stop',
      ...extractStopFields(payload),
    }
  }
  if (CURSOR_SHELL_EVENTS.has(eventLower)) {
    return {
      protocol: 'cursor',
      kind: 'shell',
      command: extractCommand(payload) ?? '',
    }
  }
  if (CURSOR_WRITE_EVENTS.has(eventLower)) {
    return buildWriteRequest('cursor', payload)
  }
  const toolName = (
    pickString(payload, ['tool_name', 'tool']) ?? ''
  ).toLowerCase()
  const input = asRecord(payload['tool_input'] ?? payload['input'])
  if (WRITE_TOOLS.has(toolName)) {
    return buildWriteRequest('cursor', input, payload)
  }
  return {
    protocol: 'cursor',
    kind: 'shell',
    command: extractCommand(input, payload) ?? '',
    ...extractStopFields(payload),
  }
}

function isCursorPayload(
  payload: JsonRecord,
  eventLower: string,
  eventRaw: string | undefined,
): boolean {
  return (
    CURSOR_SHELL_EVENTS.has(eventLower) ||
    CURSOR_WRITE_EVENTS.has(eventLower) ||
    eventRaw === 'stop' ||
    pickString(payload, ['cursor_version']) !== undefined
  )
}

function resolveSnakeProtocol(
  payload: JsonRecord,
  eventRaw: string | undefined,
  toolName: string,
): HookProtocol {
  const isCodex =
    payload['rollout_path'] !== undefined ||
    payload['rolloutPath'] !== undefined ||
    (eventRaw !== undefined && CODEX_TOOLS.has(toolName))
  return isCodex ? 'codex' : 'claude'
}

function isStopPayload(
  payload: JsonRecord,
  eventLower: string,
  toolName: string,
): boolean {
  if (eventLower === 'stop') {
    return true
  }
  return (
    !toolName &&
    (payload['last_assistant_message'] !== undefined ||
      payload['stop_hook_active'] !== undefined)
  )
}

function parseSnakeOrGenericPayload(payload: JsonRecord): ParsedHookRequest {
  const eventRaw = pickString(payload, ['hook_event_name'])
  const eventLower = (eventRaw ?? '').toLowerCase()
  if (isCursorPayload(payload, eventLower, eventRaw)) {
    return parseCursorPayload(payload, eventLower)
  }

  const toolName = (
    pickString(payload, ['tool_name', 'tool', 'name']) ?? ''
  ).toLowerCase()
  const input = asRecord(
    payload['tool_input'] ?? payload['input'] ?? payload['args'],
  )
  const protocol = resolveSnakeProtocol(payload, eventRaw, toolName)
  const stopFields = extractStopFields(payload)

  if (isStopPayload(payload, eventLower, toolName)) {
    return {
      protocol,
      kind: 'stop',
      ...stopFields,
    }
  }

  if (WRITE_TOOLS.has(toolName)) {
    const content = extractWriteContent(input) ?? extractWriteContent(payload)
    const edits = extractWriteEdits(input) ?? extractWriteEdits(payload)
    return {
      protocol,
      kind: 'write',
      targetPath: extractTargetPath(input) || extractTargetPath(payload),
      ...(content !== undefined ? { content } : {}),
      ...(edits !== undefined ? { edits } : {}),
    }
  }
  return {
    protocol,
    kind: 'shell',
    command: extractCommand(input, payload) ?? '',
    ...stopFields,
  }
}

export function parseHookPayload(rawInput: string): ParsedHookRequest {
  const trimmed = rawInput.trim()
  if (!trimmed.startsWith('{')) {
    return { protocol: 'raw', kind: 'shell', command: trimmed }
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown
    const payload = asRecord(parsed)
    if (payload['toolCall'] && typeof payload['toolCall'] === 'object') {
      return parseCamelToolCall(asRecord(payload['toolCall']))
    }
    return parseSnakeOrGenericPayload(payload)
  } catch {
    return { protocol: 'raw', kind: 'shell', command: trimmed }
  }
}

export function resolveOutputProtocol(
  formatFlag: string | undefined,
  detected: HookProtocol,
): HookProtocol {
  if (!formatFlag || formatFlag === 'auto') {
    return detected
  }
  const normalized = formatFlag.toLowerCase()
  if (normalized === 'agents' || normalized === 'agy') {
    return 'agents'
  }
  if (
    normalized === 'claude' ||
    normalized === 'codex' ||
    normalized === 'cursor' ||
    normalized === 'raw'
  ) {
    return normalized
  }
  return detected
}

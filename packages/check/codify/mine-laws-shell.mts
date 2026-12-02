/**
 * @file Repeated ad-hoc shell command and agent JSONL transcript miner for
 *   `mine-laws.mts`.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { MinedLawCandidate } from './mine-laws.mts'

function extractShellCommandsFromRecord(record: unknown, out: string[]): void {
  if (!record || typeof record !== 'object') {
    return
  }
  if (Array.isArray(record)) {
    for (const item of record) {
      extractShellCommandsFromRecord(item, out)
    }
    return
  }
  const obj = record as Record<string, unknown>
  const name = obj['name'] ?? obj['tool_name']
  const input = obj['input'] ?? obj['tool_input']
  if (
    typeof name === 'string' &&
    /^(?:bash|run_command|shell)$/iu.test(name) &&
    input &&
    typeof input === 'object'
  ) {
    const rawCmd =
      (input as Record<string, unknown>)['command'] ??
      (input as Record<string, unknown>)['CommandLine']
    if (typeof rawCmd === 'string' && rawCmd.trim()) {
      out.push(rawCmd.trim())
    }
  } else if (typeof obj['command'] === 'string' && obj['command'].trim()) {
    out.push(obj['command'].trim())
  }
  if (obj['message']) {
    extractShellCommandsFromRecord(obj['message'], out)
  }
  if (obj['content']) {
    extractShellCommandsFromRecord(obj['content'], out)
  }
}

export function discoverAgentTranscriptLogs(
  dir = path.join(os.homedir(), '.claude', 'projects'),
  maxDepth = 3,
): string[] {
  if (!dir || !existsSync(dir)) {
    return []
  }
  const found: string[] = []
  const stack: Array<{ abs: string; depth: number }> = [{ abs: dir, depth: 0 }]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const abs = path.join(cur.abs, entry.name)
      if (entry.isDirectory() && cur.depth < maxDepth) {
        stack.push({ abs, depth: cur.depth + 1 })
      } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        found.push(abs)
      }
    }
  }
  return found.toSorted()
}

export function mineRepeatedShellCommands(
  logPaths: readonly string[],
  minOccurrences = 2,
  keywordIndex?: Map<string, string[]>,
  matchFn?: (statement: string, index: Map<string, string[]>) => string[],
): MinedLawCandidate[] {
  const counts = new Map<
    string,
    { count: number; file: string; sample: string }
  >()
  for (const logPath of logPaths) {
    if (!existsSync(logPath)) {
      continue
    }
    let raw: string
    try {
      raw = readFileSync(logPath, 'utf8')
    } catch {
      continue
    }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) {
        continue
      }
      const extracted: string[] = []
      if (trimmed.startsWith('{')) {
        try {
          extractShellCommandsFromRecord(JSON.parse(trimmed), extracted)
        } catch {
          continue
        }
      } else {
        extracted.push(trimmed)
      }
      for (const cmd of extracted) {
        const key = cmd.split(/\s+/u).slice(0, 3).join(' ')
        if (!key) {
          continue
        }
        const prev = counts.get(key)
        if (prev) {
          prev.count += 1
        } else {
          counts.set(key, { count: 1, file: logPath, sample: cmd })
        }
      }
    }
  }
  const candidates: MinedLawCandidate[] = []
  for (const [key, info] of counts.entries()) {
    if (info.count < minOccurrences) {
      continue
    }
    const matchedCheckers =
      keywordIndex && matchFn ? matchFn(info.sample, keywordIndex) : []
    candidates.push({
      source: 'shell-history',
      file: info.file,
      keyword: key,
      statement: `Repeated ad-hoc shell command (${info.count}x): ${info.sample.slice(0, 140)}`,
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority: Math.min(100, 40 + info.count * 10),
    })
  }
  return candidates.toSorted((a, b) => b.priority - a.priority)
}

#!/usr/bin/env node
/**
 * @file Automated Code-is-Law candidate miner: scans governance markdown docs
 *   (`AGENTS.md`, `agents/*.md`, `docs/`), inline `oxlint-disable` /
 *   `eslint-disable` comments, and optional git revert/regression commits to
 *   produce a ranked backlog of normative prose rules not yet codified as
 *   executable checkers.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  discoverAgentTranscriptLogs,
  mineRepeatedShellCommands as mineRepeatedShellCommandsBase,
} from './mine-laws-shell.mts'
import { REPO_ROOT, isMainModule, runMain } from './runtime.mts'
import type { ScriptMeta } from './runtime.mts'
import { collectFiles, readFlagValue, toPosix } from './shared.mts'

export { discoverAgentTranscriptLogs } from './mine-laws-shell.mts'

export interface MinedLawCandidate {
  source: 'prose' | 'suppression' | 'git-history' | 'shell-history'
  file: string
  line?: number
  keyword: string
  statement: string
  alreadyCodified: boolean
  matchedCheckers: string[]
  priority: number
}

export interface LawMiningSummary {
  scannedFiles: number
  totalCandidates: number
  uncodifiedCount: number
  candidates: MinedLawCandidate[]
}

const NORMATIVE_RE =
  /\b(must not|must|never|do not|don't|always|forbid(?:den)?|invariant|avoid)\b/iu
const IMPERATIVE_BULLET_RE =
  /^[-*+]\s+(?:\*\*)?(build|check|enforce|ensure|keep|name|omit|pass|pin|prefer|run|split|store|strip|treat|use|verify)\b/iu
const SUPPRESSION_RE =
  /\b(?:oxlint|eslint)-disable(?:-next-line|-line)?\s+([a-z0-9_/-]+)/iu
const GIT_SIGNAL_RE =
  /\b(?:revert|regression|never|forbid|prevent|enforce|invariant)\b/iu
const STOP_WORDS = new Set([
  'check',
  'config',
  'hygiene',
  'files',
  'file',
  'rules',
  'rule',
  'json',
  'yaml',
  'toml',
  'mts',
])

export function collectCodifiedKeywords(
  rootDir: string,
): Map<string, string[]> {
  const index = new Map<string, string[]>()
  const dir = path.resolve(rootDir, 'packages/check/codify')
  if (!existsSync(dir)) {
    return index
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.startsWith('check-')) {
      continue
    }
    const id = entry.name.replace(/\.mts$/u, '')
    for (const token of id.split('-')) {
      if (token.length < 3 || STOP_WORDS.has(token)) {
        continue
      }
      const list = index.get(token) ?? []
      list.push(id)
      index.set(token, list)
    }
  }
  return index
}

export function mineRepeatedShellCommands(
  logPaths: readonly string[],
  minOccurrences = 2,
  keywordIndex?: Map<string, string[]>,
): MinedLawCandidate[] {
  return mineRepeatedShellCommandsBase(
    logPaths,
    minOccurrences,
    keywordIndex,
    matchCodifiedCheckers,
  )
}

function matchCodifiedCheckers(
  statement: string,
  keywordIndex: Map<string, string[]>,
): string[] {
  const lower = statement.toLowerCase()
  const matched = new Set<string>()
  for (const [token, checkers] of keywordIndex.entries()) {
    if (new RegExp(`\\b${token}\\b`, 'u').test(lower)) {
      for (const id of checkers) {
        matched.add(id)
      }
    }
  }
  return [...matched].toSorted()
}

export function mineProseLawsFromText(
  relFile: string,
  markdown: string,
  keywordIndex: Map<string, string[]>,
): MinedLawCandidate[] {
  const candidates: MinedLawCandidate[] = []
  const lines = markdown.split('\n')
  let inFence = false

  for (let index = 0, { length } = lines; index < length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (/^(?:```|~~~)/u.test(trimmed)) {
      inFence = !inFence
      continue
    }
    if (inFence || !trimmed || trimmed.startsWith('#')) {
      continue
    }
    const normMatch = NORMATIVE_RE.exec(trimmed)
    const impMatch = normMatch ? undefined : IMPERATIVE_BULLET_RE.exec(trimmed)
    const match = normMatch ?? impMatch
    if (!match) {
      continue
    }
    const cleaned = trimmed
      .replace(/^[-*+]\s+/u, '')
      .replace(/\s+/gu, ' ')
      .slice(0, 180)
    const keyword = match[1]!.toUpperCase()
    const matchedCheckers = matchCodifiedCheckers(cleaned, keywordIndex)
    const basePriority = normMatch
      ? keyword === 'INVARIANT' ||
        keyword === 'MUST NOT' ||
        keyword === 'NEVER' ||
        keyword === 'DO NOT' ||
        keyword === "DON'T" ||
        keyword === 'FORBID' ||
        keyword === 'FORBIDDEN'
        ? 3
        : 2
      : 1
    const priority = basePriority + (matchedCheckers.length === 0 ? 2 : 0)
    candidates.push({
      source: 'prose',
      file: relFile,
      line: index + 1,
      keyword,
      statement: cleaned,
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority,
    })
  }
  return candidates
}

function mineSuppressions(
  rootDir: string,
  keywordIndex: Map<string, string[]>,
  out: MinedLawCandidate[],
): number {
  const files: string[] = []
  for (const dir of ['packages', 'scripts', '.config']) {
    const abs = path.resolve(rootDir, dir)
    if (existsSync(abs)) {
      collectFiles(
        rootDir,
        abs,
        name => name.endsWith('.mts') || name.endsWith('.ts'),
        files,
      )
    }
  }
  const counts = new Map<
    string,
    { count: number; sampleFile: string; sampleLine: number }
  >()
  for (const rel of files) {
    const lines = readFileSync(path.resolve(rootDir, rel), 'utf8').split('\n')
    for (let i = 0, { length } = lines; i < length; i += 1) {
      const m = SUPPRESSION_RE.exec(lines[i]!)
      if (m) {
        const rule = m[1]!
        const prev = counts.get(rule)
        counts.set(rule, {
          count: (prev?.count ?? 0) + 1,
          sampleFile: prev?.sampleFile ?? rel,
          sampleLine: prev?.sampleLine ?? i + 1,
        })
      }
    }
  }
  for (const [rule, info] of counts.entries()) {
    const statement = `Lint rule "${rule}" suppressed ${info.count} time(s)`
    const matchedCheckers = matchCodifiedCheckers(rule, keywordIndex)
    out.push({
      source: 'suppression',
      file: info.sampleFile,
      line: info.sampleLine,
      keyword: 'SUPPRESSION',
      statement,
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority: info.count >= 3 ? 4 : 2,
    })
  }
  return files.length
}

function mineGitHistory(
  rootDir: string,
  keywordIndex: Map<string, string[]>,
  out: MinedLawCandidate[],
): void {
  const res = spawnSync('git', ['log', '-n', '50', '--pretty=format:%h %s'], {
    cwd: rootDir,
    encoding: 'utf8',
  })
  if (res.status !== 0 || !res.stdout) {
    return
  }
  for (const line of res.stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || !GIT_SIGNAL_RE.test(trimmed)) {
      continue
    }
    const matchedCheckers = matchCodifiedCheckers(trimmed, keywordIndex)
    out.push({
      source: 'git-history',
      file: '.git',
      keyword: 'GIT-SIGNAL',
      statement: trimmed.slice(0, 180),
      alreadyCodified: matchedCheckers.length > 0,
      matchedCheckers,
      priority: matchedCheckers.length === 0 ? 4 : 1,
    })
  }
}

export function mineLawCandidates(
  rootDir = REPO_ROOT,
  options: {
    paths?: readonly string[]
    includeSuppressions?: boolean
    includeGit?: boolean
    shellLogs?: readonly string[]
    transcriptsDir?: string
    minShellOccurrences?: number
    uncodifiedOnly?: boolean
  } = {},
): LawMiningSummary {
  const keywordIndex = collectCodifiedKeywords(rootDir)
  const docPaths = options.paths ?? [
    'AGENTS.md',
    'agents',
    'skills',
    'packages/ai/catalog/skills',
  ]
  const mdFiles: string[] = []
  for (const rel of docPaths) {
    const abs = path.resolve(rootDir, rel)
    if (!existsSync(abs)) {
      continue
    }
    if (rel.endsWith('.md')) {
      mdFiles.push(toPosix(rel))
    } else {
      collectFiles(rootDir, abs, name => name.endsWith('.md'), mdFiles)
    }
  }
  const sortedMdFiles = mdFiles.toSorted()

  const rawCandidates: MinedLawCandidate[] = []
  for (const rel of sortedMdFiles) {
    rawCandidates.push(
      ...mineProseLawsFromText(
        rel,
        readFileSync(path.resolve(rootDir, rel), 'utf8'),
        keywordIndex,
      ),
    )
  }

  let scannedFiles = mdFiles.length
  if (options.includeSuppressions) {
    scannedFiles += mineSuppressions(rootDir, keywordIndex, rawCandidates)
  }
  if (options.includeGit) {
    mineGitHistory(rootDir, keywordIndex, rawCandidates)
  }
  const allShellLogs = [
    ...(options.shellLogs ?? []),
    ...(options.transcriptsDir
      ? discoverAgentTranscriptLogs(options.transcriptsDir)
      : []),
  ]
  if (allShellLogs.length > 0) {
    scannedFiles += allShellLogs.length
    rawCandidates.push(
      ...mineRepeatedShellCommands(
        allShellLogs,
        options.minShellOccurrences ?? 2,
        keywordIndex,
      ),
    )
  }

  const deduped: MinedLawCandidate[] = []
  const seen = new Set<string>()
  for (const item of rawCandidates) {
    const key = `${item.source}:${item.statement.toLowerCase()}`
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    deduped.push(item)
  }
  const sorted = deduped.toSorted(
    (a, b) =>
      b.priority - a.priority ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  )

  const uncodifiedCount = sorted.filter(c => !c.alreadyCodified).length
  const candidates = options.uncodifiedOnly
    ? sorted.filter(c => !c.alreadyCodified)
    : sorted
  return {
    scannedFiles,
    totalCandidates: sorted.length,
    uncodifiedCount,
    candidates,
  }
}

export function runMineLawsCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const pathsArg = readFlagValue(args, '--paths')
  const shellLogsArg = readFlagValue(args, '--shell-logs')
  const hasTranscriptsFlag =
    args.includes('--transcripts') ||
    args.some(arg => arg.startsWith('--transcripts='))
  const transcriptsDirArg = readFlagValue(args, '--transcripts')
  const rawTranscriptsDir = hasTranscriptsFlag
    ? transcriptsDirArg && !transcriptsDirArg.startsWith('-')
      ? transcriptsDirArg
      : path.join(os.homedir(), '.claude', 'projects')
    : undefined
  const transcriptsDir = rawTranscriptsDir
    ? path.isAbsolute(rawTranscriptsDir)
      ? rawTranscriptsDir
      : path.resolve(rootDir, rawTranscriptsDir)
    : undefined
  const topRaw = readFlagValue(args, '--top')
  const top = topRaw ? Math.max(1, Number.parseInt(topRaw, 10) || 20) : 20
  const summary = mineLawCandidates(rootDir, {
    paths: pathsArg
      ? pathsArg
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : undefined,
    includeSuppressions: args.includes('--suppressions'),
    includeGit: args.includes('--git'),
    shellLogs: shellLogsArg
      ? shellLogsArg
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
          .map(p => (path.isAbsolute(p) ? p : path.resolve(rootDir, p)))
      : undefined,
    transcriptsDir,
    uncodifiedOnly: args.includes('--uncodified-only'),
  })
  const shown = summary.candidates.slice(0, top)
  if (args.includes('--json')) {
    console.log(JSON.stringify({ ...summary, candidates: shown }, null, 2))
  } else {
    console.log(
      `Mined ${summary.totalCandidates} candidate(s) (${summary.uncodifiedCount} uncodified) across ${summary.scannedFiles} file(s):`,
    )
    for (const item of shown) {
      const loc = item.line ? `${item.file}:${item.line}` : item.file
      const status = item.alreadyCodified ? 'CODIFIED' : 'OPEN'
      console.log(
        `  [${status} p=${item.priority}] ${loc} (${item.keyword}): ${item.statement}`,
      )
    }
  }
  return 0
}

const meta: ScriptMeta = {
  describe:
    'Mine uncodified Code-is-Law candidates from governance prose, skills, lint suppressions, git history, and agent shell transcripts',
  help: 'Usage: node mine-laws.mts [--paths AGENTS.md,agents,skills] [--suppressions] [--git] [--shell-logs a,b] [--transcripts [dir]] [--uncodified-only] [--top N] [--json]',
  json: 'native',
  mutates: false,
  intents: [
    'mine repeated shell commands into scripts',
    'mine uncodified code-is-law candidates',
  ],
  recipes: [
    {
      intent: 'mine repeated shell commands from agent transcripts',
      args: ['--transcripts', '--uncodified-only', '--json'],
      mutates: false,
      describe:
        'Mine repeated ad-hoc shell commands from local agent JSONL transcripts',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runMineLawsCli, meta)
}

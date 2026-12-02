#!/usr/bin/env node
/**
 * @file Enforce AGENTS.md thin-index discipline: AGENTS.md must stay concise,
 *   every linked agents/_.md doc must exist, and every agents/_.md file must
 *   be indexed from AGENTS.md (no orphan agent rule docs).
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import {
  DEFAULT_MAX_INDEX_BULLET_CHARS,
  scanAgentsBulletIndexLines,
} from '../agents-index-rules.mts'
import type { AgentsBulletIndexViolation } from '../agents-index-rules.mts'
import { collectFiles, readFlagValue } from '../shared.mts'

export { DEFAULT_MAX_INDEX_BULLET_CHARS, scanAgentsBulletIndexLines }
export type { AgentsBulletIndexViolation }

export const DEFAULT_MAX_INDEX_LINES = 40
export const DEFAULT_MAX_INDEX_BYTES = 40_960

export interface AgentsIndexViolation {
  rule:
    | 'agents-index-too-long'
    | 'agents-index-exceeds-byte-cap'
    | 'unlinked-agent-bullet'
    | 'agent-bullet-too-long'
    | 'agents-index-inline-bloat'
    | 'duplicate-agent-doc-link'
    | 'broken-agent-doc-link'
    | 'orphan-agent-doc'
  path: string
  line?: number
  message: string
}

export interface AgentsIndexSummary {
  ok: boolean
  present: boolean
  nonEmptyLines: number
  indexedDocs: string[]
  violations: AgentsIndexViolation[]
}

const AGENT_LINK_RE = /\[[^\]]+\]\((agents\/[^)\s#]+\.md)(?:#[^)\s]*)?\)/gu

export function extractAgentDocLinks(markdown: string): string[] {
  const links = new Set<string>()
  for (const match of markdown.matchAll(AGENT_LINK_RE)) {
    if (match[1]) {
      links.add(match[1])
    }
  }
  return [...links].toSorted()
}

function collectAgentLinkGraphViolations(
  rootDir: string,
  agentsDir: string,
  hasAgentsDir: boolean,
  content: string,
  indexedDocs: readonly string[],
  violations: AgentsIndexViolation[],
): void {
  const indexedSet = new Set(indexedDocs)
  const seenLinks = new Set<string>()
  for (const match of content.matchAll(AGENT_LINK_RE)) {
    const relDoc = match[1]!
    if (seenLinks.has(relDoc)) {
      violations.push({
        rule: 'duplicate-agent-doc-link',
        path: relDoc,
        message: `AGENTS.md links to "${relDoc}" more than once.`,
      })
    } else {
      seenLinks.add(relDoc)
    }
  }

  for (const relDoc of indexedDocs) {
    if (!existsSync(path.resolve(rootDir, relDoc))) {
      violations.push({
        rule: 'broken-agent-doc-link',
        path: relDoc,
        message: `AGENTS.md links to missing doc "${relDoc}".`,
      })
    }
  }

  if (!hasAgentsDir) {
    return
  }
  const actualDocs: string[] = []
  collectFiles(rootDir, agentsDir, name => name.endsWith('.md'), actualDocs)
  for (const relDoc of actualDocs.toSorted()) {
    if (!indexedSet.has(relDoc)) {
      violations.push({
        rule: 'orphan-agent-doc',
        path: relDoc,
        message: `Agent doc "${relDoc}" is not indexed in AGENTS.md.`,
      })
    }
  }
}

function collectAgentsIndexBodyViolations(
  content: string,
  nonEmptyLines: number,
  hasAgentsDir: boolean,
  maxLines: number,
  maxBulletChars: number,
  violations: AgentsIndexViolation[],
): void {
  const overLineCap = hasAgentsDir && nonEmptyLines > maxLines
  if (overLineCap) {
    violations.push({
      rule: 'agents-index-too-long',
      path: 'AGENTS.md',
      message: `AGENTS.md has ${nonEmptyLines} non-empty lines (limit ${maxLines}); move inline rules into agents/*.md.`,
    })
  }
  const byteLength = Buffer.byteLength(content, 'utf8')
  const overByteCap = byteLength > DEFAULT_MAX_INDEX_BYTES
  if (overByteCap) {
    violations.push({
      rule: 'agents-index-exceeds-byte-cap',
      path: 'AGENTS.md',
      message: `AGENTS.md is ${byteLength} bytes (limit ${DEFAULT_MAX_INDEX_BYTES} bytes); keep it a thin index.`,
    })
  }
  for (const hit of scanAgentsBulletIndexLines(content, {
    maxBulletChars,
    checkProseParagraphs: !overLineCap && !overByteCap,
  })) {
    violations.push({
      rule: hit.rule,
      path: 'AGENTS.md',
      line: hit.line,
      message: hit.message,
    })
  }
}

export function checkAgentsIndex(
  rootDir = REPO_ROOT,
  options: { maxLines?: number; maxBulletChars?: number } = {},
): AgentsIndexSummary {
  const maxLines = options.maxLines ?? DEFAULT_MAX_INDEX_LINES
  const maxBulletChars =
    options.maxBulletChars ?? DEFAULT_MAX_INDEX_BULLET_CHARS
  const indexPath = path.resolve(rootDir, 'AGENTS.md')
  const agentsDir = path.resolve(rootDir, 'agents')
  const hasIndex = existsSync(indexPath)
  const hasAgentsDir = existsSync(agentsDir)

  if (!hasIndex && !hasAgentsDir) {
    return {
      ok: true,
      present: false,
      nonEmptyLines: 0,
      indexedDocs: [],
      violations: [],
    }
  }

  const violations: AgentsIndexViolation[] = []
  const content = hasIndex ? readFileSync(indexPath, 'utf8') : ''
  const nonEmptyLines = content
    .split('\n')
    .filter(line => line.trim().length > 0).length
  const indexedDocs = extractAgentDocLinks(content)

  if (hasIndex) {
    collectAgentsIndexBodyViolations(
      content,
      nonEmptyLines,
      hasAgentsDir,
      maxLines,
      maxBulletChars,
      violations,
    )
  }
  collectAgentLinkGraphViolations(
    rootDir,
    agentsDir,
    hasAgentsDir,
    content,
    indexedDocs,
    violations,
  )

  for (const upstreamRel of [
    'template/preset/universal/AGENTS.md',
    'packages/ai/catalog/guidance/AGENTS.md',
  ]) {
    const upstreamAbs = path.resolve(rootDir, upstreamRel)
    if (!existsSync(upstreamAbs)) {
      continue
    }
    const upstreamText = readFileSync(upstreamAbs, 'utf8')
    const upstreamBytes = Buffer.byteLength(upstreamText, 'utf8')
    if (upstreamBytes > DEFAULT_MAX_INDEX_BYTES) {
      violations.push({
        rule: 'agents-index-exceeds-byte-cap',
        path: upstreamRel,
        message: `${upstreamRel} is ${upstreamBytes} bytes (limit ${DEFAULT_MAX_INDEX_BYTES} bytes); keep it a thin index.`,
      })
    }
    for (const hit of scanAgentsBulletIndexLines(upstreamText, {
      maxBulletChars,
    })) {
      violations.push({
        rule: hit.rule,
        path: upstreamRel,
        line: hit.line,
        message: hit.message,
      })
    }
  }

  return {
    ok: violations.length === 0,
    present: true,
    nonEmptyLines,
    indexedDocs,
    violations: violations.map(v => ({
      fixCommand: 'node packages/check/codify/checks/agents-index.mts --json',
      ...v,
    })),
  }
}

export function runCheckAgentsIndexCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const maxLinesRaw = readFlagValue(args, '--max-lines')
  const maxLines = maxLinesRaw
    ? Number.parseInt(maxLinesRaw, 10)
    : DEFAULT_MAX_INDEX_LINES
  const summary = checkAgentsIndex(rootDir, { maxLines })
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `AGENTS.md index check passed (${summary.indexedDocs.length} doc(s) indexed, ${summary.nonEmptyLines} lines).`,
    )
  } else {
    for (const violation of summary.violations) {
      console.error(
        `FAIL [${violation.rule}] ${violation.path}: ${violation.message}`,
      )
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Verify AGENTS.md stays a thin index with no broken links or orphan agents/*.md docs',
  help: 'Usage: node check-agents-index.mts [--max-lines 40] [--json]',
  json: 'native',
  intents: ['check agents index'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckAgentsIndexCli, meta)
}

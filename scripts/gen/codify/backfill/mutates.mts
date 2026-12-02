#!/usr/bin/env node
/**
 * @file Deterministically backfill explicit `mutates: true | false` metadata
 *   into every cataloged CLI's `ScriptMeta` block so 100% of CLIs declare
 *   whether their default invocation mutates disk or remote state.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { SCRIPT_META_DECL_RE } from '../../../../packages/check/codify/catalog/inspect.mts'
import { buildScriptCatalog } from '../../../../packages/check/codify/catalog/run.mts'
import {
  REPO_ROOT,
  isMainModule,
  runMain,
} from '../../../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../../../packages/check/codify/runtime.mts'
import { lexSource } from '../../../../packages/check/codify/invariants/lexer.mts'

const READ_ONLY_PATH_RE =
  /(?:^|\/)(?:check|checks|audit|cover|testing|bench|eval|doctor|status|report|inspect|verify|probe|search|query|list|stats|cost|estimate|diff|plan|preview|measure|count|explain|diagnose|scorecard|mine-laws|route|catalog|guard-stats|context-cost|whose-work|power-state|assert-ci|check-[^/]+)\b/iu

const MUTATING_PATH_RE =
  /(?:^|\/)(?:build|gen|generate|sync|update|fix|fixers|clean|install|setup|publish|release|prepare|init|create|delete|remove|prune|sweep|bump|migrate|land|ship|scaffold|vendor|patch|optim|optimize|format|grant|revoke|dismiss|write-|set-|add-|apply|trim-|strip-|copy-|fetch-|refresh-|snapshot-update|overrides-sync|codify-rule|backfill-)/iu

const READ_ONLY_BASENAME_OVERRIDE_RE =
  /(?:^|\/)(?:check-[^/]+|[^/]+-status|[^/]+-report|[^/]+-audit|[^/]+-doctor|[^/]+-list|[^/]+-staged|[^/]+-probe|[^/]+-inspect|[^/]+-verify|[^/]+-diff|[^/]+-stats|[^/]+-cost|[^/]+-check)\.mts$/iu

const WRITE_CALL_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|rmSync|unlinkSync|renameSync|copyFileSync|safeDelete|mkdirSync)\s*\(/u

const APPLY_OPT_IN_RE =
  /--apply\b|--write\b|--fix\b|--write-baseline\b|--update\b|--drive\b/u

export function classifyCliMutates(relPath: string, source: string): boolean {
  const posix = relPath.replaceAll('\\', '/')

  if (posix.startsWith('packages/check/codify/check-')) {
    return false
  }
  if (posix.startsWith('.pulk/scripts/check/')) {
    return false
  }
  if (
    posix.startsWith('scripts/cover/') ||
    posix.startsWith('scripts/bench/')
  ) {
    return false
  }
  if (
    posix.startsWith('scripts/testing/') &&
    !posix.includes('snapshot-update')
  ) {
    return false
  }
  if (READ_ONLY_BASENAME_OVERRIDE_RE.test(posix)) {
    return false
  }
  if (MUTATING_PATH_RE.test(posix)) {
    // Scripts whose mutations are strictly gated behind --apply/--write/--fix/--drive
    // are read-only by default (e.g. dry-run default CLIs).
    if (
      /default(?:s)?\s+(?:is|to)\s+(?:a\s+)?dry[- ]?run|dry[- ]?run\s+by\s+default/iu.test(
        source,
      )
    ) {
      return false
    }
    return true
  }
  if (READ_ONLY_PATH_RE.test(posix)) {
    return false
  }
  if (WRITE_CALL_RE.test(source) && !APPLY_OPT_IN_RE.test(source)) {
    return true
  }
  return false
}

function findMatchingBrace(source: string, openIdx: number): number {
  let depth = 0
  let quote: string | undefined
  let inLineComment = false
  let inBlockComment = false
  for (let i = openIdx, { length } = source; i < length; i += 1) {
    const ch = source[i]!
    const next = source[i + 1]
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false
      }
      continue
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false
        i += 1
      }
      continue
    }
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) {
        quote = undefined
      }
      continue
    }
    if (ch === '/' && next === '/') {
      inLineComment = true
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true
      i += 1
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return i
      }
    }
  }
  return -1
}

export function insertMutatesIntoSource(
  source: string,
  mutates: boolean,
): string | undefined {
  SCRIPT_META_DECL_RE.lastIndex = 0
  let lastDecl: RegExpExecArray | null = null
  let match = SCRIPT_META_DECL_RE.exec(source)
  while (match !== null) {
    lastDecl = match
    match = SCRIPT_META_DECL_RE.exec(source)
  }
  if (!lastDecl) {
    return undefined
  }
  const openIdx = lastDecl.index + lastDecl[0].length - 1
  const closeIdx = findMatchingBrace(source, openIdx)
  if (closeIdx === -1) {
    return undefined
  }
  const block = source.slice(openIdx, closeIdx + 1)
  // Handle single-line object literal: `{ describe: '...' }`
  if (!block.includes('\n')) {
    if (/\bmutates\s*:/u.test(block)) {
      return undefined
    }
    const inner = block.slice(1, -1).trim()
    const sep = inner.endsWith(',') ? ' ' : ', '
    const updatedBlock = `{ ${inner}${sep}mutates: ${String(mutates)} }`
    return `${source.slice(0, openIdx)}${updatedBlock}${source.slice(closeIdx + 1)}`
  }
  // Find indentation of existing top-level keys inside the object, and verify
  // there is no top-level `mutates:` property (ignore nested `recipes` items
  // and strings/templates/comments via lexSource).
  const blockLines = block.split('\n')
  const lexedLines = lexSource(block).codeText.split('\n')
  let indent = '  '
  let insertLineIdx = -1
  let braceDepth = 0
  let bracketDepth = 0
  for (let i = 1; i < blockLines.length - 1; i += 1) {
    const codeLine = lexedLines[i] ?? ''
    if (braceDepth === 0 && bracketDepth === 0) {
      const keyMatch = /^([ \t]+)([A-Za-z_][A-Za-z0-9_]*)\s*:/u.exec(codeLine)
      if (keyMatch?.[2]) {
        if (keyMatch[2] === 'mutates') {
          return undefined
        }
        indent = keyMatch[1]!
        if (insertLineIdx === -1 && keyMatch[2].localeCompare('mutates') > 0) {
          insertLineIdx = i
        }
      }
    }
    for (const ch of codeLine) {
      if (ch === '{') braceDepth += 1
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1)
      else if (ch === '[') bracketDepth += 1
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1)
    }
  }

  const propLine = `${indent}mutates: ${String(mutates)},`
  const targetIdx = insertLineIdx !== -1 ? insertLineIdx : blockLines.length - 1
  for (let j = targetIdx - 1; j >= 1; j -= 1) {
    const trimmed = blockLines[j]!.trim()
    if (!trimmed || trimmed.startsWith('//')) {
      continue
    }
    if (!trimmed.endsWith(',') && !trimmed.endsWith('{')) {
      blockLines[j] = `${blockLines[j]!},`
    }
    break
  }
  const updatedBlock = blockLines.toSpliced(targetIdx, 0, propLine).join('\n')
  return `${source.slice(0, openIdx)}${updatedBlock}${source.slice(closeIdx + 1)}`
}

export function runBackfillMutatesCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const apply = args.includes('--apply')
  const json = args.includes('--json')
  const catalog = buildScriptCatalog(rootDir)
  const updated: Array<{ path: string; mutates: boolean }> = []
  const skipped: string[] = []

  for (const entry of catalog.scripts) {
    if (!entry.isCli || entry.mutates !== undefined) {
      continue
    }
    const abs = path.resolve(rootDir, entry.path)
    if (!existsSync(abs)) {
      continue
    }
    const source = readFileSync(abs, 'utf8')
    const mutates = classifyCliMutates(entry.path, source)
    const next = insertMutatesIntoSource(source, mutates)
    if (!next) {
      skipped.push(entry.path)
      continue
    }
    if (apply) {
      writeFileSync(abs, next, 'utf8')
    }
    updated.push({ path: entry.path, mutates })
  }

  const summary = {
    ok: skipped.length === 0,
    apply,
    updatedCount: updated.length,
    mutatingCount: updated.filter(u => u.mutates).length,
    readOnlyCount: updated.filter(u => !u.mutates).length,
    skippedCount: skipped.length,
    skipped,
  }
  if (json) {
    console.log(JSON.stringify(summary, null, 2))
  } else {
    console.log(
      `${apply ? 'Updated' : 'Would update'} ${summary.updatedCount} CLI(s) (${summary.readOnlyCount} read-only, ${summary.mutatingCount} mutating, ${summary.skippedCount} skipped).`,
    )
    for (const s of skipped) {
      console.error(`SKIP: ${s}`)
    }
  }
  return summary.ok ? 0 : 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Backfill explicit mutates: true|false metadata across all cataloged CLIs',
  help: 'Usage: node scripts/codify/backfill-mutates.mts [--apply] [--json]',
  intents: [
    'backfill mutates metadata across clis',
    'audit missing mutates flags on scripts',
  ],
  json: 'native',
  mutates: false,
  recipes: [
    {
      intent: 'apply mutates metadata backfill to all clis',
      args: ['--apply'],
      mutates: true,
      describe: 'Write explicit mutates: true|false to every CLI missing it',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runBackfillMutatesCli, SCRIPT_META)
}

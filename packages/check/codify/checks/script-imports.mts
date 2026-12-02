#!/usr/bin/env node
/**
 * @file Static relative import-resolution gate across all cataloged `.mts`
 *   scripts (`scripts/`, `.pulk/scripts/`,
 *   `packages/check/{codify,coverage,repo}/`, and package `scripts/`
 *   directories). Flags broken relative `import`/`export ... from` and
 *   side-effect `import './...'` specifiers before scripts fail at runtime.
 */

import { existsSync, statSync } from 'node:fs'
import path from 'node:path'

import { resolveDefaultCatalogRoots } from '../catalog/run.mts'
import type { ViolationFix } from '../rules/engine.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import {
  DEFAULT_SKIP_DIRS,
  collectFiles,
  getActiveRepoFileIndex,
  readTextCached,
  toPosix,
} from '../shared.mts'
import { isOffsetInNonCode, lexSource, offsetToLine } from '../invariants/lexer.mts'

export interface ScriptImportViolation {
  file: string
  line: number
  rule: 'broken-relative-import'
  specifier: string
  resolvedPath: string
  message: string
  fixCommand?: string
  fix?: ViolationFix
}

export interface ScriptImportsSummary {
  ok: boolean
  scannedFiles: number
  checkedImports: number
  brokenFiles: number
  violations: ScriptImportViolation[]
}

const SCRIPTS_TREE_SKIP_DIRS = new Set(
  [...DEFAULT_SKIP_DIRS].filter(name => name !== 'build'),
)

function skipDirsForCatalogRoot(relRoot: string): ReadonlySet<string> {
  const normalized = toPosix(relRoot).replace(/\/+$/u, '')
  return normalized === 'scripts' || normalized.endsWith('/scripts')
    ? SCRIPTS_TREE_SKIP_DIRS
    : DEFAULT_SKIP_DIRS
}

const IMPORT_FROM_RE =
  /(?:^|[;\n])[ \t]*import\s+(?:type\s+)?(?:(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)|(?:\{[^};]*\})|(?:[A-Za-z_$][A-Za-z0-9_$]*(?:\s*,\s*(?:\*\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*|\{[^};]*\}))?))\s+from\s+(['"])(\.\.?\/[^'"\n]+)\1/gmu

const IMPORT_SIDE_EFFECT_RE =
  /(?:^|[;\n])[ \t]*import\s+(['"])(\.\.?\/[^'"\n]+)\1/gmu

const EXPORT_FROM_RE =
  /(?:^|[;\n])[ \t]*export\s+(?:type\s+)?(?:\*(?:\s+as\s+[A-Za-z_$][A-Za-z0-9_$]*)?|\{[^};]*\})\s+from\s+(['"])(\.\.?\/[^'"\n]+)\1/gmu

export interface RelativeImportRef {
  line: number
  specifier: string
}

function findSpanAt(
  spans: ReadonlyArray<{ kind: string; start: number; end: number }>,
  offset: number,
): { kind: string; start: number; end: number } | undefined {
  let lo = 0
  let hi = spans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const span = spans[mid]!
    if (offset < span.start) {
      hi = mid - 1
    } else if (offset >= span.end) {
      lo = mid + 1
    } else {
      return span
    }
  }
  return undefined
}

export function extractStaticRelativeImports(
  source: string,
): RelativeImportRef[] {
  if (!source.includes('./') && !source.includes('../')) {
    return []
  }
  const lexed = lexSource(source)
  const refs: RelativeImportRef[] = []
  const patterns = [IMPORT_FROM_RE, IMPORT_SIDE_EFFECT_RE, EXPORT_FROM_RE]
  for (let p = 0, { length } = patterns; p < length; p += 1) {
    const re = new RegExp(patterns[p]!.source, 'gmu')
    let match = re.exec(lexed.codeWithStrings)
    while (match !== null) {
      const full = match[0]
      const quote = match[1]
      const specifier = match[2]
      if (quote && specifier) {
        const kwOffset = full.search(/\b(?:import|export)\b/u)
        const absKwOffset = kwOffset >= 0 ? match.index + kwOffset : match.index
        const specQuoteOffset =
          match.index + full.lastIndexOf(`${quote}${specifier}${quote}`)
        const quoteSpan = findSpanAt(lexed.nonCodeSpans, specQuoteOffset)
        if (
          !isOffsetInNonCode(lexed.nonCodeSpans, absKwOffset) &&
          quoteSpan?.kind === 'string'
        ) {
          refs.push({
            line: offsetToLine(lexed.lineStarts, absKwOffset),
            specifier,
          })
        }
      }
      match = re.exec(lexed.codeWithStrings)
    }
  }
  return refs.toSorted(
    (a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier),
  )
}

function isExistingFile(
  rootDir: string,
  resolvedRel: string,
  index: ReturnType<typeof getActiveRepoFileIndex>,
): boolean {
  if (resolvedRel.startsWith('..') || path.isAbsolute(resolvedRel)) {
    return false
  }
  if (index?.fileSet.has(resolvedRel)) {
    return true
  }
  const abs = path.resolve(rootDir, resolvedRel)
  if (!existsSync(abs)) {
    return false
  }
  try {
    return statSync(abs).isFile()
  } catch {
    return false
  }
}

export function checkScriptImportsText(
  rootDir: string,
  relFile: string,
  source: string,
  index?: ReturnType<typeof getActiveRepoFileIndex>,
): { checkedImports: number; violations: ScriptImportViolation[] } {
  const refs = extractStaticRelativeImports(source)
  const violations: ScriptImportViolation[] = []
  const dir = path.posix.dirname(toPosix(relFile))
  for (let i = 0, { length } = refs; i < length; i += 1) {
    const ref = refs[i]!
    const cleanSpecifier = ref.specifier.split(/[?#]/u, 1)[0]!
    const resolvedPath = toPosix(
      path.posix.normalize(path.posix.join(dir, cleanSpecifier)),
    )
    if (!isExistingFile(rootDir, resolvedPath, index)) {
      violations.push({
        file: relFile,
        line: ref.line,
        rule: 'broken-relative-import',
        specifier: ref.specifier,
        resolvedPath,
        message: `Relative import "${ref.specifier}" resolves to missing file "${resolvedPath}".`,
      })
    }
  }
  return { checkedImports: refs.length, violations }
}

export function checkScriptImports(
  rootDir = REPO_ROOT,
  roots?: readonly string[],
): ScriptImportsSummary {
  const resolvedRoots = roots ?? resolveDefaultCatalogRoots(rootDir)
  const index = getActiveRepoFileIndex(rootDir)
  const files: string[] = []
  for (const relRoot of resolvedRoots) {
    const absRoot = path.resolve(rootDir, relRoot)
    if (!index && !existsSync(absRoot)) {
      continue
    }
    collectFiles(
      rootDir,
      absRoot,
      name => name.endsWith('.mts') && !name.endsWith('.test.mts'),
      files,
      true,
      skipDirsForCatalogRoot(relRoot),
    )
  }
  const unique = [...new Set(index ? files : files.map(toPosix))].toSorted()
  const violations: ScriptImportViolation[] = []
  let checkedImports = 0
  const brokenFileSet = new Set<string>()
  for (let i = 0, { length } = unique; i < length; i += 1) {
    const relFile = unique[i]!
    const res = checkScriptImportsText(
      rootDir,
      relFile,
      readTextCached(rootDir, relFile),
      index,
    )
    checkedImports += res.checkedImports
    if (res.violations.length > 0) {
      brokenFileSet.add(relFile)
      violations.push(...res.violations)
    }
  }
  return {
    ok: violations.length === 0,
    scannedFiles: unique.length,
    checkedImports,
    brokenFiles: brokenFileSet.size,
    violations: violations.map(v => ({
      fixCommand: 'node packages/check/codify/checks/script-imports.mts --json',
      fix: {
        command: [
          'node',
          'packages/check/codify/checks/script-imports.mts',
          '--json',
        ],
        safe: false,
      },
      ...v,
    })),
  }
}

export function runCheckScriptImportsCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkScriptImports(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Script imports check passed (${summary.scannedFiles} script(s), ${summary.checkedImports} relative import(s) verified).`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Verify all static relative imports in cataloged .mts scripts resolve to existing files on disk',
  help: 'Usage: node packages/check/codify/checks/script-imports.mts [--json]',
  json: 'native',
  mutates: false,
  intents: [
    'check broken script imports',
    'verify relative imports across catalog scripts',
  ],
  replaces: ['find broken imports'],
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckScriptImportsCli, meta)
}

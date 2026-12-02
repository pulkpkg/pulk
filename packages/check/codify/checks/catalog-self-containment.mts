#!/usr/bin/env node
/**
 * @file Verify every snippet in `src/pulk/catalog/manifest.json` is
 *   self-contained when inlined into a consumer repository: every declared
 *   source file exists, every transitive dependency exists, and every static
 *   relative `import`/`export`/`require` in inlined JS/TS files resolves to a
 *   target path shipped by that snippet or its transitive dependencies.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import { extractStaticRelativeImports } from './script-imports.mts'
import type { RelativeImportRef } from './script-imports.mts'
import { JS_TS_EXT_RE } from '../patterns.mts'
import type { ViolationFix } from '../rules/engine.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { toPosix } from '../shared.mts'
import { isOffsetInNonCode, lexSource, offsetToLine } from '../invariants/lexer.mts'

export const DEFAULT_CATALOG_MANIFEST_REL = 'src/pulk/catalog/manifest.json'

export type CatalogSelfContainmentRule =
  | 'catalog-invalid-manifest'
  | 'catalog-unknown-dependency'
  | 'catalog-missing-source'
  | 'catalog-broken-inlined-import'

export interface CatalogSelfContainmentViolation {
  entryId: string
  rule: CatalogSelfContainmentRule
  sourceFile?: string
  targetFile?: string
  line?: number
  specifier?: string
  resolvedTarget?: string
  message: string
  fixCommand?: string
  fix?: ViolationFix
}

export interface CatalogSelfContainmentSummary {
  ok: boolean
  present: boolean
  checkedEntries: number
  checkedFiles: number
  checkedImports: number
  violations: CatalogSelfContainmentViolation[]
}

export interface CatalogManifestEntryInput {
  readonly id?: unknown
  readonly dependencies?: unknown
  readonly files?: unknown
  readonly source?: unknown
}

export interface CatalogManifestInput {
  readonly schemaVersion?: unknown
  readonly entries?: unknown
}

const DECLARATION_EXT_RE = /\.d\.[cm]?ts$/u
const REQUIRE_RELATIVE_RE =
  /(?:^|[^\w$.])require\s*\(\s*(['"])(\.\.?\/[^'"\n]+)\1\s*\)/gmu
const DYNAMIC_IMPORT_RELATIVE_RE =
  /(?:^|[^\w$.])import\s*\(\s*(['"])(\.\.?\/[^'"\n]+)\1\s*(?:,|\))/gmu
const IMPLICIT_EXT_CANDIDATES = [
  '.mts',
  '.mjs',
  '.cjs',
  '.js',
  '.ts',
  '.json',
  '/index.mts',
  '/index.mjs',
  '/index.cjs',
  '/index.js',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function publicTarget(target: string): string {
  return toPosix(target)
    .replace(/^scripts\/pulk\/utilities\//u, '.pulk/scripts/lib/')
    .replace(/^scripts\/pulk\//u, '.pulk/scripts/')
    .replace(/^scripts\/utilities\//u, '.pulk/scripts/lib/')
    .replace(/^\.config\/pulk\//u, '.config/')
}

function isStringSpanAt(
  spans: ReadonlyArray<{ kind: string; start: number; end: number }>,
  offset: number,
): boolean {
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
      return span.kind === 'string'
    }
  }
  return false
}

export function extractStaticRelativeSpecifiers(
  source: string,
): RelativeImportRef[] {
  const refs = [...extractStaticRelativeImports(source)]
  const hasRequire = source.includes('require(') || source.includes('require (')
  const hasDynamicImport =
    source.includes('import(') || source.includes('import (')
  if (!hasRequire && !hasDynamicImport) {
    return refs
  }
  const lexed = lexSource(source)
  const seen = new Set(refs.map(r => `${r.line}\0${r.specifier}`))
  const scanCallSpecifiers = (pattern: RegExp, keyword: string) => {
    const re = new RegExp(pattern.source, 'gmu')
    let match = re.exec(lexed.codeWithStrings)
    while (match !== null) {
      const full = match[0]
      const quote = match[1]
      const specifier = match[2]
      if (quote && specifier) {
        const kwOffset = full.indexOf(keyword)
        const absKwOffset = kwOffset >= 0 ? match.index + kwOffset : match.index
        const specQuoteOffset =
          match.index + full.lastIndexOf(`${quote}${specifier}${quote}`)
        if (
          !isOffsetInNonCode(lexed.nonCodeSpans, absKwOffset) &&
          isStringSpanAt(lexed.nonCodeSpans, specQuoteOffset)
        ) {
          const line = offsetToLine(lexed.lineStarts, absKwOffset)
          const key = `${line}\0${specifier}`
          if (!seen.has(key)) {
            seen.add(key)
            refs.push({ line, specifier })
          }
        }
      }
      match = re.exec(lexed.codeWithStrings)
    }
  }
  if (hasRequire) {
    scanCallSpecifiers(REQUIRE_RELATIVE_RE, 'require')
  }
  if (hasDynamicImport) {
    scanCallSpecifiers(DYNAMIC_IMPORT_RELATIVE_RE, 'import')
  }
  return refs.toSorted(
    (a, b) => a.line - b.line || a.specifier.localeCompare(b.specifier),
  )
}

const REPO_ROOT_PREFIX_RE = /^(?:packages|src|template|scripts|bundles)\//u

function resolveCatalogSourceAbs(
  rootDir: string,
  sourceRel: string,
): string | undefined {
  const direct = path.resolve(rootDir, sourceRel)
  const inCatalog = path.resolve(rootDir, 'src/pulk/catalog', sourceRel)
  const candidates = REPO_ROOT_PREFIX_RE.test(sourceRel)
    ? [direct, inCatalog]
    : [inCatalog, direct]
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return candidate
      }
    } catch {
      // Ignore stat failures.
    }
  }
  return undefined
}

interface NormalizedEntry {
  id: string
  dependencies: string[]
  files: Array<{ source: string; target: string }>
  hookSource?: string
}

function normalizeEntries(
  rawEntries: readonly unknown[],
  violations: CatalogSelfContainmentViolation[],
): Map<string, NormalizedEntry> {
  const byId = new Map<string, NormalizedEntry>()
  for (let i = 0, { length } = rawEntries; i < length; i += 1) {
    const raw = rawEntries[i]
    if (!isRecord(raw) || typeof raw['id'] !== 'string' || !raw['id'].trim()) {
      violations.push({
        entryId: `<entry[${i}]>`,
        rule: 'catalog-invalid-manifest',
        message: `Catalog entry at index ${i} must be an object with a non-empty string "id".`,
      })
      continue
    }
    const id = raw['id']
    if (byId.has(id)) {
      violations.push({
        entryId: id,
        rule: 'catalog-invalid-manifest',
        message: `Duplicate catalog entry id "${id}" at index ${i}.`,
      })
      continue
    }
    const dependencies = Array.isArray(raw['dependencies'])
      ? raw['dependencies'].filter((d): d is string => typeof d === 'string')
      : []
    const files: Array<{ source: string; target: string }> = []
    if (isRecord(raw['files'])) {
      for (const [src, dest] of Object.entries(raw['files'])) {
        if (typeof dest === 'string') {
          files.push({ source: toPosix(src), target: publicTarget(dest) })
        }
      }
    }
    const hookSource =
      typeof raw['source'] === 'string' && raw['source'].trim()
        ? toPosix(raw['source'])
        : undefined
    byId.set(id, {
      id,
      dependencies,
      files,
      ...(hookSource ? { hookSource } : {}),
    })
  }
  return byId
}

function collectClosureTargets(
  rootId: string,
  byId: ReadonlyMap<string, NormalizedEntry>,
  violations: CatalogSelfContainmentViolation[],
): Set<string> {
  const targets = new Set<string>()
  const visited = new Set<string>()
  const stack: string[] = [rootId]
  while (stack.length > 0) {
    const currentId = stack.pop()!
    if (visited.has(currentId)) {
      continue
    }
    visited.add(currentId)
    const entry = byId.get(currentId)
    if (!entry) {
      continue
    }
    for (const file of entry.files) {
      targets.add(file.target)
    }
    for (const depId of entry.dependencies) {
      if (!byId.has(depId)) {
        if (currentId === rootId) {
          violations.push({
            entryId: rootId,
            rule: 'catalog-unknown-dependency',
            message: `Catalog entry "${rootId}" depends on unknown snippet "${depId}".`,
          })
        }
      } else if (!visited.has(depId)) {
        stack.push(depId)
      }
    }
  }
  return targets
}

function resolvesInTargetSet(
  targetSet: ReadonlySet<string>,
  resolvedRel: string,
): boolean {
  if (resolvedRel.startsWith('..') || path.isAbsolute(resolvedRel)) {
    return false
  }
  if (targetSet.has(resolvedRel)) {
    return true
  }
  const hasExt = path.posix.extname(resolvedRel).length > 0
  if (!hasExt) {
    for (const suffix of IMPLICIT_EXT_CANDIDATES) {
      if (targetSet.has(`${resolvedRel}${suffix}`)) {
        return true
      }
    }
  }
  return false
}

function inspectEntrySources(
  rootDir: string,
  entry: NormalizedEntry,
  targetSet: ReadonlySet<string>,
  textCache: Map<string, string>,
  violations: CatalogSelfContainmentViolation[],
): { checkedFiles: number; checkedImports: number } {
  let checkedFiles = 0
  let checkedImports = 0

  if (entry.hookSource && !resolveCatalogSourceAbs(rootDir, entry.hookSource)) {
    violations.push({
      entryId: entry.id,
      rule: 'catalog-missing-source',
      sourceFile: entry.hookSource,
      message: `Catalog entry "${entry.id}" references missing hook source "${entry.hookSource}".`,
    })
  }

  for (const { source, target } of entry.files) {
    checkedFiles += 1
    const abs = resolveCatalogSourceAbs(rootDir, source)
    if (!abs) {
      violations.push({
        entryId: entry.id,
        rule: 'catalog-missing-source',
        sourceFile: source,
        targetFile: target,
        message: `Catalog entry "${entry.id}" references missing source file "${source}".`,
      })
      continue
    }
    if (!JS_TS_EXT_RE.test(source) || DECLARATION_EXT_RE.test(source)) {
      continue
    }
    let content = textCache.get(abs)
    if (content === undefined) {
      content = readFileSync(abs, 'utf8')
      textCache.set(abs, content)
    }
    const refs = extractStaticRelativeSpecifiers(content)
    const targetDir = path.posix.dirname(target)
    for (const ref of refs) {
      checkedImports += 1
      const cleanSpecifier = ref.specifier.split(/[?#]/u, 1)[0]!
      const resolvedTarget = toPosix(
        path.posix.normalize(path.posix.join(targetDir, cleanSpecifier)),
      )
      if (!resolvesInTargetSet(targetSet, resolvedTarget)) {
        violations.push({
          entryId: entry.id,
          rule: 'catalog-broken-inlined-import',
          sourceFile: source,
          targetFile: target,
          line: ref.line,
          specifier: ref.specifier,
          resolvedTarget,
          message: `Catalog entry "${entry.id}" file "${source}" (inlined to "${target}") imports "${ref.specifier}" -> "${resolvedTarget}", which is not shipped by "${entry.id}" or its dependencies.`,
        })
      }
    }
  }
  return { checkedFiles, checkedImports }
}

function emptySummary(
  present: boolean,
  violations: CatalogSelfContainmentViolation[] = [],
): CatalogSelfContainmentSummary {
  return {
    ok: violations.length === 0,
    present,
    checkedEntries: 0,
    checkedFiles: 0,
    checkedImports: 0,
    violations,
  }
}

export function checkCatalogManifestSelfContainment(
  rootDir: string,
  manifest: CatalogManifestInput,
): CatalogSelfContainmentSummary {
  if (!isRecord(manifest) || !Array.isArray(manifest.entries)) {
    return emptySummary(true, [
      {
        entryId: '<manifest>',
        rule: 'catalog-invalid-manifest',
        message: `${DEFAULT_CATALOG_MANIFEST_REL} must contain an "entries" array.`,
      },
    ])
  }

  const violations: CatalogSelfContainmentViolation[] = []
  const byId = normalizeEntries(manifest.entries, violations)
  const textCache = new Map<string, string>()
  let checkedFiles = 0
  let checkedImports = 0

  for (const entry of byId.values()) {
    const targetSet = collectClosureTargets(entry.id, byId, violations)
    const stats = inspectEntrySources(
      rootDir,
      entry,
      targetSet,
      textCache,
      violations,
    )
    checkedFiles += stats.checkedFiles
    checkedImports += stats.checkedImports
  }

  return {
    ok: violations.length === 0,
    present: true,
    checkedEntries: byId.size,
    checkedFiles,
    checkedImports,
    violations: violations.map(v => ({
      fixCommand:
        'node packages/check/codify/checks/catalog-self-containment.mts --json',
      fix: {
        command: [
          'node',
          'packages/check/codify/checks/catalog-self-containment.mts',
          '--json',
        ],
        safe: false,
      },
      ...v,
    })),
  }
}

export function checkCatalogSelfContainment(
  rootDir = REPO_ROOT,
  manifestRel = DEFAULT_CATALOG_MANIFEST_REL,
): CatalogSelfContainmentSummary {
  const manifestPath = path.resolve(rootDir, manifestRel)
  if (!existsSync(manifestPath)) {
    return emptySummary(false)
  }
  let parsed: CatalogManifestInput
  try {
    parsed = JSON.parse(
      readFileSync(manifestPath, 'utf8'),
    ) as CatalogManifestInput
  } catch (error) {
    return emptySummary(true, [
      {
        entryId: '<manifest>',
        rule: 'catalog-invalid-manifest',
        message: `Failed to parse ${manifestRel}: ${String(error)}`,
      },
    ])
  }
  return checkCatalogManifestSelfContainment(rootDir, parsed)
}

export function runCheckCatalogSelfContainmentCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkCatalogSelfContainment(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      summary.present
        ? `Catalog self-containment check passed (${summary.checkedEntries} entries, ${summary.checkedFiles} file(s), ${summary.checkedImports} inlined relative import(s) verified).`
        : 'Catalog self-containment check passed (no src/pulk/catalog/manifest.json present).',
    )
  } else {
    for (const v of summary.violations) {
      const loc = v.sourceFile
        ? `${v.sourceFile}${v.line ? `:${v.line}` : ''}`
        : v.entryId
      console.error(`FAIL [${v.rule}] ${loc}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Verify every snippet in src/pulk/catalog/manifest.json is self-contained with no missing inlined relative imports',
  help: 'Usage: node packages/check/codify/checks/catalog-self-containment.mts [--json]',
  json: 'native',
  intents: [
    'check catalog self-containment',
    'verify inlined catalog snippet imports',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckCatalogSelfContainmentCli, meta)
}

#!/usr/bin/env node
/**
 * @file Load, query, and validate the clean-room Smartfonts reference catalog
 *   (`data/font/smartfonts.json`), verifying that every cataloged smartfont
 *   and architectural pattern maps to active detectors in Pulk and Pulk Guard.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import {
  REPO_ROOT,
  isMainModule,
  runMain,
  type ScriptMeta,
} from '../codify/runtime.mts'

export const SMARTFONTS_CATALOG_REL = 'data/font/smartfonts.json'

export const SMARTFONT_DETECTOR_CODES: ReadonlySet<string> = new Set([
  'state_machine_table',
  'table_cap_overflow',
  'gsub_required_active_shaping',
  'gsub_heavy_program',
  'gsub_smartfont_state_machine',
  'gsub_feature_variations_active_shaping',
  'gsub_long_word_ligature',
  'gsub_wide_context_rule',
  'gsub_word_swap_pipeline',
  'gsub_multiple_subst_expansion',
  'gsub_reverse_chain_subst',
  'colr_active_shaping_unmapped_glyphs',
  'high_unmapped_glyph_ratio',
  'gpos_required_active_positioning',
  'gpos_heavy_program',
  'fvar_custom_axes_active_shaping',
])

export interface SmartfontCollectionInfo {
  readonly name: string
  readonly url: string
  readonly howUrl: string
  readonly specUrl: string
  readonly licensesUrl: string
  readonly note: string
}

export interface SmartfontPatternSpec {
  readonly id: string
  readonly title: string
  readonly summary: string
  readonly tables: readonly string[]
  readonly features: readonly string[]
  readonly detectors: readonly string[]
}

export interface SmartfontCatalogEntry {
  readonly id: string
  readonly name: string
  readonly maker: string
  readonly license: string
  readonly collectionUrl: string | null
  readonly referenceUrl: string
  readonly repositoryUrl?: string
  readonly does: string
  readonly pattern: string
  readonly detectors: readonly string[]
}

export interface SmartfontCatalogDocument {
  readonly schemaVersion: 1
  readonly collection: SmartfontCollectionInfo
  readonly patterns: readonly SmartfontPatternSpec[]
  readonly entries: readonly SmartfontCatalogEntry[]
}

export interface SmartfontCatalogValidation {
  readonly ok: boolean
  readonly patternCount: number
  readonly entryCount: number
  readonly collectionEntryCount: number
  readonly standaloneEntryCount: number
  readonly errors: readonly string[]
}

export function loadSmartfontCatalog(
  rootDir = REPO_ROOT,
  catalogRel = SMARTFONTS_CATALOG_REL,
): SmartfontCatalogDocument {
  const abs = path.resolve(rootDir, catalogRel)
  return JSON.parse(readFileSync(abs, 'utf8')) as SmartfontCatalogDocument
}

function isHttpsUrl(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('https://')
}

function validatePatternRecord(
  pattern: SmartfontPatternSpec,
  seenPatterns: Set<string>,
  errors: string[],
): void {
  if (!pattern.id || seenPatterns.has(pattern.id)) {
    errors.push(`Invalid or duplicate smartfont pattern id "${pattern.id}".`)
    return
  }
  seenPatterns.add(pattern.id)
  if (!pattern.title.trim() || !pattern.summary.trim()) {
    errors.push(`Pattern "${pattern.id}" must declare title and summary.`)
  }
  if (pattern.detectors.length === 0) {
    errors.push(`Pattern "${pattern.id}" must map to at least one detector.`)
  }
  for (const code of pattern.detectors) {
    if (!SMARTFONT_DETECTOR_CODES.has(code)) {
      errors.push(
        `Pattern "${pattern.id}" references unknown detector "${code}".`,
      )
    }
  }
}

function validateEntryUrls(
  entry: SmartfontCatalogEntry,
  collectionBaseUrl: string,
  errors: string[],
): void {
  if (!isHttpsUrl(entry.referenceUrl)) {
    errors.push(
      `Entry "${entry.id}" must declare an https referenceUrl (saw "${String(entry.referenceUrl)}").`,
    )
  }
  if (
    entry.collectionUrl !== null &&
    (!isHttpsUrl(entry.collectionUrl) ||
      !entry.collectionUrl.startsWith(collectionBaseUrl))
  ) {
    errors.push(
      `Entry "${entry.id}" collectionUrl must start with ${collectionBaseUrl} or be null.`,
    )
  }
  if (entry.repositoryUrl !== undefined && !isHttpsUrl(entry.repositoryUrl)) {
    errors.push(`Entry "${entry.id}" repositoryUrl must use https://.`)
  }
}

function validateEntryRecord(
  entry: SmartfontCatalogEntry,
  collectionBaseUrl: string,
  seenEntries: Set<string>,
  seenPatterns: ReadonlySet<string>,
  coveredPatterns: Set<string>,
  errors: string[],
): void {
  if (!entry.id || seenEntries.has(entry.id)) {
    errors.push(`Invalid or duplicate smartfont entry id "${entry.id}".`)
    return
  }
  seenEntries.add(entry.id)
  if (!entry.name.trim() || !entry.license.trim() || !entry.does.trim()) {
    errors.push(
      `Entry "${entry.id}" must declare non-empty name, license, and does.`,
    )
  }
  validateEntryUrls(entry, collectionBaseUrl, errors)
  if (!seenPatterns.has(entry.pattern)) {
    errors.push(
      `Entry "${entry.id}" references unknown pattern "${entry.pattern}".`,
    )
  } else {
    coveredPatterns.add(entry.pattern)
  }
  if (entry.detectors.length === 0) {
    errors.push(`Entry "${entry.id}" must list at least one detector code.`)
  }
  for (const code of entry.detectors) {
    if (!SMARTFONT_DETECTOR_CODES.has(code)) {
      errors.push(`Entry "${entry.id}" references unknown detector "${code}".`)
    }
  }
}

export function validateSmartfontCatalog(
  rootDir = REPO_ROOT,
  catalogRel = SMARTFONTS_CATALOG_REL,
): SmartfontCatalogValidation {
  const abs = path.resolve(rootDir, catalogRel)
  if (!existsSync(abs)) {
    return {
      ok: false,
      patternCount: 0,
      entryCount: 0,
      collectionEntryCount: 0,
      standaloneEntryCount: 0,
      errors: [`Missing smartfonts catalog: ${catalogRel}`],
    }
  }

  const doc = loadSmartfontCatalog(rootDir, catalogRel)
  const errors: string[] = []
  if (!isHttpsUrl(doc.collection?.url)) {
    errors.push('Catalog collection.url must be a valid https:// URL.')
  }

  const seenPatterns = new Set<string>()
  for (const pattern of doc.patterns) {
    validatePatternRecord(pattern, seenPatterns, errors)
  }

  const seenEntries = new Set<string>()
  const coveredPatterns = new Set<string>()
  let collectionEntryCount = 0
  let standaloneEntryCount = 0
  const baseUrl = doc.collection?.url ?? 'https://taylor.fyi/smartfonts/'

  for (const entry of doc.entries) {
    if (entry.collectionUrl !== null) {
      collectionEntryCount += 1
    } else {
      standaloneEntryCount += 1
    }
    validateEntryRecord(
      entry,
      baseUrl,
      seenEntries,
      seenPatterns,
      coveredPatterns,
      errors,
    )
  }

  for (const patId of seenPatterns) {
    if (!coveredPatterns.has(patId)) {
      errors.push(`Pattern "${patId}" has zero cataloged smartfont entries.`)
    }
  }

  return {
    ok: errors.length === 0,
    patternCount: doc.patterns.length,
    entryCount: doc.entries.length,
    collectionEntryCount,
    standaloneEntryCount,
    errors,
  }
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Validate or query the clean-room smartfonts reference catalog (data/font/smartfonts.json) and verify detector coverage.',
  help: [
    'Usage: node packages/check/font/catalog.mts [--check] [--pattern <id>] [--id <slug>] [--json]',
    '',
    'Options:',
    '  --check         Verify schema, reference URLs, and 100% detector mapping',
    '  --pattern <id>  Filter catalog entries by pattern ID',
    '  --id <slug>     Look up a single cataloged smartfont by slug',
    '  --json          Emit machine-readable JSON output',
  ].join('\n'),
  json: 'native',
  mutates: false,
  intents: [
    'check smartfonts catalog',
    'list smartfont patterns and references',
    'query smartfont detector coverage',
  ],
  recipes: [
    {
      intent: 'Verify smartfonts catalog integrity and detector mappings',
      args: ['--check', '--json'],
      mutates: false,
    },
  ],
}

function readCliOption(
  args: readonly string[],
  flag: string,
): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

export function runSmartfontCatalogCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const json = args.includes('--json')
  const validation = validateSmartfontCatalog(rootDir)
  if (!validation.ok || args.includes('--check')) {
    if (json) {
      console.log(JSON.stringify(validation, null, 2))
    } else if (validation.ok) {
      console.log(
        `✓ Smartfonts catalog verified (${validation.entryCount} smartfonts: ${validation.collectionEntryCount} collection + ${validation.standaloneEntryCount} standalone across ${validation.patternCount} patterns).`,
      )
    } else {
      for (const err of validation.errors) {
        console.error(`✗ ${err}`)
      }
    }
    return validation.ok ? 0 : 1
  }

  const doc = loadSmartfontCatalog(rootDir)
  const patternFilter = readCliOption(args, '--pattern')
  const idFilter = readCliOption(args, '--id')
  const filtered = doc.entries.filter(
    entry =>
      (!patternFilter || entry.pattern === patternFilter) &&
      (!idFilter || entry.id === idFilter),
  )

  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          collectionUrl: doc.collection.url,
          patterns: doc.patterns,
          count: filtered.length,
          entries: filtered,
        },
        null,
        2,
      ),
    )
  } else {
    for (const entry of filtered) {
      const url = entry.collectionUrl ?? entry.referenceUrl
      console.log(`${entry.id} (${entry.pattern}) — ${entry.does} [${url}]`)
    }
  }
  return 0
}

if (isMainModule(import.meta.url)) {
  runMain(args => runSmartfontCatalogCli(args), SCRIPT_META)
}

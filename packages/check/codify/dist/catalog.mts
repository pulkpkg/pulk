#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating script catalog generation and lookup to
 *   the self-contained codify bundle.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

// @ts-expect-error -- untyped self-contained Rolldown ESM bundle
import * as bundle from './codify.generated.mjs'

export interface ScriptCatalogEntry {
  path: string
  describe: string
  isCli: boolean
  help?: string
  json?: 'native' | 'result' | 'none'
  mutates?: boolean
  intents?: string[]
  replaces?: string[]
  examples?: string[]
  exports: string[]
}

export interface ScriptCatalog {
  schemaVersion: number
  scriptCount: number
  cliCount: number
  tasks?: string[]
  scripts: ScriptCatalogEntry[]
}

export interface CatalogQualityReport {
  ok: boolean
  checkedCount?: number
  issues?: Array<{ path: string; reason: string }>
  violations?: Array<{ path: string; field: string; message: string }>
}

function loadGitVisibleSet(rootDir: string): ReadonlySet<string> | null {
  if (!existsSync(path.join(rootDir, '.git'))) {
    return null
  }
  const res = spawnSync(
    'git',
    [
      '-C',
      rootDir,
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ],
    {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  )
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') {
    return null
  }
  const visible = new Set<string>()
  for (const raw of res.stdout.split('\0')) {
    if (raw) {
      visible.add(raw.replaceAll('\\', '/'))
    }
  }
  return visible
}

export const DEFAULT_CATALOG_PATH: string = bundle.DEFAULT_CATALOG_PATH
export function buildScriptCatalog(rootDir = bundle.REPO_ROOT): ScriptCatalog {
  const raw = bundle.buildScriptCatalog(rootDir) as ScriptCatalog
  const visible = loadGitVisibleSet(path.resolve(rootDir))
  if (!visible) {
    return raw
  }
  const scripts = raw.scripts.filter(entry => visible.has(entry.path))
  if (scripts.length === raw.scripts.length) {
    return raw
  }
  return {
    ...raw,
    scriptCount: scripts.length,
    cliCount: scripts.filter(entry => entry.isCli).length,
    scripts,
  }
}
export const findUndocumentedClis: (catalog: ScriptCatalog) => string[] =
  bundle.findUndocumentedClis
export const validateCatalogQuality: (
  catalog: ScriptCatalog,
) => CatalogQualityReport = bundle.validateCatalogQuality
export const findCatalogMatches: (
  catalog: ScriptCatalog,
  query: string,
) => Array<ScriptCatalogEntry & { score: number }> = bundle.findCatalogMatches
export function runCatalogCli(
  args: readonly string[],
  rootDir: string = bundle.REPO_ROOT,
): number {
  if (args.includes('--find') || args.some(arg => arg.startsWith('--find='))) {
    return bundle.runCatalogCli(args, rootDir)
  }
  const catalog = buildScriptCatalog(rootDir)
  const outIdx = args.indexOf('--out')
  const inlineOut = args.find(arg => arg.startsWith('--out='))
  const outRel =
    (outIdx !== -1 && args[outIdx + 1] ? args[outIdx + 1] : undefined) ??
    (inlineOut ? inlineOut.slice('--out='.length) : undefined) ??
    DEFAULT_CATALOG_PATH
  const outPath = path.resolve(rootDir, outRel)
  const isDts = args.includes('--dts')
  const content: string = isDts
    ? bundle.renderCatalogDts(catalog)
    : bundle.renderCatalogJson(catalog)

  if (args.includes('--check')) {
    const existing = existsSync(outPath) ? readFileSync(outPath, 'utf8') : ''
    if (!bundle.isCatalogCurrent(existing, content, isDts)) {
      console.error(
        `Script catalog is stale: ${outRel}. Refresh with: node packages/check/codify/catalog/run.mts --write`,
      )
      return 1
    }
    if (!args.includes('--quiet')) {
      console.log(
        `Script catalog is current (${catalog.scriptCount} scripts, ${catalog.cliCount} CLIs).`,
      )
    }
    return 0
  }

  if (args.includes('--write')) {
    mkdirSync(path.dirname(outPath), { recursive: true })
    writeFileSync(outPath, content, 'utf8')
    console.log(
      `Wrote ${outRel} (${catalog.scriptCount} scripts, ${catalog.cliCount} CLIs).`,
    )
    return 0
  }

  process.stdout.write(content)
  return 0
}

const meta = {
  describe:
    'Build, query, or verify the typed catalog of committed .mts scripts',
  help: 'Usage: node .pulk/scripts/codify/catalog.mts [--write|--check|--dts|--json|--find <query>|--out <path>]',
  json: 'native' as const,
  intents: [
    'build script catalog',
    'generate script catalog',
    'find script in catalog',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (bundle.isMainModule(import.meta.url)) {
  bundle.runMain(runCatalogCli, meta)
}

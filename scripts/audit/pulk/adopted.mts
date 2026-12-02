#!/usr/bin/env node
/**
 * @file Discover and audit local Pulk-adopted sibling repositories against
 *   canonical catalog pins in `.config/pnpm-workspace.pulk.yaml`.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { parseCatalogBlock } from '../../../.pulk/scripts/lib/workspace-yaml.mts'
import { REPO_ROOT } from '../../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../../.pulk/scripts/process/main/run.mts'
import {
  discoverAdoptedRepos,
  formatRepoLabel,
} from './adopted-discover.mts'
import type { AdoptedRepoInfo } from './adopted-discover.mts'
import { auditAndFixAdoptedHooks } from './adopted-hooks.mts'
import type {
  AdoptedHookInspection,
  AdoptedHooksSummary,
} from './adopted-hooks.mts'
import { classifyPinDrift, parseCatalogHolds } from './pin-policy.mts'
import type { AdoptedDriftStatus } from './pin-policy.mts'

export { auditAndFixAdoptedHooks, discoverAdoptedRepos, formatRepoLabel }
export type {
  AdoptedDriftStatus,
  AdoptedHookInspection,
  AdoptedHooksSummary,
  AdoptedRepoInfo,
}

export const CANONICAL_WORKSPACE_REL = '.config/pnpm-workspace.pulk.yaml'

export interface AdoptedAuditDrift {
  readonly repo: string
  readonly dir: string
  readonly pkg: string
  readonly canonicalVersion: string
  readonly repoVersion: string
  readonly source: string
  readonly status: AdoptedDriftStatus
  readonly detail?: string | undefined
}

export interface AdoptedAuditCounts {
  readonly behind: number
  readonly ahead: number
  readonly held: number
  readonly patched: number
}

export interface AdoptedAuditSummary {
  readonly ok: boolean
  readonly baseDir: string
  readonly canonicalCatalogCount: number
  readonly repos: readonly AdoptedRepoInfo[]
  readonly drifts: readonly AdoptedAuditDrift[]
  readonly actionableDrifts: readonly AdoptedAuditDrift[]
  readonly counts: AdoptedAuditCounts
  readonly hooks: AdoptedHooksSummary
}

export function loadCanonicalCatalog(
  rootDir = REPO_ROOT,
): Record<string, string> {
  const canonicalPath = path.resolve(rootDir, CANONICAL_WORKSPACE_REL)
  if (!existsSync(canonicalPath)) {
    return {}
  }
  const text = readFileSync(canonicalPath, 'utf8')
  return {
    ...parseCatalogBlock(text, { blockKey: 'catalogOptional' }),
    ...parseCatalogBlock(text, { blockKey: 'catalog' }),
  }
}

export function loadCanonicalCatalogHolds(
  rootDir = REPO_ROOT,
): Record<string, string> {
  const canonicalPath = path.resolve(rootDir, CANONICAL_WORKSPACE_REL)
  if (!existsSync(canonicalPath)) {
    return {}
  }
  return parseCatalogHolds(readFileSync(canonicalPath, 'utf8'))
}

function collectPinsDrift(
  repo: AdoptedRepoInfo,
  pins: Readonly<Record<string, string>>,
  source: string,
  canonical: Readonly<Record<string, string>>,
  canonicalHolds: Readonly<Record<string, string>>,
  filterPkg: string | undefined,
  drifts: AdoptedAuditDrift[],
): void {
  for (const [dep, repoVersion] of Object.entries(pins)) {
    if (filterPkg && dep !== filterPkg) {
      continue
    }
    const canonicalVersion = canonical[dep]
    if (canonicalVersion && repoVersion !== canonicalVersion) {
      const classified = classifyPinDrift({
        pkg: dep,
        repoVersion,
        canonicalVersion,
        canonicalHolds,
        patchedPackages: repo.patchedPackages,
      })
      drifts.push({
        repo: repo.name,
        dir: repo.dir,
        pkg: dep,
        canonicalVersion,
        repoVersion,
        source,
        status: classified.status,
        ...(classified.detail ? { detail: classified.detail } : {}),
      })
    }
  }
}

export function auditAdoptedRepos(options?: {
  readonly rootDir?: string | undefined
  readonly baseDir?: string | undefined
  readonly pkg?: string | undefined
}): AdoptedAuditSummary {
  const rootDir = path.resolve(options?.rootDir ?? REPO_ROOT)
  const baseDir = path.resolve(options?.baseDir ?? path.dirname(rootDir))
  const canonical = loadCanonicalCatalog(rootDir)
  const canonicalHolds = loadCanonicalCatalogHolds(rootDir)
  const repos = discoverAdoptedRepos({ baseDir, excludeDir: rootDir })
  const filterPkg = options?.pkg
  const drifts: AdoptedAuditDrift[] = []

  for (const repo of repos) {
    collectPinsDrift(
      repo,
      repo.catalogPins,
      'catalog',
      canonical,
      canonicalHolds,
      filterPkg,
      drifts,
    )
    collectPinsDrift(
      repo,
      repo.overridePins,
      'overrides',
      canonical,
      canonicalHolds,
      filterPkg,
      drifts,
    )
    collectPinsDrift(
      repo,
      repo.directPins,
      'package.json',
      canonical,
      canonicalHolds,
      filterPkg,
      drifts,
    )
    for (const [relPkgPath, pins] of Object.entries(
      repo.workspacePackagePins,
    )) {
      collectPinsDrift(
        repo,
        pins,
        relPkgPath,
        canonical,
        canonicalHolds,
        filterPkg,
        drifts,
      )
    }
  }

  const actionableDrifts = drifts.filter(d => d.status === 'behind')
  const hooks = auditAndFixAdoptedHooks(repos, { baseDir, apply: false })
  const counts: AdoptedAuditCounts = {
    behind: actionableDrifts.length,
    ahead: drifts.filter(d => d.status === 'ahead').length,
    held: drifts.filter(d => d.status === 'held').length,
    patched: drifts.filter(d => d.status === 'patched').length,
  }

  return {
    ok: actionableDrifts.length === 0 && hooks.ok,
    baseDir,
    canonicalCatalogCount: Object.keys(canonical).length,
    repos,
    drifts,
    actionableDrifts,
    counts,
    hooks,
  }
}

function readFlag(args: readonly string[], flag: string): string | undefined {
  for (let i = 0, { length } = args; i < length; i += 1) {
    const arg = args[i]!
    if (arg === flag && i + 1 < args.length) {
      return args[i + 1]
    }
    if (arg.startsWith(`${flag}=`)) {
      return arg.slice(flag.length + 1)
    }
  }
  return undefined
}

function printInfoDrifts(drifts: readonly AdoptedAuditDrift[]): void {
  for (const drift of drifts) {
    if (drift.status === 'behind') {
      continue
    }
    const suffix = drift.detail ? ` (${drift.detail})` : ''
    console.log(
      `INFO [${drift.status}] ${drift.repo} [${drift.source}] ${drift.pkg}: ${drift.repoVersion} (canonical ${drift.canonicalVersion})${suffix}`,
    )
  }
}

function formatCountNotes(counts: AdoptedAuditCounts): string {
  const notes = [
    counts.ahead > 0 ? `${counts.ahead} ahead` : '',
    counts.held > 0 ? `${counts.held} held` : '',
    counts.patched > 0 ? `${counts.patched} patched` : '',
  ].filter(Boolean)
  return notes.length > 0 ? `, ${notes.join(', ')}` : ''
}

function printAuditOutput(
  summary: AdoptedAuditSummary,
  jsonMode: boolean,
): void {
  if (jsonMode) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }
  if (summary.repos.length === 0) {
    console.log(`No Pulk-adopted sibling repos found in ${summary.baseDir}.`)
    return
  }
  if (summary.ok) {
    printInfoDrifts(summary.drifts)
    console.log(
      `Adopted repo audit passed (${summary.repos.length} repo(s), 0 behind${formatCountNotes(summary.counts)}).`,
    )
    return
  }
  for (const drift of summary.actionableDrifts) {
    console.error(
      `DRIFT [behind] ${drift.repo} [${drift.source}] ${drift.pkg}: ${drift.repoVersion} -> ${drift.canonicalVersion}`,
    )
  }
  for (const hook of summary.hooks.results) {
    if (!hook.ok) {
      const label = formatRepoLabel({ name: hook.repo, dirName: hook.dirName })
      for (const issue of hook.issues) {
        console.error(`HOOK [${hook.hookPath}] ${label}: ${issue}`)
      }
    }
  }
  if (!summary.hooks.ok) {
    console.error(
      'Run: node scripts/pulk/adopted.mts --fix-hooks --apply',
    )
  }
  printInfoDrifts(summary.drifts)
}

function printHooksOutput(
  summary: AdoptedHooksSummary,
  jsonMode: boolean,
): void {
  if (jsonMode) {
    console.log(JSON.stringify(summary, null, 2))
    return
  }
  if (summary.checkedCount === 0) {
    console.log(
      `No .githooks/pre-commit hooks found across adopted repos in ${summary.baseDir}.`,
    )
    return
  }
  for (const item of summary.results) {
    if (!item.present) {
      continue
    }
    const label = formatRepoLabel({ name: item.repo, dirName: item.dirName })
    if (item.applied) {
      console.log(`FIXED ${label} (${item.hookPath})`)
    } else if (item.ok) {
      console.log(`OK ${label} (${item.hookPath})`)
    } else {
      const suffix = item.fixable ? ' [auto-fixable with --apply]' : ''
      for (const issue of item.issues) {
        console.error(`BROKEN ${label} (${item.hookPath})${suffix}: ${issue}`)
      }
    }
  }
  if (summary.ok) {
    console.log(
      `Adopted hooks check passed (${summary.checkedCount} hook(s) checked, ${summary.fixedCount} fixed).`,
    )
  }
}

function printListOutput(
  repos: readonly AdoptedRepoInfo[],
  resolvedBaseDir: string,
  jsonMode: boolean,
): void {
  if (jsonMode) {
    console.log(
      JSON.stringify(
        { ok: true, baseDir: resolvedBaseDir, count: repos.length, repos },
        null,
        2,
      ),
    )
    return
  }
  if (repos.length === 0) {
    console.log('No Pulk-adopted sibling repos found.')
    return
  }
  for (const repo of repos) {
    console.log(
      `${formatRepoLabel(repo)} (${repo.dir}) [${repo.markers.join(', ')}]`,
    )
  }
}

export function runAdoptedCli(
  args: readonly string[] = process.argv.slice(2),
  rootDir = REPO_ROOT,
): number {
  const auditMode = args.includes('--audit')
  const fixHooksMode = args.includes('--fix-hooks')
  const apply = args.includes('--apply')
  const jsonMode = args.includes('--json')
  const baseDir = readFlag(args, '--base-dir')
  const pkg = readFlag(args, '--pkg')

  if (fixHooksMode) {
    const resolvedBase = path.resolve(
      baseDir ?? path.dirname(path.resolve(rootDir)),
    )
    const repos = discoverAdoptedRepos({
      baseDir: resolvedBase,
      excludeDir: rootDir,
    })
    const summary = auditAndFixAdoptedHooks(repos, {
      baseDir: resolvedBase,
      apply,
    })
    printHooksOutput(summary, jsonMode)
    return summary.ok ? 0 : 1
  }

  if (auditMode) {
    const summary = auditAdoptedRepos({ rootDir, baseDir, pkg })
    printAuditOutput(summary, jsonMode)
    return summary.ok ? 0 : 1
  }

  const resolvedBase = path.resolve(
    baseDir ?? path.dirname(path.resolve(rootDir)),
  )
  const repos = discoverAdoptedRepos({
    baseDir: resolvedBase,
    excludeDir: rootDir,
  })
  printListOutput(repos, resolvedBase, jsonMode)
  return 0
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Discover, audit, and auto-fix pre-commit hooks across local Pulk-adopted sibling repositories against canonical catalog pins',
  help: 'Usage: node scripts/pulk/adopted.mts [--list|--audit|--fix-hooks [--apply]] [--base-dir <dir>] [--pkg <name>] [--json]',
  json: 'native',
  intents: [
    'list adopted pulk projects',
    'discover pulk adopted repos',
    'audit adopted repos catalog drift',
    'check pulk adopted sibling repositories',
    'fix adopted repo pre-commit hooks',
    'audit adopted repo git hooks',
  ],
  mutates: false,
  recipes: [
    {
      intent: 'apply pre-commit hook fixes across adopted repos',
      args: ['--fix-hooks', '--apply'],
      mutates: true,
      describe: 'Apply pre-commit hook auto-fixes across all adopted sibling repositories',
    },
    {
      intent: 'preview adopted repo hook fixes dry run',
      args: ['--fix-hooks'],
      mutates: false,
      describe: 'Audit adopted repo pre-commit hooks without modifying files',
    },
    {
      intent: 'audit adopted repos drift json',
      args: ['--audit', '--json'],
      mutates: false,
      describe: 'Audit catalog drift across adopted repos as JSON',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(() => runAdoptedCli(process.argv.slice(2)), SCRIPT_META)
}

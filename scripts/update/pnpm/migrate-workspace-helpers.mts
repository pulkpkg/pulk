/**
 * @file Helpers for `scripts/update/pnpm/migrate-workspace.mts` codifying the
 *   pnpm 12.30.1 / 13 packageManager floor and stale workflow pin checks, plus
 *   re-exporting unpublished workspace `optionalDependencies` override helpers.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { compare as compareSemver } from '../../../.pulk/scripts/versions/compare.mts'
import { extractBaseSemver } from '../../audit/pulk/pin-policy.mts'
import {
  detectUnpublishedWorkspaceOptionalDeps,
  injectOptionalDepOverrides,
} from './migrate-workspace-optional.mts'
import {
  MIN_PNPM_13_ALIGNED_VERSION,
  rewriteWorkflowPnpmPinsText,
} from './migrate-workspace-workflows.mts'
import type { StaleWorkflowPin } from './migrate-workspace-workflows.mts'

export {
  MIN_PNPM_13_ALIGNED_VERSION,
  detectUnpublishedWorkspaceOptionalDeps,
  injectOptionalDepOverrides,
  rewriteWorkflowPnpmPinsText,
}
export type { StaleWorkflowPin }

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function isBelowMinVersion(version: string, minVersion: string): boolean {
  const cmp = compareSemver(version, minVersion)
  return cmp !== undefined && cmp < 0
}

export function workspaceRequiresMinPnpm1230(wsText: string): boolean {
  return (
    /^permissions\s*:/mu.test(wsText) ||
    /^\s+includeResolutionSettings\s*:\s*true\b/mu.test(wsText) ||
    /^lockfile\s*:\s*\{[^}]*\bincludeResolutionSettings\s*:\s*true\b/mu.test(
      wsText,
    )
  )
}

function bumpPnpmVersionFloor(
  map: Record<string, unknown>,
  field: string,
  label: string,
  minVersion: string,
  changes: string[],
): void {
  const raw = map[field]
  if (typeof raw !== 'string') {
    return
  }
  const parsed = extractBaseSemver(raw)
  if (!parsed || !isBelowMinVersion(parsed.version, minVersion)) {
    return
  }
  const nextPrefix =
    parsed.prefix === '>' || parsed.prefix === '=' ? '>=' : parsed.prefix
  const nextSpec = `${nextPrefix}${minVersion}`
  map[field] = nextSpec
  changes.push(`${label}->${nextSpec}`)
}

function bumpEnginesPnpmField(
  doc: Record<string, unknown>,
  minVersion: string,
  changes: string[],
): void {
  const engines = doc['engines']
  if (!engines || typeof engines !== 'object' || Array.isArray(engines)) {
    return
  }
  bumpPnpmVersionFloor(
    engines as Record<string, unknown>,
    'pnpm',
    'package.json:engines.pnpm',
    minVersion,
    changes,
  )
}

function bumpDevEnginesPnpmField(
  doc: Record<string, unknown>,
  minVersion: string,
  changes: string[],
): void {
  const devEngines = doc['devEngines']
  if (
    !devEngines ||
    typeof devEngines !== 'object' ||
    Array.isArray(devEngines)
  ) {
    return
  }
  const pm = (devEngines as Record<string, unknown>)['packageManager']
  const entries = Array.isArray(pm)
    ? pm
    : pm && typeof pm === 'object'
      ? [pm]
      : []
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      continue
    }
    const entry = item as Record<string, unknown>
    if (entry['name'] === 'pnpm') {
      bumpPnpmVersionFloor(
        entry,
        'version',
        'package.json:devEngines.pnpm',
        minVersion,
        changes,
      )
    }
  }
}

export function bumpPackageJsonPnpmFloor(
  repoDir: string,
  options: {
    readonly apply: boolean
    readonly minVersion?: string | undefined
  },
): { readonly changed: boolean; readonly changes: readonly string[] } {
  const minVersion = options.minVersion ?? MIN_PNPM_13_ALIGNED_VERSION
  const pkgPath = path.join(repoDir, 'package.json')
  const doc = readJsonSafe(pkgPath)
  if (!doc) {
    return { changed: false, changes: [] }
  }
  const changes: string[] = []

  const rawPm = doc['packageManager']
  if (typeof rawPm === 'string' && rawPm.startsWith('pnpm@')) {
    const rawVer = rawPm.slice('pnpm@'.length).split('+')[0] ?? ''
    if (isBelowMinVersion(rawVer, minVersion)) {
      doc['packageManager'] = `pnpm@${minVersion}`
      changes.push(`package.json:packageManager->pnpm@${minVersion}`)
    }
  }

  bumpEnginesPnpmField(doc, minVersion, changes)
  bumpDevEnginesPnpmField(doc, minVersion, changes)

  if (changes.length === 0) {
    return { changed: false, changes: [] }
  }
  if (options.apply) {
    writeFileSync(pkgPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  }
  return { changed: true, changes }
}

function listWorkflowFiles(wfDir: string): string[] {
  if (!existsSync(wfDir)) {
    return []
  }
  try {
    return readdirSync(wfDir)
      .filter(name => /\.(?:yml|yaml)$/iu.test(name))
      .toSorted()
  } catch {
    return []
  }
}

export function bumpStaleWorkflowPnpmPins(
  repoDir: string,
  options: {
    readonly apply: boolean
    readonly minVersion?: string | undefined
  },
): {
  readonly changed: boolean
  readonly stalePins: readonly StaleWorkflowPin[]
  readonly changes: readonly string[]
} {
  const minVersion = options.minVersion ?? MIN_PNPM_13_ALIGNED_VERSION
  const wfDir = path.join(repoDir, '.github/workflows')
  const stalePins: StaleWorkflowPin[] = []
  const changes: string[] = []
  let changed = false

  for (const name of listWorkflowFiles(wfDir)) {
    const abs = path.join(wfDir, name)
    const res = rewriteWorkflowPnpmPinsText(readFileSync(abs, 'utf8'), {
      rel: `.github/workflows/${name}`,
      minVersion,
    })
    stalePins.push(...res.stalePins)
    if (res.changed) {
      changed = true
      if (options.apply) {
        writeFileSync(abs, res.updated, 'utf8')
      }
      changes.push(
        ...res.stalePins.map(p => `${p.file}:${p.line}->${minVersion}`),
      )
    }
  }
  return { changed, stalePins, changes }
}

export function detectStaleWorkflowPnpmPins(
  repoDir: string,
  minVersion = MIN_PNPM_13_ALIGNED_VERSION,
): StaleWorkflowPin[] {
  return [
    ...bumpStaleWorkflowPnpmPins(repoDir, { apply: false, minVersion })
      .stalePins,
  ]
}

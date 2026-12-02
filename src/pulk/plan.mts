import {
  detectPublishEcosystems,
  mergePinnedDevDependencies,
  repositoryScripts,
} from './repo-scripts.mts'
import {
  resolvePresetDevDependencies,
  resolvePresetIds,
  resolvePresetSelections,
  resolvePresetSnippets,
} from './presets.mts'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { contents, atomicWrite, json, sha256, stat } from './files.mts'
import type { RenderedSourceOrigin } from './catalog.mts'
import {
  render,
  renderedFileHashes,
  renderedFileSources,
  select,
} from './catalog.mts'
import type { PulkConfig } from './config.mts'
import { parseConfig } from './config.mts'
import { resolveRepositoryContext } from './context.mts'

const LOCK = '.pulk/snippets.lock.json'
const CONFIG = '.pulk/config.json'

export type PlanChangeStatus = 'create' | 'update' | 'unchanged' | 'conflict'

export interface PlanChange {
  readonly file: string
  readonly before: string | null
  readonly after: string
  readonly status: PlanChangeStatus
  readonly?: boolean | undefined
}

export interface PlanProposal {
  readonly schemaVersion: 1
  readonly root: string
  readonly snippets: readonly string[]
  readonly presets?: readonly string[] | undefined
  readonly changes: readonly PlanChange[]
  steps?: ReadonlyArray<Record<string, unknown>> | undefined
}

interface LockFileState {
  readonly schemaVersion: number
  readonly files: Record<string, { readonly sha256: string }>
  readonly sources?: Record<string, Record<string, string>> | undefined
}

function validateState(
  config: unknown,
  lock: unknown,
): asserts lock is LockFileState {
  parseConfig(config)
  const candidate = lock as Partial<LockFileState> | null
  if (
    !candidate ||
    candidate.schemaVersion !== 1 ||
    !candidate.files ||
    typeof candidate.files !== 'object' ||
    Array.isArray(candidate.files)
  ) {
    throw new Error('Unsupported Pulk config or lock')
  }
}
function permissionStatus(
  root: string,
  file: string,
  status: PlanChangeStatus,
  readonly: boolean,
): PlanChangeStatus {
  if (!readonly || status !== 'unchanged') {
    return status
  }
  const info = stat(path.join(root, file))
  return info && (info.mode & 0o222) !== 0 ? 'update' : status
}
function fileSha256(
  precomputedHashes: Map<string, string> | undefined,
  file: string,
  after: string,
): string {
  return precomputedHashes?.get(file) ?? sha256(after)
}

function readPlanState(root: string): {
  configBefore: string | null
  lockBefore: string | null
  config: PulkConfig & {
    snippets: string[]
    presets?: string[] | undefined
  }
  lock: LockFileState
} {
  const configBefore = contents(root, CONFIG)
  const lockBefore = contents(root, LOCK)
  const config: unknown =
    configBefore === null
      ? {
          $schema: './config.schema.json',
          schemaVersion: 2,
          snippets: [],
          contexts: [],
        }
      : JSON.parse(configBefore)
  const lock: unknown =
    lockBefore === null
      ? { schemaVersion: 1, files: {} }
      : JSON.parse(lockBefore)
  validateState(config, lock)
  return {
    configBefore,
    lockBefore,
    config: config as PulkConfig & {
      snippets: string[]
      presets?: string[] | undefined
    },
    lock,
  }
}

function resolvePlanPresets(
  config: { presets?: unknown },
  requestedPresets: readonly string[] | undefined,
) {
  const combined = [
    ...(Array.isArray(config.presets) ? (config.presets as string[]) : []),
    ...(requestedPresets ?? []),
  ]
  const resolved = combined.length > 0 ? resolvePresetSelections(combined) : []
  return {
    presetIds: resolvePresetIds(resolved),
    presetSnippets: resolvePresetSnippets(resolved),
    presetDevDeps: resolvePresetDevDependencies(resolved),
  }
}

function validatePublishSnippets(root: string, ids: readonly string[]): void {
  if (
    ids.includes('workflow/publish-npm') &&
    !detectPublishEcosystems(root).npm
  ) {
    throw new Error(
      'workflow/publish-npm requires at least one publishable package.json (private !== true). Omit workflow/publish-npm for non-npm repositories.',
    )
  }
  if (
    ids.includes('workflow/publish-cargo') &&
    !detectPublishEcosystems(root).cargo
  ) {
    throw new Error(
      'workflow/publish-cargo requires a publishable Cargo.toml (with [package] and without publish = false). Omit workflow/publish-cargo for non-Cargo repositories.',
    )
  }
}

function lookupOriginHash(
  sourceOrigin: RenderedSourceOrigin,
  lockSources: Record<string, Record<string, string>>,
): string | undefined {
  const groupEntries = Object.hasOwn(lockSources, sourceOrigin.group)
    ? lockSources[sourceOrigin.group]
    : undefined
  if (!groupEntries || typeof groupEntries !== 'object') {
    return undefined
  }
  for (const key of sourceOrigin.keys) {
    if (
      Object.hasOwn(groupEntries, key) &&
      typeof groupEntries[key] === 'string'
    ) {
      return groupEntries[key]
    }
  }
  return undefined
}

function lookupPriorSourceHash(
  sourceOrigins: readonly RenderedSourceOrigin[] | undefined,
  lockSources: Record<string, Record<string, string>> | undefined,
  afterSha: string,
): string | undefined {
  if (
    !Array.isArray(sourceOrigins) ||
    sourceOrigins.length === 0 ||
    !lockSources ||
    typeof lockSources !== 'object'
  ) {
    return undefined
  }
  let matchedHash: string | undefined
  for (const origin of sourceOrigins) {
    const hash = lookupOriginHash(origin, lockSources)
    if (hash !== undefined) {
      if (hash !== afterSha) {
        return hash
      }
      matchedHash = hash
    }
  }
  return matchedHash
}

function classifyRenderedFile(
  before: string | null,
  after: string,
  afterSha: string,
  priorFileSha: string | undefined,
  priorSourceSha: string | undefined,
): PlanChangeStatus | 'customized' {
  if (before === null) {
    return 'create'
  }
  if (before === after) {
    return 'unchanged'
  }
  if (!priorFileSha || sha256(before) !== priorFileSha) {
    return 'conflict'
  }
  if (priorSourceSha !== undefined && priorFileSha !== priorSourceSha) {
    return priorSourceSha === afterSha ? 'customized' : 'conflict'
  }
  return 'update'
}

function buildRenderedChanges(
  root: string,
  files: Map<string, string>,
  lockFiles: Record<string, { readonly sha256: string }>,
  lockSources: Record<string, Record<string, string>> | undefined,
): {
  changes: PlanChange[]
  next: Record<string, { readonly sha256: string }>
} {
  const precomputedHashes = renderedFileHashes(files)
  const sourceOrigins = renderedFileSources(files)
  const changes: PlanChange[] = []
  const next: Record<string, { readonly sha256: string }> = { ...lockFiles }
  for (const [file, after] of files) {
    const before = contents(root, file)
    const afterSha = fileSha256(precomputedHashes, file, after)
    const priorFileSha = Object.hasOwn(lockFiles, file)
      ? lockFiles[file]?.sha256
      : undefined
    const priorSourceSha = lookupPriorSourceHash(
      sourceOrigins?.get(file),
      lockSources,
      afterSha,
    )
    const transition = classifyRenderedFile(
      before,
      after,
      afterSha,
      priorFileSha,
      priorSourceSha,
    )
    if (transition === 'customized') {
      changes.push({
        file,
        before,
        after: before!,
        status: 'unchanged',
        readonly: false,
      })
      next[file] = { sha256: priorFileSha! }
      continue
    }
    const status = permissionStatus(root, file, transition, true)
    changes.push({
      file,
      before,
      after,
      status,
      readonly: true,
    })
    next[file] = { sha256: afterSha }
  }
  return { changes, next }
}

function buildManifestChanges(
  root: string,
  ids: readonly string[],
  presetDevDeps: Record<string, string>,
): PlanChange[] {
  if (ids.includes('repository/commands')) {
    return repositoryScripts(root, [...ids], {
      extraDevDependencies: presetDevDeps,
    }).map(change => ({
      ...change,
      status: changeStatus(change.before, change.after),
    }))
  }
  if (Object.keys(presetDevDeps).length === 0) {
    return []
  }
  const pkgChange = mergePinnedDevDependencies(root, presetDevDeps)
  return pkgChange
    ? [
        {
          ...pkgChange,
          status: changeStatus(pkgChange.before, pkgChange.after),
        },
      ]
    : []
}

function buildMetadataChanges(
  root: string,
  configBefore: string | null,
  nextConfig: Record<string, unknown>,
  lockBefore: string | null,
  sources: Record<string, Record<string, string>>,
  next: Record<string, { readonly sha256: string }>,
): PlanChange[] {
  const pairs = [
    [CONFIG, configBefore, json(nextConfig), false],
    [LOCK, lockBefore, json({ schemaVersion: 1, sources, files: next }), true],
  ] as const
  return pairs.map(([file, before, after, readonly]) => ({
    file,
    before,
    after,
    status: permissionStatus(root, file, changeStatus(before, after), readonly),
    ...(readonly ? { readonly: true } : {}),
  }))
}

export function plan(
  root: string,
  requested: readonly string[] = [],
  options: { presets?: readonly string[] } = {},
): PlanProposal {
  root = realpathSync(root)
  const { configBefore, lockBefore, config, lock } = readPlanState(root)
  const { presetIds, presetSnippets, presetDevDeps } = resolvePlanPresets(
    config,
    options.presets,
  )
  const ids = select([...config.snippets, ...presetSnippets, ...requested]).map(
    entry => entry.id,
  )
  validatePublishSnippets(root, ids)
  const repositoryContext = resolveRepositoryContext({
    ...config,
    snippets: ids,
  })
  const { files, sources } = render(ids, repositoryContext)
  const { changes, next } = buildRenderedChanges(
    root,
    files,
    lock.files,
    lock.sources,
  )
  changes.push(...buildManifestChanges(root, ids, presetDevDeps))
  const nextConfig = {
    ...config,
    snippets: ids,
    ...(presetIds.length > 0 ? { presets: presetIds } : {}),
  }
  changes.push(
    ...buildMetadataChanges(
      root,
      configBefore,
      nextConfig,
      lockBefore,
      sources,
      next,
    ),
  )
  return {
    schemaVersion: 1,
    root,
    snippets: ids,
    ...(presetIds.length > 0 ? { presets: presetIds } : {}),
    changes,
  }
}
export function apply(proposal: PlanProposal): string[] {
  if (proposal.changes.some(change => change.status === 'conflict')) {
    throw new Error(
      'Local edits conflict with generated files; move them aside or restore the recorded version before applying.',
    )
  }
  // Preflight the entire write set before creating any files.
  for (const change of proposal.changes) {
    if (contents(proposal.root, change.file) !== change.before) {
      throw new Error(`File changed since preview: ${change.file}`)
    }
  }
  const written: string[] = []
  for (const change of proposal.changes) {
    if (change.status === 'unchanged') {
      continue
    }
    atomicWrite(
      proposal.root,
      change.file,
      change.after,
      change.readonly ? 0o444 : undefined,
    )
    written.push(change.file)
  }
  return written
}
export function summary(proposal: PlanProposal) {
  return {
    ...proposal,
    changes: proposal.changes.map(change => ({
      file: change.file,
      status: change.status,
      sha256: sha256(change.after),
      bytes: Buffer.byteLength(change.after),
    })),
  }
}

function changeStatus(
  before: string | null,
  after: string,
): 'unchanged' | 'create' | 'update' {
  return before === after ? 'unchanged' : before === null ? 'create' : 'update'
}

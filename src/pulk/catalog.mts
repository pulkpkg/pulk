import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync, statSync } from 'node:fs'
import { contents, readJson, sha256 } from './files.mts'

export interface RenderedSourceOrigin {
  readonly group: string
  readonly keys: readonly string[]
}

export interface CatalogManifestEntry {
  readonly id: string
  readonly kind?: string | undefined
  readonly description?: string | undefined
  readonly source?: string | undefined
  readonly hook?: string | undefined
  readonly dependencies?: readonly string[] | undefined
  readonly files?: Readonly<Record<string, string>> | undefined
  readonly [key: string]: unknown
}

export interface CatalogManifest {
  readonly schemaVersion: number
  readonly entries: readonly CatalogManifestEntry[]
}

export interface CatalogLifecycleEntry {
  readonly status?: string | undefined
  readonly readiness?: string | undefined
  readonly [key: string]: unknown
}

export interface CatalogLifecycle {
  readonly entries: Readonly<Record<string, CatalogLifecycleEntry>>
}

export interface CatalogEntry extends CatalogManifestEntry {
  readonly status?: string | undefined
  readonly readiness?: string | undefined
  readonly files: Record<string, string>
}

export interface QualityContract {
  readonly id: string
  readonly entry: string
  readonly source: string
  readonly testTemplate: string
  readonly fixtures: unknown
}

export interface ContextAssetSpec {
  readonly target: string
  readonly source: string
  readonly [key: string]: unknown
}

export interface CatalogInventory {
  readonly contextAssets: {
    readonly universal: readonly ContextAssetSpec[]
    readonly profiles: Readonly<Record<string, readonly ContextAssetSpec[]>>
  }
}

export interface ContextAssetEntry extends ContextAssetSpec {
  readonly id: string
  readonly profile: string
  readonly kind: 'setting'
  readonly applicability: string
  readonly readOnly: true
}

export interface AgentAssetSpec {
  readonly id: string
  readonly source: string
  readonly files?: readonly string[] | undefined
  readonly dependencies?: readonly string[] | undefined
  readonly supportPaths?: readonly string[] | undefined
  readonly [key: string]: unknown
}

export interface AgentAssetManifest {
  readonly schemaVersion: number
  readonly assets: readonly AgentAssetSpec[]
}

export interface AgentAssetEntry extends AgentAssetSpec {
  readonly sourcePath: string
  readonly supportPaths: readonly string[]
  readonly supportFiles: readonly string[]
}

export interface RepositoryContextInput {
  readonly contexts: ReadonlyArray<{
    readonly path: string
    readonly profile: string
  }>
}

interface CatalogCache {
  readonly manifestMtime: number
  readonly lifecycleMtime: number
  readonly entries: readonly CatalogEntry[]
  readonly byId: Map<string, CatalogEntry>
}

const RENDERED_FILE_HASHES = new WeakMap<
  Map<string, string>,
  Map<string, string>
>()
const RENDERED_FILE_SOURCES = new WeakMap<
  Map<string, string>,
  Map<string, RenderedSourceOrigin[]>
>()
let catalogCache: CatalogCache | undefined
let contractsCache:
  | { readonly mtime: number; readonly byEntry: Map<string, QualityContract[]> }
  | undefined
let contextAssetsCache:
  | { readonly mtime: number; readonly entries: readonly ContextAssetEntry[] }
  | undefined
let agentAssetsCache:
  | { readonly mtime: number; readonly entries: readonly AgentAssetEntry[] }
  | undefined

export function renderedFileHashes(
  files: Map<string, string>,
): Map<string, string> | undefined {
  return RENDERED_FILE_HASHES.get(files)
}

export function renderedFileSources(
  files: Map<string, string>,
): Map<string, RenderedSourceOrigin[]> | undefined {
  return RENDERED_FILE_SOURCES.get(files)
}

function recordRenderedSource(
  files: Map<string, string>,
  target: string,
  origin: RenderedSourceOrigin,
): void {
  const map = RENDERED_FILE_SOURCES.get(files)
  if (!map) {
    return
  }
  const existing = map.get(target)
  if (existing) {
    existing.push(origin)
  } else {
    map.set(target, [origin])
  }
}

function getCachedCatalog(): CatalogCache {
  const manifestPath = path.join(ROOT, 'manifest.json')
  const lifecyclePath = path.join(ROOT, 'lifecycle.json')
  const manifestMtime = statSync(manifestPath).mtimeMs
  const lifecycleMtime = statSync(lifecyclePath).mtimeMs
  if (
    catalogCache &&
    catalogCache.manifestMtime === manifestMtime &&
    catalogCache.lifecycleMtime === lifecycleMtime
  ) {
    return catalogCache
  }
  const entries = mapCatalog(
    readJson(manifestPath) as CatalogManifest,
    readJson(lifecyclePath) as CatalogLifecycle,
  )
  const byId = new Map(entries.map(entry => [entry.id, entry]))
  catalogCache = { manifestMtime, lifecycleMtime, entries, byId }
  return catalogCache
}

function getCachedContractsByEntry(): Map<string, QualityContract[]> {
  const fixturesPath = path.join(
    SOURCE,
    'packages/check/repo/quality/fixtures.json',
  )
  const mtime = statSync(fixturesPath).mtimeMs
  if (contractsCache && contractsCache.mtime === mtime) {
    return contractsCache.byEntry
  }
  const contracts = readJson(fixturesPath) as QualityContract[]
  const byEntry = new Map<string, QualityContract[]>()
  for (const contract of contracts) {
    const list = byEntry.get(contract.entry)
    if (list) {
      list.push(contract)
    } else {
      byEntry.set(contract.entry, [contract])
    }
  }
  contractsCache = { mtime, byEntry }
  return byEntry
}

export function findSourceRoot(start: string): string {
  let directory = start
  while (true) {
    if (existsSync(path.join(directory, 'src/pulk/catalog/manifest.json'))) {
      return directory
    }
    const parent = path.dirname(directory)
    if (parent === directory) {
      throw new Error('Cannot locate Pulk catalog resources')
    }
    directory = parent
  }
}

export const SOURCE = findSourceRoot(
  path.dirname(fileURLToPath(import.meta.url)),
)
export const DISTRIBUTION =
  path.basename(SOURCE) === 'dist' ? SOURCE : path.join(SOURCE, 'dist')
const ROOT = path.join(SOURCE, 'src/pulk/catalog')
const CONFIG_SCHEMA_SOURCE =
  path.basename(SOURCE) === 'dist'
    ? 'config.schema.json'
    : 'src/pulk/config.schema.json'
export function configSchema(
  sourceRoot = SOURCE,
  schemaSource = CONFIG_SCHEMA_SOURCE,
): string {
  const text = contents(sourceRoot, schemaSource)
  if (text === null) {
    throw new Error('Missing Pulk config schema')
  }
  return text
}
function publicTarget(target: string): string {
  return target
    .replace(/^scripts\/pulk\/utilities\//, '.pulk/scripts/lib/')
    .replace(/^scripts\/pulk\//, '.pulk/scripts/')
    .replace(/^scripts\/utilities\//, '.pulk/scripts/lib/')
    .replace(/^\.config\/pulk\//, '.config/')
}
export function addContextFiles(
  files: Map<string, string>,
  sources: Record<string, Record<string, string>>,
  repositoryContext: RepositoryContextInput | undefined,
  readInventory: () => CatalogInventory | null = () =>
    JSON.parse(
      contents(SOURCE, 'src/pulk/catalog/inventory.json') ?? 'null',
    ) as CatalogInventory | null,
): void {
  if (!repositoryContext) {
    return
  }
  const inventory = readInventory()
  if (!inventory) {
    throw new Error('Missing catalog inventory')
  }
  const outputs: Array<{ contextPath: string; asset: ContextAssetSpec }> = []
  for (const asset of inventory.contextAssets.universal) {
    outputs.push({ contextPath: '.', asset })
  }
  for (const context of repositoryContext.contexts) {
    for (const asset of inventory.contextAssets.profiles[context.profile] ||
      []) {
      outputs.push({ contextPath: context.path, asset })
    }
  }
  const hashes: Record<string, string> = {}
  for (const { contextPath, asset } of outputs) {
    const target =
      contextPath === '.'
        ? asset.target
        : path.posix.join(contextPath, asset.target)
    const text = readCatalogSource(asset.source)
    if (text === null) {
      throw new Error(`Missing context asset source: ${asset.source}`)
    }
    if (files.has(target) && files.get(target) !== text) {
      throw new Error(`Conflicting context outputs: ${target}`)
    }
    files.set(target, text)
    const digest = sha256(text)
    const sourceKey = `${contextPath}:${asset.source}`
    hashes[sourceKey] = digest
    RENDERED_FILE_HASHES.get(files)?.set(target, digest)
    recordRenderedSource(files, target, {
      group: 'repository-context',
      keys: [sourceKey],
    })
  }
  if (Object.keys(hashes).length) {
    sources['repository-context'] = hashes
  }
}

export function mapCatalog(
  manifest: CatalogManifest,
  lifecycle: CatalogLifecycle,
  { status }: { status?: string } = {},
): CatalogEntry[] {
  if (manifest.schemaVersion !== 1) {
    throw new Error('Unsupported catalog version')
  }
  return manifest.entries
    .map(entry => ({
      ...entry,
      ...lifecycle.entries[entry.id],
      files: Object.fromEntries(
        Object.entries(entry.files || {}).map(([source, target]) => [
          source,
          publicTarget(target),
        ]),
      ),
    }))
    .filter(entry => !status || entry.status === status)
}
export function catalog({ status }: { status?: string } = {}): CatalogEntry[] {
  const { entries } = getCachedCatalog()
  return status
    ? entries.filter(entry => entry.status === status)
    : entries.slice()
}
export function contextAssets(): ContextAssetEntry[] {
  const inventoryPath = path.join(SOURCE, 'src/pulk/catalog/inventory.json')
  const mtime = statSync(inventoryPath).mtimeMs
  if (contextAssetsCache && contextAssetsCache.mtime === mtime) {
    return contextAssetsCache.entries.slice()
  }
  const inventory = readJson(inventoryPath) as CatalogInventory
  const entries: ContextAssetEntry[] = [
    ...inventory.contextAssets.universal.map((asset): ContextAssetEntry => ({
      id: `context/universal/${asset.target}`,
      profile: 'universal',
      kind: 'setting',
      applicability: 'Declared as a universal context setting',
      readOnly: true,
      ...asset,
    })),
    ...Object.entries(inventory.contextAssets.profiles).flatMap(
      ([profile, assets]) =>
        assets.map((asset): ContextAssetEntry => ({
          id: `context/${profile}/${asset.target}`,
          profile,
          kind: 'setting',
          applicability: `Declared for the ${profile} context profile`,
          readOnly: true,
          ...asset,
        })),
    ),
  ].toSorted((a, b) => a.id.localeCompare(b.id))
  contextAssetsCache = { mtime, entries }
  return entries.slice()
}
export function mapAgentAssets(
  manifest: AgentAssetManifest,
): AgentAssetEntry[] {
  if (manifest.schemaVersion !== 1) {
    throw new Error('Unsupported agent asset catalog version')
  }
  const byId = new Map(manifest.assets.map(asset => [asset.id, asset]))
  function supportFiles(
    asset: AgentAssetSpec,
    seen: Set<string> = new Set(),
  ): string[] {
    if (seen.has(asset.id)) {
      return []
    }
    seen.add(asset.id)
    return [
      ...(asset.files || []).map(file => `packages/ai/catalog/${file}`),
      ...(asset.dependencies || []).flatMap(id => {
        const dependency = byId.get(id)
        return dependency ? supportFiles(dependency, seen) : []
      }),
    ]
  }
  return manifest.assets
    .map(asset => ({
      ...asset,
      source: `packages/ai/catalog/${asset.source}`,
      sourcePath: `packages/ai/catalog/${asset.source}`,
      supportPaths: (asset.supportPaths || []).map(
        supportPath => `packages/ai/catalog/${supportPath}`,
      ),
      supportFiles: [...new Set(supportFiles(asset))].toSorted(),
    }))
    .toSorted((a, b) => a.id.localeCompare(b.id))
}
export function agentAssets(): AgentAssetEntry[] {
  const manifestPath = path.join(SOURCE, 'packages/ai/catalog/manifest.json')
  const mtime = statSync(manifestPath).mtimeMs
  if (agentAssetsCache && agentAssetsCache.mtime === mtime) {
    return agentAssetsCache.entries.slice()
  }
  const entries = mapAgentAssets(readJson(manifestPath) as AgentAssetManifest)
  agentAssetsCache = { mtime, entries }
  return entries.slice()
}
export function select(ids: readonly string[]): CatalogEntry[] {
  const { byId } = getCachedCatalog()
  const selected = new Map<string, CatalogEntry>()
  function add(id: string): void {
    if (selected.has(id)) {
      return
    }
    const entry = byId.get(id)
    if (!entry) {
      throw new Error(`Unknown snippet: ${id}`)
    }
    selected.set(id, entry)
    for (const dependency of entry.dependencies || []) {
      add(dependency)
    }
  }
  for (let i = 0, { length } = ids; i < length; i += 1) {
    add(ids[i]!)
  }
  return [...selected.values()].toSorted((a, b) => a.id.localeCompare(b.id))
}

function addContextFile(
  files: Map<string, string>,
  entries: ReadonlyArray<Record<string, unknown>>,
  repositoryContext: RepositoryContextInput | undefined,
): void {
  if (!entries.length && !repositoryContext?.contexts.length) {
    return
  }
  files.set(
    '.pulk/context.json',
    JSON.stringify(
      {
        schemaVersion: 2,
        ...(repositoryContext ? { repository: repositoryContext } : {}),
        entries,
      },
      null,
      2,
    ) + '\n',
  )
}

export function readCatalogSource(source: string): string | null {
  if (
    source.startsWith('packages/') ||
    source.startsWith('src/') ||
    source.startsWith('template/') ||
    source.startsWith('scripts/') ||
    source.startsWith('bundles/')
  ) {
    return contents(SOURCE, source) ?? contents(ROOT, source)
  }
  return contents(ROOT, source) ?? contents(SOURCE, source)
}

export function renderEntryFiles(
  entry: CatalogEntry,
  files: Map<string, string>,
  fileHashes: Map<string, string>,
  hashes: Record<string, string>,
): void {
  for (const [source, catalogTarget] of Object.entries(entry.files)) {
    const target = publicTarget(catalogTarget)
    const text = readCatalogSource(source)
    if (text === null) {
      throw new Error(`Missing catalog source: ${source}`)
    }
    if (files.has(target) && files.get(target) !== text) {
      throw new Error(`Conflicting snippet outputs: ${target}`)
    }
    files.set(target, text)
    const digest = sha256(text)
    hashes[source] = digest
    fileHashes.set(target, digest)
    recordRenderedSource(files, target, {
      group: entry.id,
      keys: [source],
    })
  }
}

function renderHookDispatcher(
  hooks: ReadonlyArray<{ readonly name: string; readonly text: string }>,
  files: Map<string, string>,
  sources: Record<string, Record<string, string>>,
): void {
  if (!hooks.length) {
    return
  }
  const runCheck = contents(SOURCE, 'packages/pasta/src/run-check.cjs') ?? ''
  const dispatcher =
    contents(SOURCE, 'packages/check/repo/git/hooks/dispatcher.cjs') ?? ''
  const dispatch =
    '// Copied by Pulk. Tailor these hooks in this project.\n' +
    runCheck +
    '\n' +
    hooks.map(h => h.text).join('\n') +
    '\n' +
    dispatcher.replace('PULK_HANDLERS', hooks.map(h => h.name).join(', '))
  files.set('.pulk/scripts/hooks/dispatch.cjs', dispatch)
  sources['hook-dispatcher'] = {
    'packages/check/repo/git/hooks/dispatcher.cjs': sha256(dispatcher),
  }
}

export function render(
  ids: readonly string[],
  repositoryContext?: RepositoryContextInput,
  {
    sourceRoot = SOURCE,
    schemaSource = CONFIG_SCHEMA_SOURCE,
  }: { sourceRoot?: string; schemaSource?: string } = {},
): {
  files: Map<string, string>
  sources: Record<string, Record<string, string>>
} {
  const files = new Map<string, string>()
  const fileHashes = new Map<string, string>()
  const fileSources = new Map<string, RenderedSourceOrigin[]>()
  RENDERED_FILE_HASHES.set(files, fileHashes)
  RENDERED_FILE_SOURCES.set(files, fileSources)
  const sources: Record<string, Record<string, string>> = {}
  const schema = contents(sourceRoot, schemaSource)
  if (schema !== null) {
    files.set('.pulk/config.schema.json', schema)
    const schemaHash = sha256(schema)
    fileHashes.set('.pulk/config.schema.json', schemaHash)
    fileSources.set('.pulk/config.schema.json', [
      {
        group: 'pulk-config-schema',
        keys: [
          schemaSource,
          'config.schema.json',
          'src/pulk/config.schema.json',
        ],
      },
    ])
    sources['pulk-config-schema'] = {
      [schemaSource]: schemaHash,
    }
  } else if (path.basename(sourceRoot) === 'dist') {
    throw new Error('Missing Pulk config schema')
  }
  const hooks: Array<{ name: string; text: string }> = []
  const contractsByEntry = getCachedContractsByEntry()
  const context: Array<Record<string, unknown>> = []
  for (const entry of select(ids)) {
    const hashes: Record<string, string> = {}
    renderEntryFiles(entry, files, fileHashes, hashes)
    if (entry.hook) {
      if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(entry.hook)) {
        throw new Error('Invalid hook name')
      }
      if (!entry.source) {
        throw new Error(`Missing hook source for ${entry.id}`)
      }
      const text = readCatalogSource(entry.source)
      if (text === null) {
        throw new Error(`Missing hook: ${entry.source}`)
      }
      hooks.push({ name: entry.hook, text })
      hashes[entry.source] = sha256(text)
    }
    const entryContracts = contractsByEntry.get(entry.id) || []
    for (const contract of entryContracts) {
      const source = contract.source.replace(/^catalog\//, '')
      const target = entry.files[source]
      if (!target) {
        throw new Error(`Missing consumer source for ${contract.id}`)
      }
      const testFile = `.pulk/tests/${contract.id}.test.mts`
      const relative = path.posix.relative(path.posix.dirname(testFile), target)
      const importPath = /^\.{1,2}\//.test(relative)
        ? relative
        : './' + relative
      files.set(
        testFile,
        contract.testTemplate.replace(
          "'PULK_SOURCE'",
          () =>
            "'" +
            importPath.replaceAll('\\', '\\\\').replaceAll("'", "\\'") +
            "'",
        ),
      )
      hashes['quality/' + contract.id] = sha256(
        JSON.stringify(contract.fixtures),
      )
    }
    context.push({
      id: entry.id,
      status: entry.status,
      readiness: entry.readiness,
      tests: entryContracts.map(c => `.pulk/tests/${c.id}.test.mts`),
      context:
        'Review the receiving runtime, module format, path roots, side effects and dependency closure. Active means retained, not universally compatible. Original source and notices are preserved.',
    })
    sources[entry.id] = hashes
  }
  addContextFiles(files, sources, repositoryContext)
  renderHookDispatcher(hooks, files, sources)
  addContextFile(files, context, repositoryContext)
  return { files, sources }
}

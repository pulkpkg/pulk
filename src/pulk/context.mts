import type { Dirent } from 'node:fs'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { select } from './catalog.mts'
import { parseConfig } from './config.mts'

export const PROFILE_LAYERS = Object.freeze({
  javascript: Object.freeze([] as readonly string[]),
  rust: Object.freeze(['rust', 'cargo'] as readonly string[]),
  cpp: Object.freeze(['cpp'] as readonly string[]),
  go: Object.freeze(['go'] as readonly string[]),
  wasm: Object.freeze([] as readonly string[]),
})

export type ProfileName = keyof typeof PROFILE_LAYERS

export const UNIVERSAL_LAYER = 'universal'

export interface DiscoveredContext {
  readonly path: string
  readonly profile: ProfileName
  readonly conditions: readonly string[]
}

export interface DiscoveredRepositoryContexts {
  readonly schemaVersion: 1
  readonly contexts: readonly DiscoveredContext[]
  readonly topology: {
    readonly shape: 'mono' | 'unknown' | 'solo'
    readonly workspaceRoots: readonly string[]
    readonly nestedRepositories: readonly string[]
    readonly multiRepository: 'nested-repositories-detected' | 'not-inferred'
  }
}

export interface ResolvedContext {
  readonly path: string
  readonly profile: ProfileName
  readonly conditions: readonly string[]
  readonly layers: readonly string[]
}

export interface ResolvedRepositoryContext {
  readonly schemaVersion: 1
  readonly universal: typeof UNIVERSAL_LAYER
  readonly snippets: readonly string[]
  readonly contexts: readonly ResolvedContext[]
}

interface PackageManifest {
  readonly packageManager?: unknown
  readonly workspaces?: unknown
}

function pathDepth(value: string): number {
  return value === '.' ? 0 : value.split('/').length
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

const IGNORED_DIRECTORIES = new Set([
  '.git',
  '.hg',
  '.svn',
  '.pulk',
  'build',
  'catalog',
  'coverage',
  'docs',
  'dist',
  'node_modules',
  'target',
  'template',
  'test',
  'tests',
  'upstream',
  'vendor',
])

function isMarkerFile(directory: string, entry: Dirent | undefined): boolean {
  if (!entry || entry.isDirectory()) {
    return false
  }
  if (entry.isFile()) {
    return true
  }
  try {
    return statSync(path.join(directory, entry.name)).isFile()
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false
    }
    throw error
  }
}

function hasAnyMarkerFile(
  directory: string,
  entryMap: Map<string, Dirent>,
  names: readonly string[],
): boolean {
  return names.some(name => isMarkerFile(directory, entryMap.get(name)))
}

function hasGitMarkerEntry(
  directory: string,
  entryMap: Map<string, Dirent>,
): boolean {
  const entry = entryMap.get('.git')
  if (!entry) {
    return false
  }
  if (entry.isFile() || entry.isDirectory()) {
    return true
  }
  try {
    statSync(path.join(directory, '.git'))
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return false
    }
    throw error
  }
}

function readPackageManifest(directory: string): PackageManifest | undefined {
  const packagePath = path.join(directory, 'package.json')
  try {
    return JSON.parse(readFileSync(packagePath, 'utf8')) as PackageManifest
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return undefined
    }
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Cannot inspect ${packagePath}: ${message}`)
  }
}

function packageUsesNpm(
  directory: string,
  entryMap: Map<string, Dirent>,
  manifest: PackageManifest | undefined,
): boolean {
  if (!manifest) {
    return false
  }
  if (typeof manifest.packageManager === 'string') {
    return manifest.packageManager.startsWith('npm@')
  }
  return hasAnyMarkerFile(directory, entryMap, [
    'package-lock.json',
    'npm-shrinkwrap.json',
  ])
}

function detectProfiles(
  directory: string,
  entryMap: Map<string, Dirent>,
): {
  profiles: Array<{ profile: ProfileName; conditions: string[] }>
  packageManifest: PackageManifest | undefined
  rustRoot: boolean
} {
  const packageRoot = isMarkerFile(directory, entryMap.get('package.json'))
  const rustRoot = isMarkerFile(directory, entryMap.get('Cargo.toml'))
  const packageManifest = packageRoot
    ? readPackageManifest(directory)
    : undefined
  const profiles: Array<{ profile: ProfileName; conditions: string[] }> = []
  if (packageRoot) {
    profiles.push({
      profile: 'javascript',
      conditions: packageUsesNpm(directory, entryMap, packageManifest)
        ? ['npm']
        : [],
    })
  }
  if (rustRoot) {
    profiles.push({ profile: 'rust', conditions: [] })
  }
  if (isMarkerFile(directory, entryMap.get('go.mod'))) {
    profiles.push({ profile: 'go', conditions: [] })
  }
  if (
    hasAnyMarkerFile(directory, entryMap, ['CMakeLists.txt', 'meson.build'])
  ) {
    profiles.push({ profile: 'cpp', conditions: [] })
  }
  return { profiles, packageManifest, rustRoot }
}

function isWorkspaceRoot(
  directory: string,
  entryMap: Map<string, Dirent>,
  packageManifest: PackageManifest | undefined,
  rustRoot: boolean,
): boolean {
  if (
    hasAnyMarkerFile(directory, entryMap, [
      'go.work',
      'pnpm-workspace.yaml',
      'lerna.json',
    ])
  ) {
    return true
  }
  if (packageManifest?.workspaces) {
    return true
  }
  if (!rustRoot) {
    return false
  }
  const cargo = readFileSync(path.join(directory, 'Cargo.toml'), 'utf8')
  return /^\[workspace\]\s*$/m.test(cargo)
}

export function discoverRepositoryContexts(
  root: string,
): DiscoveredRepositoryContexts {
  const contexts: DiscoveredContext[] = []
  const workspaceRoots: string[] = []
  const nestedRepositories: string[] = []

  function visit(directory: string, relative: string): void {
    const entries = readdirSync(directory, { withFileTypes: true })
    const entryMap = new Map<string, Dirent>()
    for (const entry of entries) {
      entryMap.set(entry.name, entry)
    }

    if (relative && hasGitMarkerEntry(directory, entryMap)) {
      nestedRepositories.push(relative)
      return
    }

    const { profiles, packageManifest, rustRoot } = detectProfiles(
      directory,
      entryMap,
    )
    if (profiles.length) {
      const contextPath = relative || '.'
      contexts.push(
        ...profiles.map(({ profile, conditions }) => ({
          path: contextPath,
          profile,
          conditions,
        })),
      )
    }

    if (isWorkspaceRoot(directory, entryMap, packageManifest, rustRoot)) {
      workspaceRoots.push(relative || '.')
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || IGNORED_DIRECTORIES.has(entry.name)) {
        continue
      }
      visit(
        path.join(directory, entry.name),
        relative ? `${relative}/${entry.name}` : entry.name,
      )
    }
  }

  visit(root, '')
  const sortedContexts = contexts.toSorted(
    (left, right) =>
      pathDepth(left.path) - pathDepth(right.path) ||
      compare(left.path, right.path) ||
      compare(left.profile, right.profile),
  )

  return {
    schemaVersion: 1,
    contexts: sortedContexts,
    topology: {
      shape:
        workspaceRoots.length && !nestedRepositories.length
          ? 'mono'
          : nestedRepositories.length ||
              new Set(contexts.map(context => context.path)).size > 1
            ? 'unknown'
            : 'solo',
      workspaceRoots: [...new Set(workspaceRoots)].toSorted(compare),
      nestedRepositories: nestedRepositories.toSorted(compare),
      multiRepository: nestedRepositories.length
        ? 'nested-repositories-detected'
        : 'not-inferred',
    },
  }
}

export function resolveRepositoryContext(
  value: unknown,
): ResolvedRepositoryContext {
  const config = parseConfig(value)
  const contexts = config.contexts
    .map(context => {
      const profile = context.profile as ProfileName
      const rawConditions = Array.isArray(context.conditions)
        ? (context.conditions as string[])
        : []
      const conditions = [...rawConditions].toSorted(compare)
      return {
        path: context.path,
        profile,
        conditions,
        layers: [UNIVERSAL_LAYER, ...PROFILE_LAYERS[profile], ...conditions],
      }
    })
    .toSorted(
      (left, right) =>
        pathDepth(left.path) - pathDepth(right.path) ||
        compare(left.path, right.path) ||
        compare(left.profile, right.profile),
    )

  const snippetIds = Array.isArray(config.snippets)
    ? (config.snippets as string[])
    : []

  return {
    schemaVersion: 1,
    universal: UNIVERSAL_LAYER,
    snippets: select(snippetIds).map(entry => entry.id),
    contexts,
  }
}

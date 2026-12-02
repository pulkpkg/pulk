import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { sharedLocalSharePath } from './util.mts'
import { normalizePath } from './normalize.mts'

const pathOverrides = new Map<string, string | undefined>()

export function setPath(key: string, value: string | undefined): void {
  pathOverrides.set(key, value)
}

export function clearPath(key: string): void {
  pathOverrides.delete(key)
}

function getPathValue(key: string, fallback: () => string): string {
  return pathOverrides.has(key) ? pathOverrides.get(key)! : fallback()
}

export function getEnvValue(key: string): string | undefined {
  return process.env[key]
}

export function findPackageJson(from: string | URL = import.meta.url): string {
  const entry =
    typeof from === 'string'
      ? from.startsWith('file:')
        ? fileURLToPath(from)
        : path.resolve(from)
      : fileURLToPath(from)
  let directory = path.dirname(entry)
  const root = path.parse(directory).root
  while (directory !== root) {
    const candidate = path.join(directory, 'package.json')
    if (existsSync(candidate)) {
      return candidate
    }
    directory = path.dirname(directory)
  }
  throw new Error(`No package.json ancestor found for ${entry}`)
}

export function getOsTmpDir(): string {
  return getPathValue('tmpdir', () => os.tmpdir())
}

export function getUserHomeDir(): string {
  const home = process.env['HOME'] ?? process.env['USERPROFILE']
  if (home) {
    return home
  }
  try {
    const osHome = os.homedir()
    if (osHome) {
      return osHome
    }
  } catch {}
  return getOsTmpDir()
}

export function getPulkHomePath(): string {
  return getPathValue('socket-user-dir', () =>
    normalizePath(
      process.env['PULK_HOME'] || path.join(getUserHomeDir(), '.pulk'),
    ),
  )
}

export function getPulkAppDir(appName: string): string {
  return normalizePath(path.join(getPulkHomePath(), `_${appName}`))
}

export function getPulkAppStateDir(appName: string): string {
  return normalizePath(path.join(getPulkStateDir(), appName))
}

export function getPulkDir(): string {
  return getPathValue('socket-tool-cache-dir', () => getPulkAppDir('pulk'))
}

export function getPulkRepoClonesDir(): string {
  return normalizePath(path.join(getPulkDir(), 'repo-clones'))
}

export function getPulkDlxDir(): string {
  return normalizePath(path.join(getPulkHomePath(), '_dlx'))
}

export function getPulkRackToolDir(options: {
  tool: string
  version: string
}): string {
  return normalizePath(
    path.join(getPulkDir(), 'rack', options.tool, options.version),
  )
}

export function getPulkStateDbPath(appName: string): string {
  return normalizePath(path.join(getPulkStateDir(), `${appName}.sqlite`))
}

function getPulkStateDir(): string {
  return normalizePath(
    getPathValue('socket-state-dir', () =>
      normalizePath(
        process.env['PULK_STATE_DIR'] ||
          path.join(getPulkHomePath(), '_state'),
      ),
    ),
  )
}

export function repoRootFromDirectory(directory: string): string | undefined {
  let cur = directory
  const root = path.parse(cur).root
  while (cur && cur !== root) {
    if (
      existsSync(path.join(cur, 'package.json')) ||
      existsSync(path.join(cur, 'src/pulk/catalog/manifest.json'))
    ) {
      return cur
    }
    const parent = path.dirname(cur)
    if (parent === cur) {
      break
    }
    cur = parent
  }
  return undefined
}

export function resolveRepoRoot(): string {
  let directories: string[]
  if (typeof process.versions['perry'] === 'string') {
    // oxlint-disable-next-line pulk/no-process-cwd-in-scripts-hooks -- This defines REPO_ROOT from native runtime anchors.
    const cwd = process.cwd()
    directories = [path.dirname(path.resolve(cwd, process.execPath)), cwd]
  } else {
    directories = [path.dirname(fileURLToPath(import.meta.url))]
  }
  for (let i = 0, { length } = directories; i < length; i += 1) {
    const directory = directories[i]!
    const root = repoRootFromDirectory(directory)
    if (root) {
      return root
    }
  }
  throw new Error(
    `Could not resolve repo root. Where: ${directories.join(', ')}. ` +
      'Saw no package.json ancestor; wanted the runtime repository. ' +
      'Fix: restore the repository checkout for this runtime.',
  )
}

export const REPO_ROOT = resolveRepoRoot()
export const TOOL_CACHE_DIR = path.join(REPO_ROOT, '.cache')
export const PULK_CACHE_DIR = path.join(TOOL_CACHE_DIR, 'pulk')
export const PULK_REPORTS_DIR = path.join(PULK_CACHE_DIR, 'reports')
export const CLAUDE_HOME = path.join(os.homedir(), '.claude')
export const CLAUDE_ACCOUNT_CONFIG = path.join(os.homedir(), '.claude.json')
export const XDG_DATA_HOME = sharedLocalSharePath(os.homedir())
export const OPENCODE_HOME = path.join(XDG_DATA_HOME, 'opencode')

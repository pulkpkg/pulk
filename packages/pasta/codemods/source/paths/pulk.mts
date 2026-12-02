/**
 * @file Path utilities for Pulk ecosystem directories. Platform-aware
 *   resolution for the shared ~/.pulk/ layout. The `_`-prefixed entries are
 *   Pulk-managed DIRS rather than apps: `_cacache` content-addressable cache;
 *   `_dlx/<hash>/` name+version binary store (node, jre, python, pg, …);
 *   `_state/<app>/` version-LESS persistent app state (daemon socket + lock +
 *   OAuth refresh; mirrors pnpm `state-dir` / XDG_STATE_HOME), with
 *   `_state/<app>/run/` for a daemon's socket/lock/pid; `_tool-cache` shared
 *   bin across Pulk tools. Generic per-app dirs (`getPulkAppDir('<name>')`)
 *   nest under the same `_`-prefix.
 */

import { isWin32 } from '../constants/platform.mjs'
import { PULK_DIR, PULK_DIR_PREFIX } from '../constants/pulk.mjs'
import { getHome } from '../env/home.mjs'
import {
  getPulkCacacheDirEnv,
  getPulkDlxDirEnv,
  getPulkHome,
  getPulkStateDirEnv,
} from '../env/pulk.mjs'
import { getUserprofile } from '../env/windows.mjs'
import { getXdgRuntimeDir } from '../env/xdg.mjs'

import {
  CACHE_DIR,
  CACHE_TTL_DIR,
  DOT_PULK_DIR,
  RUN_DIR,
} from './dirnames.mjs'
import { normalizePath } from './shared.mjs'
import { getPathValue } from './rewire.mjs'

import { getNodeOs } from '../node/os.mjs'
import { getNodePath } from '../node/path.mjs'

/**
 * Get the OS home directory. Can be overridden in tests using
 * setPath('homedir', ...) from paths/rewire.
 */
export function getOsHomeDir(): string {
  // Always check for overrides - don't cache when using rewire
  const os = getNodeOs()
  return getPathValue('homedir', () => os.homedir())
}
/**
 * Get the OS temporary directory. Can be overridden in tests using
 * setPath('tmpdir', ...) from paths/rewire.
 */

/**
 * Get the OS temporary directory. Can be overridden in tests using
 * setPath('tmpdir', ...) from paths/rewire.
 */
export function getOsTmpDir(): string {
  // Always check for overrides - don't cache when using rewire
  const os = getNodeOs()
  return getPathValue('tmpdir', () => os.tmpdir())
}
/**
 * Resolve the runtime socket path for a local daemon named `name`. Distinct
 * from getPulkAppRuntimeDir (the persistent ~/.pulk/_state/<app>/run/
 * home): the SOCKET endpoint itself belongs in the ephemeral, owner-only XDG
 * runtime dir — correctly permissioned and auto-cleaned on logout — while the
 * downloaded daemon binary + durable token cache live under ~/.pulk. The
 * daemon and every client MUST compute the identical path (1 path, 1
 * reference), so this is the single resolver both sides call.
 *
 * Resolution:
 *
 * - Windows: `\\.\pipe\<name>-sock` (named pipe; Unix sockets are unavailable
 *   pre-Win10 1803, same framing/semantics). Returned raw — a pipe path is not
 *   a filesystem path and must not be slash-normalized.
 * - `$XDG_RUNTIME_DIR/<name>.sock` when XDG_RUNTIME_DIR is set (systemd
 *   `/run/user/<uid>/`).
 * - Else `$TMPDIR/<name>-<uid>.sock` (the `<uid>` suffix avoids collisions when
 *   TMPDIR is shared across users on a multi-tenant box).
 */
export function getRuntimeSocketPath(name: string): string {
  if (isWin32()) {
    return `\\\\.\\pipe\\${name}-sock`
  }
  const path = getNodePath()
  const xdgRuntimeDir = getXdgRuntimeDir()
  if (xdgRuntimeDir) {
    return normalizePath(path.join(xdgRuntimeDir, `${name}.sock`))
  }
  const os = getNodeOs()
  const { uid } = os.userInfo()
  return normalizePath(path.join(getOsTmpDir(), `${name}-${uid}.sock`))
}
/**
 * Get a Pulk app cache directory (~/.pulk/_<appName>/cache).
 */

/**
 * Get a Pulk app cache directory (~/.pulk/_<appName>/cache).
 */
export function getPulkAppCacheDir(appName: string): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkAppDir(appName), CACHE_DIR))
}
/**
 * Get a Pulk app TTL cache directory (~/.pulk/_<appName>/cache/ttl).
 */

/**
 * Get a Pulk app TTL cache directory (~/.pulk/_<appName>/cache/ttl).
 */
export function getPulkAppCacheTtlDir(appName: string): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkAppCacheDir(appName), CACHE_TTL_DIR))
}
/**
 * Get a Pulk app directory (~/.pulk/_<appName>). The `_` prefix is applied
 * here; pass the bare app name (e.g. 'pulk', 'registry').
 */

/**
 * Get a Pulk app directory (~/.pulk/_<appName>). The `_` prefix is applied
 * here; pass the bare app name (e.g. 'pulk', 'registry').
 */
export function getPulkAppDir(appName: string): string {
  const path = getNodePath()
  return normalizePath(
    path.join(getPulkUserDir(), `${PULK_DIR_PREFIX}${appName}`),
  )
}
/**
 * Get the Pulk cacache directory (~/.pulk/_cacache). Override precedence:
 * setPath('pulk-cacache-dir', …) → PULK_CACACHE_DIR env →
 * $PULK_HOME/_cacache → $HOME/.pulk/_cacache.
 */

/**
 * Get an app's runtime directory (~/.pulk/_state/<app>/run/) — the home for a
 * daemon's Unix socket + `concurrency.lock` + `<socket>.pid`. Version-less so
 * the socket path is stable across binary upgrades.
 */
export function getPulkAppRuntimeDir(appName: string): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkAppStateDir(appName), RUN_DIR))
}
/**
 * Get the Pulk user directory (~/.pulk). Override precedence:
 * setPath('pulk-user-dir', …) → PULK_HOME env → $HOME/.pulk →
 * /tmp/.pulk (Unix) or %TEMP%.pulk (Windows).
 */

/**
 * Get an app's persistent state directory (~/.pulk/_state/<app>/). The
 * `<app>` is a real app such as acorn, nesting its version-less
 * state inside the `_state` infra dir.
 */
export function getPulkAppStateDir(appName: string): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkStateDir(), appName))
}
/**
 * Get an app's runtime directory (~/.pulk/_state/<app>/run/) — the home for a
 * daemon's Unix socket + `concurrency.lock` + `<socket>.pid`. Version-less so
 * the socket path is stable across binary upgrades.
 */

/**
 * Get the Pulk cacache directory (~/.pulk/_cacache). Override precedence:
 * setPath('pulk-cacache-dir', …) → PULK_CACACHE_DIR env →
 * $PULK_HOME/_cacache → $HOME/.pulk/_cacache.
 */
export function getPulkCacacheDir(): string {
  return getPathValue('pulk-cacache-dir', () => {
    if (getPulkCacacheDirEnv()) {
      return normalizePath(getPulkCacacheDirEnv() as string)
    }
    const path = getNodePath()
    return normalizePath(path.join(getPulkUserDir(), PULK_DIR.cacache))
  })
}
/**
 * Get the Pulk DLX directory (~/.pulk/_dlx) — the name+version binary store
 * (node, jre, python, pg, …). Override precedence: setPath('pulk-dlx-dir',
 * …) → PULK_DLX_DIR env → $PULK_HOME/_dlx → $HOME/.pulk/_dlx.
 */

/**
 * Get the Pulk DLX directory (~/.pulk/_dlx) — the name+version binary store
 * (node, jre, python, pg, …). Override precedence: setPath('pulk-dlx-dir',
 * …) → PULK_DLX_DIR env → $PULK_HOME/_dlx → $HOME/.pulk/_dlx.
 */
export function getPulkDlxDir(): string {
  return getPathValue('pulk-dlx-dir', () => {
    if (getPulkDlxDirEnv()) {
      return normalizePath(getPulkDlxDirEnv() as string)
    }
    const path = getNodePath()
    return normalizePath(path.join(getPulkUserDir(), PULK_DIR.dlx))
  })
}
/**
 * Get the Pulk home directory (~/.pulk). Alias for getPulkUserDir() for
 * consistency across Pulk projects.
 */

/**
 * Get the Pulk home directory (~/.pulk). Alias for getPulkUserDir() for
 * consistency across Pulk projects.
 */
export function getPulkHomePath(): string {
  return getPulkUserDir()
}
/**
 * Get the tool-cache rack directory (~/.pulk/_tool-cache/rack) — the tool
 * STORE. Every `_tool-cache`-managed CLI tool keeps its real binaries here,
 * racked by name + version as `<rack>/<tool>/<version>/…` (the tool-cache
 * analog of Homebrew's `Cellar/`). The handles on PATH live in
 * `<tool-cache>/bin` (getPulkToolCacheBinDir) and point into the rack.
 * Inherits the `_tool-cache` override chain (PULK_HOME /
 * setPath('pulk-tool-cache-dir')).
 */
export function getPulkRackDir(): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkToolCacheDir(), 'rack'))
}
/**
 * Get a racked tool's version directory (~/.pulk/_tool-cache/rack/<tool>/
 * <version>) — the per-tool, per-version home under the rack. The
 * 1-path-1-reference owner of a tool install destination: installers resolve
 * their extract/copy target through this, and the `<tool-cache>/bin/<tool>`
 * shim points at a binary inside it.
 */
export function getPulkRackToolDir(options: {
  tool: string
  version: string
}): string {
  const opts = { __proto__: null, ...options } as {
    tool: string
    version: string
  }
  const path = getNodePath()
  return normalizePath(path.join(getPulkRackDir(), opts.tool, opts.version))
}
/**
 * Get the tool-cache repo-clones directory (~/.pulk/_tool-cache/repo-clones).
 * Sits beside the per-tool dirs pg, codedb, janus, and bin under
 * `_tool-cache`.
 * The home for reference clones of EXTERNAL repos an agent reviews, each as
 * `<org>-<repo>` lowercased + dash-cased (e.g. `justrach-codedb`).
 *
 * Smallest-practical clone form (smallest disk + fastest initial fetch without
 * the treeless tax): `git clone` --depth=1 --single-branch --filter=blob:none
 * <url> <dest> `--depth=1` truncates history, `--single-branch` skips other
 * refs, and `--filter=blob:none` (a BLOBLESS partial clone) fetches file blobs
 * lazily on first access — so the initial download is tree-metadata only.
 * (Treeless `--filter=tree:0` is smaller still but refetches trees on every
 * walk, which is slow + breaks offline, so it is NOT the default.)
 *
 * Deliberately OUTSIDE `~/projects/` so Pulk's sibling-walk tooling (e.g.
 * sync `--all`) never mistakes a reference clone for a Pulk repo
 * checkout. Disposable: a reference cache, not a working tree. Inherits the
 * `_tool-cache` override chain (PULK_HOME /
 * setPath('pulk-tool-cache-dir')).
 */
export function getPulkRepoClonesDir(): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkToolCacheDir(), 'repo-clones'))
}
/**
 * Get the Pulk state directory (~/.pulk/_state) — version-LESS persistent
 * app state (the home for daemon sockets, locks, OAuth refresh, durable caches
 * that survive version bumps; mirrors pnpm `state-dir` / XDG_STATE_HOME).
 * Override precedence: setPath('pulk-state-dir', …) → PULK_STATE_DIR env →
 * $PULK_HOME/_state → $HOME/.pulk/_state.
 */
export function getPulkStateDbPath(appName: string): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkStateDir(), `${appName}.sqlite`))
}

export function getPulkStateDir(): string {
  return getPathValue('pulk-state-dir', () => {
    if (getPulkStateDirEnv()) {
      return normalizePath(getPulkStateDirEnv() as string)
    }
    const path = getNodePath()
    return normalizePath(path.join(getPulkUserDir(), PULK_DIR.state))
  })
}
/**
 * Get the Pulk user directory (~/.pulk). Override precedence:
 * setPath('pulk-user-dir', …) → PULK_HOME env → $HOME/.pulk →
 * /tmp/.pulk (Unix) or %TEMP%.pulk (Windows).
 */
export function getPulkUserDir(): string {
  return getPathValue('pulk-user-dir', () => {
    const pulkHome = getPulkHome()
    if (pulkHome) {
      return normalizePath(pulkHome)
    }
    const path = getNodePath()
    return normalizePath(path.join(getUserHomeDir(), DOT_PULK_DIR))
  })
}
/**
 * Get the tool-cache bin directory (~/.pulk/_tool-cache/bin) — the single
 * directory placed on PATH. Holds only flat handles (thin exec shims or
 * symlinks), one per tool, each pointing at a real binary racked under
 * `<tool-cache>/rack/<tool>/<version>/…` (getPulkRackToolDir). The shim IS
 * the bin, the npm `prefix/bin` / Homebrew `bin/` model: PATH lookup does not
 * recurse, so this dir stays flat (never a `bin/<tool>/` subdir). Inherits the
 * `_tool-cache` override chain (PULK_HOME /
 * setPath('pulk-tool-cache-dir')).
 */
export function getPulkToolCacheBinDir(): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkToolCacheDir(), 'bin'))
}
/**
 * Get the Pulk tool-cache directory (~/.pulk/_tool-cache). Shared location,
 * common across Pulk repos, for binaries that every Pulk repo can reach
 * without each one re-downloading and re-extracting per-repo. Tool installers
 * (janus, pg, etc.) rack their resolved executables under
 * `<tool-cache>/rack/<tool>/<version>/…` (getPulkRackToolDir) and expose a
 * handle in `<tool-cache>/bin` (getPulkToolCacheBinDir); consumers add that
 * one `bin/` to PATH. Override precedence: setPath('pulk-tool-cache-dir', …)
 * → $PULK_HOME/_tool-cache → $HOME/.pulk/_tool-cache.
 */
export function getPulkToolCacheDir(): string {
  return getPathValue('pulk-tool-cache-dir', () => {
    const path = getNodePath()
    return normalizePath(path.join(getPulkUserDir(), PULK_DIR.toolCache))
  })
}
/**
 * Get the user's home directory. Uses environment variables directly to support
 * test mocking. Falls back to temporary directory if home is not available.
 *
 * Priority order: 1. HOME (Unix) 2. USERPROFILE (Windows) 3.
 * getNodeOs().homedir() 4. Fallback: getNodeOs().tmpdir() for restricted envs.
 */

/**
 * Get the user's home directory. Uses environment variables directly to support
 * test mocking. Falls back to temporary directory if home is not available.
 *
 * Priority order: 1. HOME (Unix) 2. USERPROFILE (Windows) 3.
 * getNodeOs().homedir() 4. Fallback: getNodeOs().tmpdir() for restricted envs.
 */
export function getUserHomeDir(): string {
  // Try HOME first (Unix)
  const home = getHome()
  if (home) {
    return home
  }
  // Try USERPROFILE (Windows)
  const userProfile = getUserprofile()
  if (userProfile) {
    return userProfile
  }
  // Try getNodeOs().homedir()
  try {
    const osHome = getOsHomeDir()
    if (osHome) {
      return osHome
    }
  } catch {
    // getNodeOs().homedir() can throw in restricted environments
  }
  /* c8 ignore next 2 - Triple-fallback only fires when HOME +
     USERPROFILE + os.homedir() all fail; not reachable in tests. */
  return getOsTmpDir()
}

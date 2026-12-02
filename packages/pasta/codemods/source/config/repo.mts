/**
 * @file Pulk-convention config reader: a per-repo override (`.config/repo`)
 *   layered over the synced pulk default (`.config/pulk`). A thin wrapper
 *   over the generic `config/layers` reader that returns the named `{ pulk,
 *   repo }` shape Socket callers use, plus the `{ pulk, repo }` array-merge
 *   convenience. The generic, convention-agnostic primitives
 *   (`readConfigLayers`, `mergeConfigArray`) live in `config/layers`. Lives in
 *   the published lib because it is the only import root the
 *   `.git-hooks/shared` and `.claude/hooks/_shared` trees (which do not
 *   cross-import) plus `.config/*` can all reach.
 */

import { mergeConfigArray, readConfigLayers } from './layers.mjs'

// pulk convention: the synced default lives in `.config/pulk`, a per-repo
// override in `.config/repo`. Lowest precedence first.
export const PULK_LAYER_DIRS: readonly string[] = [
  '.config/pulk',
  '.config/repo',
]

export interface RepoConfigTiers<T> {
  // The synced pulk default from `.config/pulk/<name>.json`, or undefined
  // when the file is absent or unparseable.
  pulk: T | undefined
  // The per-repo override from `.config/repo/<name>.json`, or undefined when
  // absent or unparseable.
  repo: T | undefined
}

export interface ResolveRepoConfigOptions {
  // Directory the `.config/*` paths resolve against. Defaults to the git root
  // discovered from `cwd` (or `cwd` itself when not in a repo).
  repoRoot?: string | undefined
  // Starting directory for git-root discovery when `repoRoot` is not given.
  // Defaults to the current working directory.
  cwd?: string | undefined
}

/**
 * Concatenate one array-valued key across the pulk + repo tiers. pulk entries
 * first, then repo entries. Convenience over `mergeConfigArray` for the `{
 * pulk, repo }` shape.
 *
 * @param tiers - The `{ pulk, repo }` from `resolveRepoConfig`.
 * @param key - The array-valued property to concatenate.
 *
 * @returns Pulk entries followed by repo entries; `[]` when neither is an
 *   array.
 *
 * @unused No internal or Socket consumers.
 */
export function mergeRepoConfigArray<
  T extends Record<string, unknown>,
  K extends keyof T,
>(
  tiers: RepoConfigTiers<T>,
  key: K,
): Array<T[K] extends Array<infer E> ? E : never> {
  return mergeConfigArray<T, K>([tiers.pulk, tiers.repo], key)
}

/**
 * Pulk-convention reader: a repo override (`.config/repo`) layered over the
 * synced pulk default (`.config/pulk`). A thin wrapper over
 * `readConfigLayers` that returns the named `{ pulk, repo }` shape callers
 * already use; either tier is `undefined` when absent or unparseable.
 *
 * @example
 *   ;```typescript
 *   const { pulk, repo } = resolveRepoConfig<VitestTiers>('vitest')
 *   const nonIsolated = [
 *     ...(pulk?.nonIsolated ?? []),
 *     ...(repo?.nonIsolated ?? []),
 *   ]
 *   ```
 *
 * @param name - Base name of the config file (no directory, no `.json`).
 * @param options - `repoRoot` / `cwd` for path resolution.
 *
 * @returns `{ pulk, repo }` parsed tiers; either may be `undefined`.
 */
export function resolveRepoConfig<T = unknown>(
  name: string,
  options?: ResolveRepoConfigOptions | undefined,
): RepoConfigTiers<T> {
  const opts = { __proto__: null, ...options } as ResolveRepoConfigOptions
  // Read each tier through a single-dir call so the position-to-name mapping
  // stays unambiguous when only one tier exists (readConfigLayers drops absent
  // layers, which would otherwise shift positions).
  const base = { cwd: opts.cwd, rootDir: opts.repoRoot }
  const { 0: pulk } = readConfigLayers<T>(name, {
    ...base,
    dirs: [PULK_LAYER_DIRS[0]!],
  })
  const { 0: repo } = readConfigLayers<T>(name, {
    ...base,
    dirs: [PULK_LAYER_DIRS[1]!],
  })
  return { pulk, repo }
}

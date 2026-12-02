import {
  sharedConfigPulkOxlintPluginMjsPath,
  sharedConfigPulkOxlintPluginPath,
} from '../paths/util.mts'
/**
 * @file Shared assertion that the pulk `pulk/` oxlint plugin actually LOADS
 *   and registers every rule. If `oxlint-plugin/index.mts` throws on import (a
 *   bad transitive import, a missing dep, a renamed export) oxlint disables
 *   every `pulk/` rule and STILL exits 0 — a green lint with no rules
 *   running. The originating incidents: a rule importing `regjsparser` that
 *   wasn't installed, and a `lib/` helper with a bad import; both left the
 *   whole plugin dead while `pnpm run lint` passed vacuously. Two consumers
 *   share this so the writer (the `oxlint-plugin-loads` check) and the gate
 *   (`lint.mts`, which runs oxlint and must not trust a vacuous pass) can't
 *   disagree (1 path, 1 reference). The function is pure-ish — it imports the
 *   plugin and returns a structured verdict; the caller logs. Mirrors
 *   `lib/coverage-badge.mts` (one helper, a writer + a check).
 */

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { errorMessage } from '../errors/message.mts'

import type { Dirent } from 'node:fs'

export interface PluginLoadResult {
  // 'ok' — loads + rule count matches. 'no-plugin' — scaffolding-only repo,
  // nothing to verify, not a failure. 'load-threw' — import threw (dead
  // plugin). 'empty' — loaded but registered 0 rules. 'count-mismatch' — a rule
  // dir exists but isn't wired into the index registry.
  readonly status:
    | 'ok'
    | 'no-plugin'
    | 'load-threw'
    | 'empty'
    | 'count-mismatch'
  readonly expected: number
  readonly registered: number
  // The import error message when status is 'load-threw'.
  readonly error: string | undefined
}

// Count the rules: each is a dir under `pulk/` holding an index.mts (mirrors
// .claude/hooks/pulk/<name>/). lib helpers + _shared/ are not rule dirs.
export function countRuleDirs(dir: string): number {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return 0
  }
  let count = 0
  for (let i = 0, { length } = entries; i < length; i += 1) {
    const d = entries[i]!
    if (
      d.isDirectory() &&
      d.name !== 'shared' &&
      !d.name.startsWith('_') &&
      existsSync(path.join(dir, d.name, 'index.mts'))
    ) {
      count += 1
    }
  }
  return count
}

// Import a plugin entry (source index.mts OR the bundled .mjs) and count the
// rules its default export registers. Never throws — a failed import returns an
// error string so the caller can classify it `load-threw`.
async function loadPluginRules(
  entryPath: string,
): Promise<{ error: string | undefined; registered: number }> {
  try {
    const mod = (await import(entryPath)) as {
      default?: { rules?: Record<string, unknown> | undefined } | undefined
    }
    const rules = mod.default?.rules
    return {
      error: undefined,
      registered: rules ? Object.keys(rules).length : 0,
    }
  } catch (e) {
    return { error: errorMessage(e), registered: 0 }
  }
}

/**
 * Verify the pulk oxlint plugin actually loads + registers its rules. Two
 * shapes, one gate:
 *
 * - SOURCE present, the pulk: the plugin ships as ~100 rule dirs under
 *   `<repoRoot>/.config/oxlint-plugin/pulk/`. Import the source index and
 *   assert it registers exactly that many rules (`count-mismatch` catches a
 *   rule dir that isn't wired into the registry).
 * - SOURCE absent, BUNDLE present, a bundle-only member: the runtime artifact is
 *   `<repoRoot>/.config/oxlint-plugin.generated.mjs`. Import it and assert a
 *   non-empty rules map — a dead bundle is exactly the vacuous pass this gate
 *   exists to catch. There is no source count to compare against, so `ok` means
 *   "registered ≥ 1".
 *
 * Returns a structured verdict; never throws (a load failure is `load-threw`).
 * A repo with neither source nor bundle returns `no-plugin`, not a failure.
 */
export async function assertPluginLoads(
  repoRoot: string,
): Promise<PluginLoadResult> {
  const pulkPluginDir = sharedConfigPulkOxlintPluginPath(repoRoot)
  const flatPluginDir = path.join(repoRoot, '.config', 'oxlint-plugin')
  const useFlat = !existsSync(pulkPluginDir) && existsSync(flatPluginDir)
  const pluginDir = useFlat ? flatPluginDir : pulkPluginDir
  const sourceIndexPath = path.join(pluginDir, 'index.mts')
  const pulkBundlePath = sharedConfigPulkOxlintPluginMjsPath(repoRoot)
  const flatBundlePath = path.join(
    repoRoot,
    '.config',
    'oxlint-plugin.generated.mjs',
  )
  const bundlePath =
    !existsSync(pulkBundlePath) && existsSync(flatBundlePath)
      ? flatBundlePath
      : pulkBundlePath
  const pulkDir = path.join(pluginDir, 'pulk')
  const expected = countRuleDirs(pulkDir)

  if (expected > 0) {
    const { error, registered } = await loadPluginRules(sourceIndexPath)
    if (error !== undefined) {
      return { error, expected, registered: 0, status: 'load-threw' }
    }
    if (registered === 0) {
      return { error: undefined, expected, registered: 0, status: 'empty' }
    }
    if (registered !== expected) {
      return {
        error: undefined,
        expected,
        registered,
        status: 'count-mismatch',
      }
    }
    return { error: undefined, expected, registered, status: 'ok' }
  }

  if (existsSync(bundlePath)) {
    const { error, registered } = await loadPluginRules(bundlePath)
    if (error !== undefined) {
      return { error, expected: 0, registered: 0, status: 'load-threw' }
    }
    if (registered === 0) {
      return { error: undefined, expected: 0, registered: 0, status: 'empty' }
    }
    return { error: undefined, expected: registered, registered, status: 'ok' }
  }

  return { error: undefined, expected: 0, registered: 0, status: 'no-plugin' }
}

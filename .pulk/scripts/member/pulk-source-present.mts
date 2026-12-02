import { sharedConfigPulkOxlintPluginPulkPath } from '../paths/util.mts'
/**
 * @file Presence probes for pulk SOURCE trees. A bundle-only member runs hooks
 *   from `.claude/hooks/pulk/dist/pulk-pack.generated.cjs` and lint rules
 *   from `.config/oxlint-plugin.generated.mjs` — the per-hook / per-rule
 *   SOURCE dirs live only in the pulk. Source-shape checks (registry
 *   docs, dispatch regen, CLAUDE.md citation resolution, enforcer inventory)
 *   validate SOURCE, so they gate on these probes and skip where no source
 *   ships instead of false-failing against an intentionally absent tree.
 */

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import {
  HOOK_INFRA_DIRS,
  LINT_RULE_INFRA_DIRS,
  sharedClaudeHooksPulkPath,
} from '../paths/util.mts'

// Count `<name>/index.mts` dirs (skipping `_`-prefixed infra like `_shared/` +
// `_shared/`) under a pulk source root. 0 = no source ships here.
function countSourceDirs(
  root: string,
  infraDirs: ReadonlySet<string>,
): number {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return 0
  }
  let count = 0
  for (let i = 0, { length } = entries; i < length; i += 1) {
    const d = entries[i]!
    if (
      d.isDirectory() &&
      !infraDirs.has(d.name) &&
      existsSync(path.join(root, d.name, 'index.mts'))
    ) {
      count += 1
    }
  }
  return count
}

/**
 * True when per-hook SOURCE dirs exist under `.claude/hooks/pulk/` (the
 * pulk, or a member before the bundle-only cutover).
 */
export function hasPulkHookSource(
  repoRoot: string,
  hooksRoot?: string,
): boolean {
  if (hooksRoot !== undefined) {
    return countSourceDirs(hooksRoot, HOOK_INFRA_DIRS) > 0
  }
  return (
    countSourceDirs(sharedClaudeHooksPulkPath(repoRoot), HOOK_INFRA_DIRS) >
      0 ||
    countSourceDirs(
      path.join(repoRoot, 'packages', 'ai', 'catalog', 'hooks', 'pulk'),
      HOOK_INFRA_DIRS,
    ) > 0
  )
}

/**
 * True when per-rule SOURCE dirs exist under
 * `.config/oxlint-plugin/pulk/`.
 */
export function hasOxlintRuleSource(repoRoot: string): boolean {
  return (
    countSourceDirs(
      sharedConfigPulkOxlintPluginPulkPath(repoRoot),
      LINT_RULE_INFRA_DIRS,
    ) > 0 ||
    countSourceDirs(
      path.join(repoRoot, '.config', 'oxlint-plugin', 'pulk'),
      LINT_RULE_INFRA_DIRS,
    ) > 0
  )
}

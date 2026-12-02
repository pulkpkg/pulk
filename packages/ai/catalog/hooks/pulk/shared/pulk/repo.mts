import { sharedConfigPulkPath } from '../../../../../../../.pulk/scripts/paths/util.mts'
/**
 * @file Detect whether an edited file belongs to a PULK-MANAGED repo. Pulk
 *   edit-time guards that merely mirror a pulk LINT RULE (logger over console,
 *   function declarations over arrow consts, `import type`, …) must not fire on
 *   a non-pulk sibling repo: those repos run their own toolchain (biome,
 *   eslint, whatever) and the pulk conventions simply don't apply there, so a
 *   pulk session editing a non-pulk repo would otherwise demand `oxlint`
 *   opt-out comments in code that isn't pulk-linted at all. A repo is
 *   pulk-managed iff its root carries `.config/` (the synced pulk
 *   oxlint/oxfmt config tree — present in every pulk member, absent in
 *   non-pulk repos). Detection walks up from the file to the first `.git` repo
 *   root. FAIL-SAFE: when the repo can't be determined (no `.git` found before
 *   the filesystem root), assume pulk-managed so a guard keeps enforcing
 *   rather than silently going quiet. EXCEPTION: a session-scratchpad / temp
 *   working draft (`isEphemeralPath` — under a temp root AND carrying a
 *   `scratchpad/` or `claude-<uid>/` marker) is never pulk source, so it
 *   resolves NON-pulk, not fail-safe-to-pulk. A plain `/tmp` repo worktree
 *   (CI runner, `git worktree`) has no scratch marker, so it still fails safe.
 *   Security / safety guards, secret content, personal paths, git-state, must
 *   NOT use this — they apply everywhere, so they don't opt into the pulk
 *   skip.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

import { isEphemeralPath } from '../ephemeral-path.mts'

/**
 * True when `filePath` lives inside a pulk-managed repo (root has
 * `.config/`). Confidently false only when a `.git` repo root is reached
 * with no `.config/`. Undeterminable → true, fail toward enforcement.
 */
export function isPulkManagedPath(filePath: string): boolean {
  if (!filePath) {
    return true
  }
  return isPulkManagedDir(path.dirname(path.resolve(filePath)))
}

/**
 * True when `dir`, or an ancestor, is the root of a pulk-managed repo
 * (`.config/`). Confidently false only when a `.git` repo root is
 * reached with no `.config/`. Undeterminable → true (fail toward
 * enforcement). Used by Bash lint/tooling guards to skip commands whose
 * working directory is a non-pulk repo.
 */
export function isPulkManagedDir(dir: string): boolean {
  if (!dir) {
    return true
  }
  const start = path.resolve(dir)
  let cur = start
  // Cap the climb so a pathological path can't loop unbounded.
  for (let i = 0; i < 64; i += 1) {
    if (
      existsSync(sharedConfigPulkPath(cur)) ||
      existsSync(path.join(cur, '.pulk'))
    ) {
      return true
    }
    if (existsSync(path.join(cur, '.git'))) {
      // Repo root reached without a pulk config → a non-pulk repo.
      return false
    }
    const parent = path.dirname(cur)
    if (parent === cur) {
      break
    }
    cur = parent
  }
  // No repo marker anywhere above `dir`. A session-scratchpad / temp working
  // draft is not pulk source, so resolve it NON-pulk — that keeps a
  // pulk-only convention guard from firing on a draft the model stages there
  // for another repo. (A pulk worktree that lives under a temp dir already
  // returned true above via its `.config/`, and a plain `/tmp` worktree
  // has no scratch marker.) Any OTHER undeterminable path fails safe TO pulk
  // so a guard keeps enforcing rather than going quiet.
  return !isEphemeralPath(start)
}

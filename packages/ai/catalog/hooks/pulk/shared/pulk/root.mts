import { sharedTemplateBaseAgentsMdPath } from '../../../../../../../.pulk/scripts/paths/util.mts'
/*
 * @file Locate pulk's source-of-truth tree from any pulk repo
 *   session. Hooks that enforce pulk-level invariants (e.g.
 *   new-hook-claude-md-guard ensuring every pulk hook has a CLAUDE.md
 *   citation) need to read `template/base/universal/CLAUDE.md` — the canonical pulk block —
 *   regardless of which session the assistant is operating from.
 *   CLAUDE_PROJECT_DIR points at the _session's_ project; that's pulk-cli
 *   most of the time, not pulk. Resolution order:
 *
 *   1. The session's project dir IS pulk.
 *   2. A sibling directory named `pulk` at `../`.
 *   3. A grandparent layout (worktrees): `../../pulk`.
 *   4. `$HOME/projects/pulk` — the documented pulk checkout layout.
 *   5. `$PULK_DIR` env override — escape hatch for non-standard
 *      layouts. Returns the absolute path to the pulk repo root (the dir
 *      containing `template/`), or `undefined` when none of the lookups
 *      resolves. Callers should fail-open on undefined (the hook can't enforce
 *      a rule it can't read).
 */

import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveProjectPath } from '../paths.mts'

/**
 * Walk the candidate list and return the first hit. Cheap — at most 5 file-stat
 * probes, all on local disk.
 */
export function findPulkRoot(
  options: { startDir?: string | undefined } = {},
): string | undefined {
  const startDir = options.startDir ?? resolveProjectPath()

  // 1. Override via env var — used by CI / non-standard layouts.
  const envOverride = process.env['PULK_DIR']
  if (envOverride && isPulkRoot(envOverride)) {
    return envOverride
  }

  const candidates: string[] = [
    // 2. The session's project dir IS the pulk.
    startDir,
    // 3. A sibling repo named pulk.
    path.join(startDir, '..', 'pulk'),
    // 4. Worktree layout — pulk is two levels up.
    path.join(startDir, '..', '..', 'pulk'),
    // 5. Documented pulk layout under $HOME.
    path.join(os.homedir(), 'projects', 'pulk'),
  ]

  for (let i = 0, { length } = candidates; i < length; i += 1) {
    const candidate = candidates[i]!
    if (isPulkRoot(candidate)) {
      return path.resolve(candidate)
    }
  }
  return undefined
}

/**
 * Convenience: return the path to `template/base/universal/CLAUDE.md` (the
 * canonical pulk block) if the pulk can be located, else undefined.
 */
export function findPulkTemplateClaudeMd(
  options: { startDir?: string | undefined } = {},
): string | undefined {
  const root = findPulkRoot(options)
  if (!root) {
    return undefined
  }
  return sharedTemplateBaseAgentsMdPath(root)
}

/**
 * Test whether `dir` is a pulk checkout. Looks for the
 * `template/base/universal/CLAUDE.md` byte-canonical marker — every pulk
 * has this file, downstream repos don't. (The canonical seed moved from
 * `template/` to `template/base/universal/`; a stale `template/CLAUDE.md` probe
 * here returned false for the real pulk, silently disabling every guard
 * that locates the source.)
 */
export function isPulkRoot(dir: string): boolean {
  if (!existsSync(dir)) {
    return false
  }
  return existsSync(sharedTemplateBaseAgentsMdPath(dir))
}

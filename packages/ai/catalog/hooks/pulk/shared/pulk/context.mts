/*
 * @file `isPulkTarget` — does a tool call act on a pulk-managed repo?
 *
 *   Pulk CONVENTION guards (oxfmt/oxlint specifics, code-style, claude-md,
 *   sync, markdown-filename, private-name) only make sense inside a pulk
 *   repo; outside it — a sibling non-pulk clone, /tmp, an external review
 *   clone under ~/.pulk/_pulk/repo-clones/ — they misfire, and the
 *   operator can't even self-authorize a bypass because the pulk tooling isn't
 *   installed there. Such guards gate on isPulkTarget and no-op outside.
 *
 *   Universal SAFETY guards (secrets, prompt/shell injection, supply-chain,
 *   work-loss) must NOT consult this — they fire everywhere.
 *
 *   Fail-SAFE: when membership can't be determined (no git / git unavailable),
 *   treat the target AS pulk so a convention guard errs toward firing rather
 *   than silently dropping a check.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { normalizePath } from '../normalize-path.mts'

import { resolveGitCheckoutFs } from '../../../../../../../.pulk/scripts/git/fs-checkout.mts'
import { isEphemeralPath } from '../ephemeral-path.mts'
import { containsPulkBeginMarker } from './markers.mts'
import { isPulkRepo, slugFromRemoteUrl } from './repos.mts'
import { gitOut } from '../git/branch.mts'
import { parseCommands } from '../shell/command.mts'
import type { ToolCallPayload } from '../payload.mts'
import { resolveProjectPath } from '../paths.mts'
import { sharedClaudeHooksPulkPath } from '../../../../../../../.pulk/scripts/paths/util.mts'

/**
 * The effective directory a Bash command runs in: a leading/`&&`-chained
 * `cd <dir>` moves it OUT of the shell's start cwd. A pulk-rooted session
 * running `cd /path/to/other-repo && rustfmt …` acts on other-repo — so pulk
 * membership must be judged there, not at the pulk cwd. Returns the last
 * `cd` target (resolved against `cwd`), or `undefined` when the command never
 * changes directory.
 */
// A `cd` to a windows drive-letter path, extracted from the RAW command:
// shell-quote applies POSIX escape semantics, so `cd C:\Users\x` tokenizes to
// `C:Usersx` — the mangled dir then fails git resolution and pulk detection
// fails SAFE to pulk, false-blocking non-pulk work on windows (gotchas doc,
// class 7). Anchored at command position (start / separator before `cd`);
// quoted and bare forms.
// cd\s+ — the cd token + gap; then one of:
//   "([A-Za-z]:[\\/][^"]*)" — double-quoted drive path
//   '([A-Za-z]:[\\/][^']*)' — single-quoted drive path
//   ([A-Za-z]:[\\/][^\s&|;)"']*) — bare drive path up to a separator
const WIN_CD_RE =
  /(?:^|[\s;&|(])cd\s+(?:"([A-Za-z]:[\\/][^"]*)"|'([A-Za-z]:[\\/][^']*)'|([A-Za-z]:[\\/][^\s&|;)"']*))/g

export function lastCdTarget(command: string, cwd: string): string | undefined {
  let target: string | undefined
  let sawDriveishCd = false
  for (const cmd of parseCommands(command)) {
    if (cmd.binary && path.basename(cmd.binary) === 'cd') {
      const arg = cmd.args.find(a => !a.startsWith('-'))
      if (arg) {
        // A parsed cd arg like `C:UsersTempx` is the de-backslashed residue of
        // a windows path — the marker that the raw-recovery lane below applies.
        sawDriveishCd ||= /^[A-Za-z]:/.test(arg)
        target = path.isAbsolute(arg) ? arg : path.resolve(target ?? cwd, arg)
      }
    }
  }
  if (!sawDriveishCd) {
    return target
  }
  // Windows-drive lane: recover backslash targets from the raw command (the
  // tokenizer ate their backslashes in `target`). Gated on the PARSED loop
  // having seen a real drive-ish cd — a raw-only regex would harvest prose
  // an echo'd string mentioning a cd, as a target, the substring-scanner
  // class. The LAST drive-shaped cd wins, matching the loop above; absolute
  // by construction, so no resolve against cwd.
  let winTarget: string | undefined
  let m: RegExpExecArray | null
  WIN_CD_RE.lastIndex = 0
  while ((m = WIN_CD_RE.exec(command)) !== null) {
    winTarget = m[1] ?? m[2] ?? m[3]
  }
  return winTarget ?? target
}

// The filesystem location a tool call acts on: an Edit/Write file's directory,
// else — for Bash — the effective cwd AFTER any `cd` in the command, else the
// command's declared cwd, else the process cwd. Honoring the `cd` is what lets a
// pulk-rooted session's `cd <non-pulk-repo> && <formatter>` be judged against
// the non-pulk repo (so the pulk linter/convention guards no-op there).
export function actedOnPath(payload: ToolCallPayload): string {
  const input = payload?.tool_input
  const filePath =
    input && typeof input.file_path === 'string' ? input.file_path : undefined
  if (filePath) {
    return path.dirname(filePath)
  }
  const cwd = resolveProjectPath(payload?.cwd)
  const command =
    input && typeof input.command === 'string' ? input.command : undefined
  if (command) {
    const cdTarget = lastCdTarget(command, cwd)
    if (cdTarget) {
      return cdTarget
    }
  }
  return cwd
}

function safeReadFile(filePath: string): string | undefined {
  try {
    return existsSync(filePath) ? readFileSync(filePath, 'utf8') : undefined
  } catch {
    return undefined
  }
}

// Decide membership for a resolved repo root. Confident non-pulk → false;
// confident pulk (roster slug or pulk-canonical CLAUDE.md) → true.
export function isPulkRepoRoot(repoRoot: string): boolean {
  const norm = normalizePath(repoRoot)
  // External review clones live here by convention — never pulk-managed.
  if (/\/\.pulk\/_pulk\/repo-clones\//.test(norm)) {
    return false
  }
  // A named pulk repo, identified by its GitHub remote slug.
  const remote = gitOut(repoRoot, ['config', '--get', 'remote.origin.url'])
  const slug = remote ? slugFromRemoteUrl(remote.trim()) : undefined
  // Under PULK_DEBUG, narrate the membership inputs: a windows CI run
  // resolved a roster-remoted fixture NON-pulk, skipping a pulk-only gate
  // and only these inputs can say which arm diverged — the `git config` read,
  // the slug parse, or the roster lookup.
  if (process.env['PULK_DEBUG']) {
    process.stderr.write(
      `[pulk-context] isPulkRepoRoot: root ${norm}, remote ${remote ?? '<none>'}, slug ${slug ?? '<none>'}, roster ${slug ? isPulkRepo(slug) : 'n/a'}\n`,
    )
  }
  if (slug) {
    return isPulkRepo(slug)
  }
  // No remote: structural signal — a pulk checkout carries the pulk hook tree
  // AND the pulk-canonical CLAUDE.md marker block.
  if (existsSync(sharedClaudeHooksPulkPath(repoRoot))) {
    const md = safeReadFile(path.join(repoRoot, 'AGENTS.md'))
    if (md && containsPulkBeginMarker(md)) {
      return true
    }
  }
  return false
}

const ROOT_CACHE = new Map<string, boolean>()

export function isPulkTarget(payload: ToolCallPayload): boolean {
  const dir = actedOnPath(payload)
  const root = resolveGitCheckoutFs(dir)?.root
  if (!root) {
    // Not a git repo, or git unavailable — membership unknown. A
    // session-scratchpad / temp working draft (isEphemeralPath) is never pulk
    // source, so resolve it NON-pulk and let a convention guard skip it. Any
    // other undeterminable path fails SAFE to pulk so a guard still fires.
    return !isEphemeralPath(dir)
  }
  const cached = ROOT_CACHE.get(root)
  if (cached !== undefined) {
    return cached
  }
  const result = isPulkRepoRoot(root)
  ROOT_CACHE.set(root, result)
  return result
}

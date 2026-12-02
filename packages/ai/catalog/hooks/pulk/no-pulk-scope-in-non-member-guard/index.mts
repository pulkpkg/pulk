#!/usr/bin/env node
// Claude Code PreToolUse hook — no-pulk-scope-in-non-member-guard.
//
// Blocks `git commit` when the subject carries the conventional scope
// `pulk` — `chore(pulk): …`, `fix(pulk)!: …` — and the target repo's
// origin remote is NOT in the pulk roster. The incident this codifies:
// a pulk sweep treated a non-member clone under ~/projects as pulk
// surface and landed a pulk-convention commit there. A pulk-scoped
// subject asserts "this is pulk work", so a non-member origin means
// the tooling is aimed at the wrong repo — the commit-message shape is
// the clean, deterministic signal (the commit-message-format-guard
// precedent).
//
// Scoped, not absolute: only the exact scope `pulk` fires; any other
// scope, an unscoped subject, or a non-conventional subject is out of
// scope. Fails OPEN when the origin remote is unresolvable — an
// unclassifiable repo must not block unrelated commits.
//
// Detection model mirrors no-non-pulk-push-guard: resolve the TARGET
// directory (`git -C <dir>`, a leading `cd <dir> && …`, else the hook's
// cwd), read its origin remote, and block when the slug is outside the
// roster (.claude/skills/pulk/shared/pulk-repos.json).
//
// Bypass: `Allow pulk-scope-commit bypass` — the scoped form
// `Allow pulk-scope-commit bypass: <repo>` is preferred; it authorizes
// exactly one repo.

import path from 'node:path'

import {
  extractCommitMessage,
  isGitCommit,
} from '../shared/commit/command.mts'
import {
  acceptedScopedBypassPhrases,
  isPulkRepo,
  originOwnerRepo,
  originSlug,
} from '../shared/pulk/repos.mts'
import { extractGitCwd } from '../shared/git/cwd.mts'
import { bashGuard, block, defineHook, runHook } from '../shared/guard.mts'
import { bypassPhrasePresent } from '../shared/transcript.mts'

// Pre-flight triggers: the guard can only block a `git commit`, and that
// detection requires the literal `commit` token — safe to gate on.
export const triggers: readonly string[] = ['commit']

const BYPASS_PHRASE = 'Allow pulk-scope-commit bypass'
const BYPASS_PHRASE_PREFIX = 'Allow pulk-scope-commit bypass:'

// Conventional subject whose scope is exactly `pulk`:
// `<type>(pulk): …` or `<type>(pulk)!: …`.
const PULK_SCOPE_RE = /^[a-z]+\(pulk\)!?:/

/**
 * True when the commit subject's conventional scope is exactly `pulk`.
 * Pure; exported for tests.
 */
export function hasPulkScope(subject: string): boolean {
  return PULK_SCOPE_RE.test(subject)
}

export const check = bashGuard((command, payload) => {
  if (!isGitCommit(command)) {
    return undefined
  }
  const message = extractCommitMessage(command)
  if (!message) {
    return undefined
  }
  const subject = message.split(/\r?\n/, 1)[0] ?? ''
  if (!hasPulkScope(subject)) {
    return undefined
  }

  const dir = extractGitCwd(command, { subcommand: 'commit' })
  const slug = originSlug(dir)
  // Fail open: no resolvable origin slug → can't classify, allow.
  if (!slug) {
    return undefined
  }
  if (isPulkRepo(slug)) {
    return undefined
  }

  const targets = [slug, originOwnerRepo(dir), path.basename(dir)]
  if (
    payload.transcript_path &&
    bypassPhrasePresent(
      payload.transcript_path,
      acceptedScopedBypassPhrases(BYPASS_PHRASE, targets),
    )
  ) {
    return undefined
  }

  return block(
    [
      `no-pulk-scope-in-non-member-guard: pulk-scoped commit in a non-member repository - \`${slug}\` is not in the pulk roster (pulk-repos.json).`,
      `where: ${dir} - subject: "${subject}"`,
      `fix: verify you're in the right repo (\`git -C ${dir} remote get-url origin\`), or type \`${BYPASS_PHRASE_PREFIX} ${slug}\` (bare "${BYPASS_PHRASE}" also accepted).`,
    ].join('\n'),
  )
})

export const hook = defineHook({
  bypass: ['pulk-scope-commit'],
  bypassMode: 'manual',
  check,
  event: 'PreToolUse',
  global: true,
  matcher: ['Bash'],
  type: 'guard',
})

void runHook(hook, import.meta.url)

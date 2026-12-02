/*
 * @file The repo-aware mode classifier: which push/land policy governs the
 *   current repo. Three modes - 'pulk-admin' (push to the default branch
 *   directly), 'pulk' (member, open PRs), 'non-pulk' (open PRs, pulk rules
 *   may not pertain). Everything else (squash opt-in, producesPulkPack,
 *   publishes, host) stays an orthogonal flag on the returned profile, so a
 *   hook asks its own one-line question instead of matching a product-type enum.
 *
 *   Two "pulk" definitions stay deliberate and separate: MODE uses the ROSTER
 *   (governance - is this a pulk member, and at what tier), while `scope:
 *   'convention'` in guard.mts uses the STRUCTURAL `.config/` test
 *   (style - has this repo opted into conventions). A foreign repo carrying
 *   `.config/` gets conventions but NOT governance. Do not unify them.
 *
 *   Fail-safe degrades to the STRICTER policy: an unresolvable repo reads
 *   'pulk'/'member', never 'pulk-admin' - a repo we cannot identify must
 *   never be handed the relaxed push policy.
 */

import { normalizePath } from '../normalize-path.mts'

import rosterJson from '../../../../skills/pulk/shared/pulk-repos.json' with { type: 'json' }

import { resolveGitCheckoutFs } from '../../../../../../../.pulk/scripts/git/fs-checkout.mts'
import { isEphemeralPath } from '../ephemeral-path.mts'
import { actedOnPath, isPulkRepoRoot } from '../pulk/context.mts'
import {
  isPulkOwnerRepo,
  originRemoteUrl,
  ownerRepoFromRemoteUrl,
  slugFromRemoteUrl,
} from '../pulk/repos.mts'
import { findRosterRepo, loadRosterFromRepo } from '../pulk/roster.mts'

import type { ToolCallPayload } from '../payload.mts'
import type { PulkPublishTarget, PulkRepoTier } from '../pulk/roster.mts'

export type RepoMode = 'pulk-admin' | 'pulk' | 'non-pulk'

export type RepoHost = 'github.com' | 'ghes' | 'unknown'

export interface RepoProfile {
  readonly mode: RepoMode
  readonly tier: PulkRepoTier | undefined
  readonly optIns: readonly string[]
  readonly producesPulkPack: boolean
  readonly publishes: readonly PulkPublishTarget[]
  readonly host: RepoHost
}

// Identity for a non-pulk profile (member-tier flags are meaningless there).
function nonPulkProfile(host: RepoHost): RepoProfile {
  return {
    host,
    mode: 'non-pulk',
    optIns: [],
    producesPulkPack: false,
    publishes: ['none'],
    tier: undefined,
  }
}

function pulkProfile(config: {
  readonly host: RepoHost
  readonly optIns: readonly string[]
  readonly producesPulkPack: boolean
  readonly publishes: readonly PulkPublishTarget[]
  readonly tier: PulkRepoTier
}): RepoProfile {
  return {
    host: config.host,
    mode: config.tier === 'admin' ? 'pulk-admin' : 'pulk',
    optIns: config.optIns,
    producesPulkPack: config.producesPulkPack,
    publishes: config.publishes,
    tier: config.tier,
  }
}

// The host segment of a remote URL: `git@HOST:org/repo`, `https://HOST/org/repo`,
// `ssh://HOST/org/repo`. 'github.com' -> 'github.com', absent -> 'unknown',
// anything else -> 'ghes'.
function hostFromRemoteUrl(url: string): RepoHost {
  const m = /^(?:git@|https?:\/\/|ssh:\/\/)([^/:]+)/.exec(url)
  const host = m?.[1]
  if (!host) {
    return 'unknown'
  }
  return host === 'github.com' ? 'github.com' : 'ghes'
}

// The roster entry for `slug`, reading disk-first (live tier edits) and falling
// back to the statically-imported JSON (the bundled path, frozen at bundle
// build). Accepts the repoRoot whose disk copy `loadRosterFromRepo` reads, or
// undefined to skip straight to the static fallback.
function rosterEntryFor(
  slug: string,
  repoRoot: string,
): {
  optIns: readonly string[]
  producesPulkPack: boolean
  publishes: readonly PulkPublishTarget[]
  tier: PulkRepoTier
} {
  const disk = loadRosterFromRepo(repoRoot)
  const diskEntry = disk ? findRosterRepo(disk, slug) : undefined
  if (diskEntry) {
    return {
      optIns: diskEntry.optIns ?? [],
      producesPulkPack: diskEntry.producesPulkPack === true,
      publishes: diskEntry.publishes,
      tier: diskEntry.tier ?? 'member',
    }
  }
  const staticEntry = (
    rosterJson as {
      repos: ReadonlyArray<{
        name: string
        optIns?: readonly string[] | undefined
        producesPulkPack?: boolean | undefined
        publishes: readonly PulkPublishTarget[]
        tier?: PulkRepoTier | undefined
      }>
    }
  ).repos.find(repo => repo.name === slug)
  return {
    optIns: staticEntry?.optIns ?? [],
    producesPulkPack: staticEntry?.producesPulkPack === true,
    publishes: staticEntry?.publishes ?? ['none'],
    tier: staticEntry?.tier ?? 'member',
  }
}

const PROFILE_CACHE = new Map<string, RepoProfile>()

/**
 * Classify the repo rooted at `repoRoot` into its push/land mode + orthogonal
 * flags. Cached per normalized root (the ROOT_CACHE pattern pulk-context
 * uses), so a hook's repeated payload lookups are one resolution.
 */
export function repoProfileForRoot(repoRoot: string): RepoProfile {
  const root = normalizePath(repoRoot)
  const cached = PROFILE_CACHE.get(root)
  if (cached) {
    return cached
  }
  const profile = resolveProfile(root)
  PROFILE_CACHE.set(root, profile)
  return profile
}

function resolveProfile(root: string): RepoProfile {
  const normalizedRoot = normalizePath(root)
  // Confident non-pulk carves: sync repo clones and ephemeral/scratch paths
  // are never pulk-governed.
  if (
    normalizedRoot.includes('/.pulk/_pulk/repo-clones/') ||
    isEphemeralPath(normalizedRoot)
  ) {
    return nonPulkProfile('unknown')
  }
  const remote = originRemoteUrl(normalizedRoot)
  if (remote) {
    const host = hostFromRemoteUrl(remote)
    const slug = slugFromRemoteUrl(remote)
    const ownerRepo = ownerRepoFromRemoteUrl(remote)
    if (slug && ownerRepo && isPulkOwnerRepo(ownerRepo)) {
      const entry = rosterEntryFor(slug, normalizedRoot)
      return pulkProfile({
        host,
        optIns: entry.optIns,
        producesPulkPack: entry.producesPulkPack,
        publishes: entry.publishes,
        tier: entry.tier,
      })
    }
    return nonPulkProfile(host)
  }
  // No remote: structural fallback. A pulk marker repo root is pulk at the
  // DEFAULT member tier - a structural-only detection cannot prove admin.
  if (isPulkRepoRoot(normalizedRoot)) {
    return pulkProfile({
      host: 'unknown',
      optIns: [],
      producesPulkPack: false,
      publishes: ['none'],
      tier: 'member',
    })
  }
  if (resolveGitCheckoutFs(normalizedRoot) === undefined) {
    // Not a git repo at all: fail-safe to the STRICTER policy.
    return pulkProfile({
      host: 'unknown',
      optIns: [],
      producesPulkPack: false,
      publishes: ['none'],
      tier: 'member',
    })
  }
  return nonPulkProfile('unknown')
}

/**
 * Classify from a directory inside the repo - the repo root is resolved first.
 */
export function repoProfileForDir(dir: string): RepoProfile {
  const root = resolveGitCheckoutFs(dir)?.root
  return repoProfileForRoot(root ?? dir)
}

/**
 * Classify the repo a tool payload acted on (file_path > cd chain > cwd), via
 * pulk-context's actedOnPath.
 */
export function repoProfileForPayload(payload: ToolCallPayload): RepoProfile {
  return repoProfileForDir(actedOnPath(payload))
}

/**
 * The mode for a directory: a thin convenience for hooks that only need the
 * push/land enum, not the full profile.
 */
export function repoModeForDir(dir: string): RepoMode {
  return repoProfileForDir(dir).mode
}

// Used by tests to reset the cache between fixtures.
export function clearRepoProfileCache(): void {
  PROFILE_CACHE.clear()
}

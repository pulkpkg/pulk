/**
 * @file Pre-commit hook health inspection and autofix helpers for Pulk-adopted
 *   sibling repositories.
 */

import {
  chmodSync,
  existsSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import type { AdoptedRepoInfo } from './adopted-discover.mts'

export interface AdoptedHookInspection {
  readonly repo: string
  readonly dirName: string
  readonly dir: string
  readonly hookPath: string
  readonly present: boolean
  readonly ok: boolean
  readonly fixable: boolean
  readonly applied: boolean
  readonly issues: readonly string[]
}

export interface AdoptedHooksSummary {
  readonly ok: boolean
  readonly mode: 'check' | 'apply'
  readonly baseDir: string
  readonly checkedCount: number
  readonly brokenCount: number
  readonly fixedCount: number
  readonly results: readonly AdoptedHookInspection[]
}

const PRE_COMMIT_HOOK_REL = '.githooks/pre-commit'
const ALT_PRE_COMMIT_HOOK_REL = '.git-hooks/pre-commit'
const DISPATCH_REL = '.pulk/scripts/hooks/dispatch.cjs'
const REPO_COMMANDS_REL = '.pulk/scripts/repository/commands.mts'

const LEGACY_PRE_COMMIT_DISPATCH_RE =
  /^(?:\s*exec\s+)?node\s+\.pulk\/scripts\/hooks\/dispatch\.cjs\s+pre-commit(?:\s+.*)?$/mu
const NODE_TARGET_RE =
  /\bnode\s+(?:--[^\s]+\s+)*([A-Za-z0-9_./-]+\.(?:cjs|mjs|mts|js|ts))\b/gu
const DISPATCH_CHECK_TARGET_RE =
  /\bdispatch\.cjs\s+check\s+([A-Za-z0-9_./-]+\.(?:cjs|mjs|mts|js|ts))\b/gu

export const CANONICAL_ADOPTED_PRE_COMMIT = [
  '#!/bin/sh',
  'set -eu',
  `node ${DISPATCH_REL} check ${REPO_COMMANDS_REL} format:check --staged`,
  `node ${DISPATCH_REL} check ${REPO_COMMANDS_REL} lint --staged`,
  '',
].join('\n')

function dispatchSupportsPreCommit(repoDir: string): boolean {
  const dispatchPath = path.join(repoDir, DISPATCH_REL)
  if (!existsSync(dispatchPath)) {
    return false
  }
  const source = readFileSync(dispatchPath, 'utf8')
  return /['"]pre-commit['"]\s*:/u.test(source)
}

function collectMissingHookTargets(
  repoDir: string,
  hookText: string,
): string[] {
  const missing: string[] = []
  const seen = new Set<string>()
  for (const line of hookText.split(/\r?\n/u)) {
    const trimmed = line.trimStart()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    for (const re of [NODE_TARGET_RE, DISPATCH_CHECK_TARGET_RE]) {
      re.lastIndex = 0
      let match = re.exec(line)
      while (match !== null) {
        const rel = match[1]
        if (rel && !seen.has(rel)) {
          seen.add(rel)
          if (!existsSync(path.join(repoDir, rel))) {
            missing.push(rel)
          }
        }
        match = re.exec(line)
      }
    }
  }
  return missing
}

function readGitHooksPath(repoDir: string): string | undefined {
  const gitConfigPath = path.join(repoDir, '.git/config')
  if (!existsSync(gitConfigPath)) {
    return undefined
  }
  try {
    const text = readFileSync(gitConfigPath, 'utf8')
    const section = /\[core\]([\s\S]*?)(?:\n\[|$)/u.exec(text)
    if (!section?.[1]) {
      return undefined
    }
    const match = /^\s*hooksPath\s*=\s*(.+)$/mu.exec(section[1])
    const raw = match?.[1]?.trim().replace(/^['"]|['"]$/gu, '')
    if (!raw || path.isAbsolute(raw)) {
      return undefined
    }
    return raw.replaceAll('\\', '/').replace(/^\.\//u, '').replace(/\/+$/u, '')
  } catch {
    return undefined
  }
}

function resolvePreCommitHookRel(repoDir: string): string {
  const configuredHooksDir = readGitHooksPath(repoDir)
  if (configuredHooksDir) {
    const configuredRel = `${configuredHooksDir}/pre-commit`
    if (existsSync(path.join(repoDir, configuredRel))) {
      return configuredRel
    }
  }
  if (existsSync(path.join(repoDir, PRE_COMMIT_HOOK_REL))) {
    return PRE_COMMIT_HOOK_REL
  }
  if (existsSync(path.join(repoDir, ALT_PRE_COMMIT_HOOK_REL))) {
    return ALT_PRE_COMMIT_HOOK_REL
  }
  return configuredHooksDir
    ? `${configuredHooksDir}/pre-commit`
    : PRE_COMMIT_HOOK_REL
}

function isHookMissingExecutableBit(hookAbs: string): boolean {
  if (process.platform === 'win32') {
    return false
  }
  try {
    return (statSync(hookAbs).mode & 0o111) === 0
  } catch {
    return false
  }
}

export function inspectAdoptedPreCommitHook(
  repo: Pick<AdoptedRepoInfo, 'name' | 'dirName' | 'dir'>,
): {
  readonly inspection: AdoptedHookInspection
  readonly replacement?: string | undefined
  readonly needsChmod: boolean
} {
  const hookRel = resolvePreCommitHookRel(repo.dir)
  const hookAbs = path.join(repo.dir, hookRel)
  if (!existsSync(hookAbs)) {
    return {
      inspection: {
        repo: repo.name,
        dirName: repo.dirName,
        dir: repo.dir,
        hookPath: hookRel,
        present: false,
        ok: true,
        fixable: false,
        applied: false,
        issues: [],
      },
      needsChmod: false,
    }
  }

  const text = readFileSync(hookAbs, 'utf8')
  const issues: string[] = []
  let replacement: string | undefined
  let fixableIssueCount = 0

  if (
    LEGACY_PRE_COMMIT_DISPATCH_RE.test(text) &&
    !dispatchSupportsPreCommit(repo.dir)
  ) {
    issues.push(
      `Broken legacy dispatch: "${DISPATCH_REL} pre-commit" is unsupported by dispatch.cjs (only "check" handler exists).`,
    )
    if (
      existsSync(path.join(repo.dir, DISPATCH_REL)) &&
      existsSync(path.join(repo.dir, REPO_COMMANDS_REL))
    ) {
      replacement = CANONICAL_ADOPTED_PRE_COMMIT
      fixableIssueCount += 1
    }
  }

  const needsChmod = isHookMissingExecutableBit(hookAbs)
  if (needsChmod) {
    issues.push(
      `Pre-commit hook "${hookRel}" is not executable (missing +x mode bits).`,
    )
    fixableIssueCount += 1
  }

  for (const missing of collectMissingHookTargets(repo.dir, text)) {
    issues.push(`Referenced script "${missing}" does not exist in repo.`)
  }

  return {
    inspection: {
      repo: repo.name,
      dirName: repo.dirName,
      dir: repo.dir,
      hookPath: hookRel,
      present: true,
      ok: issues.length === 0,
      fixable:
        (replacement !== undefined || needsChmod) &&
        fixableIssueCount === issues.length,
      applied: false,
      issues,
    },
    replacement,
    needsChmod,
  }
}

export function auditAndFixAdoptedHooks(
  repos: readonly AdoptedRepoInfo[],
  options: {
    readonly baseDir: string
    readonly apply?: boolean | undefined
  },
): AdoptedHooksSummary {
  const apply = options.apply === true
  const results: AdoptedHookInspection[] = []
  let fixedCount = 0

  for (const repo of repos) {
    const { inspection, replacement, needsChmod } =
      inspectAdoptedPreCommitHook(repo)
    if (
      apply &&
      inspection.fixable &&
      (replacement !== undefined || needsChmod)
    ) {
      const hookAbs = path.join(repo.dir, inspection.hookPath)
      if (replacement !== undefined) {
        writeFileSync(hookAbs, replacement, 'utf8')
      }
      try {
        chmodSync(hookAbs, 0o755)
      } catch {
        // Ignore chmod errors on platforms without POSIX mode bits.
      }
      fixedCount += 1
      results.push({
        ...inspection,
        ok: true,
        applied: true,
      })
    } else {
      results.push(inspection)
    }
  }

  const brokenCount = results.filter(r => !r.ok).length
  return {
    ok: brokenCount === 0,
    mode: apply ? 'apply' : 'check',
    baseDir: options.baseDir,
    checkedCount: results.filter(r => r.present).length,
    brokenCount,
    fixedCount,
    results,
  }
}

/**
 * @file Pure parsing and manifest lookup helpers for `check-codify-wiring.mts`.
 */

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { readJsonCached } from './cache/json.mts'
import { hasRepoFile, readTextCached } from './shared.mts'

const NODE_SCRIPT_RE =
  /\bnode\s+(?:--[^\s]+\s+)*([A-Za-z0-9_./-]+\.(?:mts|mjs|ts|js))\b/gu
const LOCAL_CHECK_IMPORT_RE =
  /from\s+['"](?:\.\.?\/)?((?:checks\/|check-)[A-Za-z0-9_-]+\.mts)['"]/gu

/**
 * Heavy/network/V8-deep checkers intentionally run outside the fast default
 * `check-runner.mts` pass (invoked on demand or in dedicated deep gates).
 */
export const DEEP_CHECKERS: ReadonlySet<string> = new Set([
  'bundle-v8-proof.mts',
  'trust-downgrade.mts',
  'check-bundle-v8-proof.mts',
  'check-trust-downgrade.mts',
])

/**
 * Event-driven git-hook checkers (commit-msg / branch-name) invoked on git
 * lifecycle events rather than static tree scans.
 */
export const GIT_HOOK_CHECKERS: ReadonlySet<string> = new Set([
  'branch-name.mts',
  'commit-msg.mts',
  'check-branch-name.mts',
  'check-commit-msg.mts',
])

/**
 * Non-checker orchestration/type support modules matching `check-*.mts`.
 */
export const CODIFY_CHECK_INFRA_FILES: ReadonlySet<string> = new Set([
  'check-report.mts',
  'check-report-types.mts',
  'check-runner.mts',
])

export function collectLocalCheckImports(source: string): Set<string> {
  const imported = new Set<string>()
  LOCAL_CHECK_IMPORT_RE.lastIndex = 0
  let match = LOCAL_CHECK_IMPORT_RE.exec(source)
  while (match !== null) {
    if (match[1]) {
      imported.add(match[1])
    }
    match = LOCAL_CHECK_IMPORT_RE.exec(source)
  }
  return imported
}

export function collectNodeScriptRefs(command: string): string[] {
  const refs: string[] = []
  NODE_SCRIPT_RE.lastIndex = 0
  let match = NODE_SCRIPT_RE.exec(command)
  while (match !== null) {
    if (match[1]) {
      refs.push(match[1])
    }
    match = NODE_SCRIPT_RE.exec(command)
  }
  return refs
}

export function collectNonCommentNodeRefs(text: string): string[] {
  const refs: string[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    refs.push(...collectNodeScriptRefs(line))
  }
  return refs
}

export function loadManifestTargetMap(rootDir: string): Map<string, string> {
  const map = new Map<string, string>()
  const manifestRel = 'src/pulk/catalog/manifest.json'
  if (!hasRepoFile(rootDir, manifestRel)) {
    return map
  }
  try {
    const doc = readJsonCached(rootDir, manifestRel) as {
      entries?: Array<{ files?: Record<string, string> }>
      snippets?: Array<{ files?: Record<string, string> }>
    }
    for (const snippet of [...(doc.entries ?? []), ...(doc.snippets ?? [])]) {
      for (const [srcRel, destRel] of Object.entries(snippet.files ?? {})) {
        if (typeof destRel === 'string' && typeof srcRel === 'string') {
          map.set(destRel, srcRel)
        }
      }
    }
  } catch {
    // Ignore malformed manifest.
  }
  return map
}

export function collectAccountedCodifyCheckers(rootDir: string): Set<string> {
  const accounted = new Set<string>([
    ...DEEP_CHECKERS,
    ...GIT_HOOK_CHECKERS,
    ...CODIFY_CHECK_INFRA_FILES,
  ])
  for (const hostRel of [
    'packages/check/codify/runner.mts',
    'packages/check/codify/run.mts',
  ]) {
    if (hasRepoFile(rootDir, hostRel)) {
      for (const name of collectLocalCheckImports(
        readTextCached(rootDir, hostRel),
      )) {
        accounted.add(name)
      }
    }
  }
  const githooksDir = path.join(rootDir, '.githooks')
  if (!existsSync(githooksDir)) {
    return accounted
  }
  for (const entry of readdirSync(githooksDir, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue
    }
    const text = readTextCached(rootDir, `.githooks/${entry.name}`)
    for (const match of text.matchAll(/\b(check-[A-Za-z0-9_-]+\.mts)\b/gu)) {
      if (match[1]) {
        accounted.add(match[1])
      }
    }
  }
  return accounted
}

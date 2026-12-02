#!/usr/bin/env node
/*
 * @file Codify: pulk CONVENTION guards must consult the `isPulkTarget`
 *   detector (`.claude/hooks/pulk/shared/pulk-context.mts`) so they no-op
 *   outside a pulk repo, while UNIVERSAL-SAFETY guards must NOT (they fire
 *   everywhere — secrets, injection, supply-chain, work-loss).
 *
 *   This enforces a bidirectional invariant over the curated CONVENTION_GUARDS
 *   set and the guards that actually import `isPulkTarget`:
 *     - a convention guard that DROPS the import, silent regression, fails, and
 *     - a guard that STARTS importing the detector without being registered
 *       here fails.
 *   Either way the convention-vs-safety classification stays explicit + current
 *   — a new guard can't quietly lighten itself, and a threaded guard can't
 *   quietly un-thread.
 *
 *   v1 scope: enforces the KNOWN convention set. The exhaustive "every guard
 *   declares convention-vs-safety" classification is future work (it needs a
 *   judgement pass over the whole hook set; see the no-pm-exec case — npx/dlx
 *   fetch-and-execute is universal safety, NOT a convention, so it must stay
 *   off this list).
 *
 *   Exit: 0 — invariant holds; 1 — at least one discrepancy.
 */

import {
  getScriptLogger,
  writeScriptStderr,
} from '../process/script-output.mts'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'

import { HOOK_INFRA_DIRS } from '../paths/util.mts'
import path from 'node:path'
import process from 'node:process'

import { REPO_ROOT } from '../paths.mts'
import { hasPulkHookSource } from '../member/pulk-source-present.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'
import { sharedClaudeHooksPulkPath } from '../paths/util.mts'

// Guards that MUST consult `isPulkTarget`, they lighten outside a pulk repo.
// Sorted. Thread the detector into a guard, then add it here — the check fails
// until both are true.
export const CONVENTION_GUARDS: readonly string[] = [
  'golden-fixtures-are-named-golden-at-edit',
  'history-rewrite-guard',
  'latest-release-pin-guard',
  'markdown-filenames-are-canonical-at-edit',
  'module-noun-name-guard',
  'no-corepack-guard',
  'no-direct-linter-guard',
  'no-ignoring-tracked-file-guard',
  'config-refs-are-segregated-at-edit',
  'gitignore-is-single-file-at-edit',
  'no-new-config-guard',
  'no-other-linters-guard',
  'no-revert-guard',
  'no-upstream-edit-guard',
  'upstream-gitlinks-are-absent-at-edit',
  'primary-checkout-on-default-stop-guard',
  'private-name-nudge',
  'shallow-clone-guard',
  'test-script-defers-guard',
  'upstream-read-nudge',
  'use-package-json-scripts-guard',
  'version-bump-order-guard',
  'pulk-drift-guard',
]

function resolvePulkHooksDir(repoRoot: string): string {
  const claudeDir = sharedClaudeHooksPulkPath(repoRoot)
  if (hasPulkHookSource(repoRoot, claudeDir)) {
    return claudeDir
  }
  const catalogDir = path.join(
    repoRoot,
    'packages',
    'ai',
    'catalog',
    'hooks',
    'pulk',
  )
  return existsSync(catalogDir) ? catalogDir : claudeDir
}

const PULK_HOOKS_DIR = resolvePulkHooksDir(REPO_ROOT)

// The detector's identifier; a guard that imports it is "convention-aware".
const DETECTOR_TOKEN = 'isPulkTarget'

// A guard CONSULTS the detector when it IMPORTS `isPulkTarget` (a named import
// binding) — NOT when it only mentions the token in a comment (e.g.
// dirty-worktree-stop-guard documents that it intentionally does NOT consult
// it). Brace-bounded (`import { … isPulkTarget … }`) so a comment or an
// unrelated destructure never produces a false positive.
const DETECTOR_IMPORT_RE = new RegExp(
  `import\\s*\\{[^}]*\\b${DETECTOR_TOKEN}\\b`,
)

export function guardConsultsDetector(hooksDir: string, name: string): boolean {
  const indexPath = path.join(hooksDir, name, 'index.mts')
  if (!existsSync(indexPath)) {
    return false
  }
  return DETECTOR_IMPORT_RE.test(readFileSync(indexPath, 'utf8'))
}

export function listConsultingGuards(hooksDir: string): string[] {
  if (!existsSync(hooksDir)) {
    return []
  }
  const out: string[] = []
  const entries = readdirSync(hooksDir)
  for (let i = 0, { length } = entries; i < length; i += 1) {
    const name = entries[i]!
    if (HOOK_INFRA_DIRS.has(name)) {
      continue
    }
    const dir = path.join(hooksDir, name)
    if (!statSync(dir).isDirectory()) {
      continue
    }
    if (guardConsultsDetector(hooksDir, name)) {
      out.push(name)
    }
  }
  out.sort()
  return out
}

export interface Discrepancy {
  name: string
  problem: string
}

export function findDiscrepancies(
  consultingGuards: readonly string[],
): Discrepancy[] {
  const convention = new Set(CONVENTION_GUARDS)
  const consulting = new Set(consultingGuards)
  const out: Discrepancy[] = []
  for (let i = 0, { length } = CONVENTION_GUARDS; i < length; i += 1) {
    const name = CONVENTION_GUARDS[i]!
    if (!consulting.has(name)) {
      out.push({
        name,
        problem:
          'registered as a convention guard but does NOT import isPulkTarget ' +
          '(thread the detector in, or remove it from CONVENTION_GUARDS)',
      })
    }
  }
  for (let i = 0, { length } = consultingGuards; i < length; i += 1) {
    const name = consultingGuards[i]!
    if (!convention.has(name)) {
      out.push({
        name,
        problem:
          'imports isPulkTarget but is NOT in CONVENTION_GUARDS — add it so ' +
          'the convention classification stays explicit',
      })
    }
  }
  return out
}

export function main(): void {
  // A bundle-only member has no per-hook SOURCE dirs to scan for isPulkTarget
  // imports — the classification is validated at the source repo.
  if (!hasPulkHookSource(REPO_ROOT)) {
    getScriptLogger().write(
      '[convention-guards-consult-pulk-context] no pulk hook source (bundle-only) — validated at the source repo.\n',
    )
    return
  }
  const consulting = listConsultingGuards(PULK_HOOKS_DIR)
  const discrepancies = findDiscrepancies(consulting)
  if (discrepancies.length === 0) {
    getScriptLogger().write(
      `[convention-guards-consult-pulk-context] OK: ${CONVENTION_GUARDS.length} ` +
        `convention guard(s) all consult isPulkTarget, and no unregistered ` +
        `consumer exists.\n`,
    )
    return
  }
  writeScriptStderr(
    `[convention-guards-consult-pulk-context] ${discrepancies.length} ` +
      `discrepancy(ies) in the convention-guard ⟺ isPulkTarget invariant:\n\n`,
  )
  for (let i = 0, { length } = discrepancies; i < length; i += 1) {
    const d = discrepancies[i]!
    writeScriptStderr(`  • ${d.name}: ${d.problem}\n`)
  }
  writeScriptStderr(
    `\n  Convention guards lighten outside a pulk repo via isPulkTarget; ` +
      `universal-safety guards must NOT consult it. Keep CONVENTION_GUARDS in ` +
      `.pulk/scripts/check/convention-guards-consult-pulk-context.mts in sync.\n`,
  )
  process.exitCode = 1
  return
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'checks convention guards consult the isPulkTarget detector and safety guards do not',
  help: 'Usage: node .pulk/scripts/check/convention-guards-consult-pulk-context.mts',
  intents: [
    'check convention guards consult pulk context',
    'check convention guards consult the ispulktarget detector and safety guards do not',
  ],
  json: 'result',
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

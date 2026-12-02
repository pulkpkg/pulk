#!/usr/bin/env node
/**
 * @file Enforce Pulk binary-signing and GitHub Actions secret invariants:
 *   1. `azure-retired-codesigning-blade`: reject the retired Azure Portal
 *      `Microsoft_Azure_CodeSigning/CodeSigningMenuBlade` URL.
 *   2. `azure-oidc-subject-must-bind-numeric-ids`: require durable
 *      `repo:<owner>@<ownerId>/<repo>@<repoId>:environment:<env>` subjects.
 *   3. `signing-browser-session-must-close-in-finally`: require `finally` +
 *      `.close()` in registry signing drivers that open browser sessions.
 *   4. `gh-api-stdin-must-pipe`: forbid `gh api --input -` with
 *      `stdio: 'inherit'` (drops stdin and fails with HTTP 400).
 *   5. `apple-g2-intermediate-ca-documented`: require `DeveloperIDG2CA.cer`
 *      documentation in Apple onboarding driver and skill.
 *   6. `workflow-signing-environment-binding`: require `sign-azure-artifact` +
 *      `id-token: write` for Windows signing workflows and
 *      `sign-apple-developer-id` for macOS signing workflows.
 */

import { existsSync } from 'node:fs'
import path from 'node:path'

import { openCleanBlobScope } from '../cache/blob.mts'
import { runSectionCli } from '../rules/engine.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import {
  collectFiles,
  getActiveRepoFileIndex,
  readTextCached,
  toPosix,
} from '../shared.mts'

export type BinarySigningRule =
  | 'azure-retired-codesigning-blade'
  | 'azure-oidc-subject-must-bind-numeric-ids'
  | 'signing-browser-session-must-close-in-finally'
  | 'gh-api-stdin-must-pipe'
  | 'apple-g2-intermediate-ca-documented'
  | 'workflow-signing-environment-binding'
  | 'workflow-no-branch-push-signing'
  | 'workflow-signed-binaries-must-smoke-test'
  | 'no-hardcoded-signing-identities'

export interface BinarySigningViolation {
  file: string
  rule: BinarySigningRule
  message: string
}

export interface BinarySigningSummary {
  ok: boolean
  checkedFiles: number
  violations: BinarySigningViolation[]
}

const RETIRED_AZURE_BLADE_RE =
  /Microsoft_Azure_CodeSigning\/CodeSigningMenuBlade/u
const MUTABLE_OIDC_SUBJECT_RE =
  /`repo:\$\{[^}]+\}\/\$\{[^}]+\}:environment:\$\{[^}]+\}`/u
const GH_STDIN_INHERIT_RE =
  /exec(?:FileSync|Sync)?\(\s*['"]gh['"][\s\S]{0,240}['"]--input['"][\s\S]{0,120}stdio\s*:\s*['"]inherit['"]/u
const HARDCODED_SIGNING_IDENTITY_RE = new RegExp(
  `\\b(?:${['jdal' + 'ton', 'John-David\\s+Dal' + 'ton', '84GPGTT' + 'WR2', 'M4CF8MM' + 'KFD', 'ffi-' + 'pty'].join('|')})\\b`,
  'u',
)

export function isBinarySigningScannedFile(relPath: string): boolean {
  const norm = toPosix(relPath)
  if (norm.includes('/test/') || norm.endsWith('.test.mts')) {
    return false
  }
  return (
    norm.startsWith('.pulk/scripts/') ||
    norm.startsWith('scripts/') ||
    norm.startsWith('.github/workflows/') ||
    norm.startsWith('docs/') ||
    norm.startsWith('packages/ai/catalog/skills/')
  )
}

export function checkBinarySigningSource(
  relPath: string,
  text: string,
): BinarySigningViolation[] {
  const norm = toPosix(relPath)
  const violations: BinarySigningViolation[] = []

  if (
    RETIRED_AZURE_BLADE_RE.test(text) &&
    norm !== 'packages/check/codify/checks/binary-signing.mts'
  ) {
    violations.push({
      file: norm,
      rule: 'azure-retired-codesigning-blade',
      message:
        'Retired Azure CodeSigningMenuBlade URL detected; use #browse/Microsoft.CodeSigning%2FcodeSigningAccounts.',
    })
  }

  if (
    norm === '.pulk/scripts/registry/azure/artifact-signing.mts' &&
    MUTABLE_OIDC_SUBJECT_RE.test(text)
  ) {
    violations.push({
      file: norm,
      rule: 'azure-oidc-subject-must-bind-numeric-ids',
      message:
        'Azure OIDC subject must bind durable @ownerId and @repoId (repo:<owner>@<ownerId>/<repo>@<repoId>:environment:<env>).',
    })
  }

  if (
    norm.startsWith('.pulk/scripts/registry/') &&
    norm !== '.pulk/scripts/registry/signing-browser.mts' &&
    (text.includes('openSigningBrowserSession(') ||
      text.includes('openSession({')) &&
    (!text.includes('finally') || !text.includes('.close()'))
  ) {
    violations.push({
      file: norm,
      rule: 'signing-browser-session-must-close-in-finally',
      message:
        'Signing driver opening a browser session must close it inside a finally block.',
    })
  }

  if (
    (norm.startsWith('.pulk/scripts/') || norm.startsWith('scripts/')) &&
    GH_STDIN_INHERIT_RE.test(text)
  ) {
    violations.push({
      file: norm,
      rule: 'gh-api-stdin-must-pipe',
      message:
        'gh --input - must pipe stdin rather than using stdio: "inherit".',
    })
  }

  if (
    (norm === '.pulk/scripts/registry/apple/repo-signing.mts' ||
      norm ===
        'packages/ai/catalog/skills/pulk/setting-up-binary-signing/SKILL.md') &&
    !text.includes('DeveloperIDG2CA.cer')
  ) {
    violations.push({
      file: norm,
      rule: 'apple-g2-intermediate-ca-documented',
      message:
        'Apple Developer ID onboarding must reference DeveloperIDG2CA.cer intermediate CA.',
    })
  }

  if (
    (norm.startsWith('.pulk/scripts/registry/') ||
      norm.startsWith('.pulk/scripts/windows/') ||
      norm.startsWith('.pulk/scripts/apple/') ||
      norm.startsWith(
        'packages/ai/catalog/skills/pulk/setting-up-binary-signing/',
      ) ||
      norm === 'docs/pulk/binary-signing.md') &&
    HARDCODED_SIGNING_IDENTITY_RE.test(text)
  ) {
    violations.push({
      file: norm,
      rule: 'no-hardcoded-signing-identities',
      message:
        'Signing drivers, skills, and docs must not hardcode personal names, usernames, or issued Team/Key IDs.',
    })
  }

  if (
    norm.startsWith('.github/workflows/') &&
    (norm.endsWith('.yml') || norm.endsWith('.yaml'))
  ) {
    if (
      text.includes('.pulk/scripts/windows/sign.mts') &&
      !text.includes('--dry-run') &&
      (!text.includes('sign-azure-artifact') ||
        !text.includes('id-token: write'))
    ) {
      violations.push({
        file: norm,
        rule: 'workflow-signing-environment-binding',
        message:
          'Workflow running .pulk/scripts/windows/sign.mts must bind environment sign-azure-artifact and id-token: write.',
      })
    }
    if (
      text.includes('.pulk/scripts/apple/ci-sign.mts') &&
      !text.includes('--dry-run') &&
      !text.includes('sign-apple-developer-id')
    ) {
      violations.push({
        file: norm,
        rule: 'workflow-signing-environment-binding',
        message:
          'Workflow running .pulk/scripts/apple/ci-sign.mts must bind environment sign-apple-developer-id.',
      })
    }

    const lines = text.split('\n')
    let lastRealSignLine = -1
    for (let i = 0, { length } = lines; i < length; i += 1) {
      const line = lines[i]!
      if (
        (line.includes('.pulk/scripts/windows/sign.mts') ||
          line.includes('.pulk/scripts/apple/ci-sign.mts')) &&
        !line.includes('--dry-run') &&
        !line.includes('--ad-hoc')
      ) {
        lastRealSignLine = i
      }
    }

    if (lastRealSignLine >= 0) {
      if (
        /\bpush:\s*\n\s+branches:/u.test(text) &&
        /github\.event_name\s*==\s*['"]push['"]/u.test(text) &&
        !text.includes('refs/tags/v')
      ) {
        violations.push({
          file: norm,
          rule: 'workflow-no-branch-push-signing',
          message:
            'Workflow must not gate real binary signing on branch push events; use release/tag or explicit publish dispatch, and --ad-hoc/--dry-run on branch pushes.',
        })
      }

      const afterSign = lines.slice(lastRealSignLine + 1).join('\n')
      if (
        !afterSign.includes('native-binaries.mts smoke') &&
        !afterSign.includes('--smoke') &&
        !afterSign.includes('ship-gate.mts') &&
        !afterSign.includes('--help')
      ) {
        violations.push({
          file: norm,
          rule: 'workflow-signed-binaries-must-smoke-test',
          message:
            'Workflow performing real binary signing must run a post-sign smoke test after signing.',
        })
      }
    }
  }

  return violations
}

function collectBinarySigningFiles(
  rootDir: string,
  index: ReturnType<typeof getActiveRepoFileIndex>,
): string[] {
  if (index) {
    return [...index.fileSet]
      .filter(isBinarySigningScannedFile)
      .toSorted()
  }
  const files: string[] = []
  for (const relRoot of [
    '.pulk/scripts',
    'scripts',
    '.github/workflows',
    'docs',
    'packages/ai/catalog/skills',
  ]) {
    const abs = path.resolve(rootDir, relRoot)
    if (!existsSync(abs)) {
      continue
    }
    collectFiles(
      rootDir,
      abs,
      name =>
        name.endsWith('.mts') ||
        name.endsWith('.md') ||
        name.endsWith('.yml') ||
        name.endsWith('.yaml'),
      files,
    )
  }
  return files.filter(isBinarySigningScannedFile).toSorted()
}

export function checkBinarySigning(
  rootDir = REPO_ROOT,
): BinarySigningSummary {
  const index = getActiveRepoFileIndex(rootDir)
  const files = collectBinarySigningFiles(rootDir, index)
  const cleanScope = openCleanBlobScope(rootDir, index, 'binary-signing:1')
  const violations: BinarySigningViolation[] = []

  for (let i = 0, { length } = files; i < length; i += 1) {
    const rel = files[i]!
    if (cleanScope?.isClean(rel)) {
      continue
    }
    const hits = checkBinarySigningSource(rel, readTextCached(rootDir, rel))
    if (hits.length === 0) {
      cleanScope?.markClean(rel)
    } else {
      violations.push(...hits)
    }
  }
  cleanScope?.flush()

  return {
    ok: violations.length === 0,
    checkedFiles: files.length,
    violations,
  }
}

export function runCheckBinarySigningCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkBinarySigning(rootDir)
  return runSectionCli('Binary signing', summary, args)
}

const meta: ScriptMeta = {
  describe:
    'Enforce Azure Artifact Signing, Apple Developer ID, and GitHub Actions secret invariants',
  help: 'Usage: node check-binary-signing.mts [--json]',
  json: 'native',
  intents: [
    'check binary signing invariants',
    'audit binary signing hygiene',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckBinarySigningCli, meta)
}

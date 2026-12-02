#!/usr/bin/env node
// max-file-lines: workflow-checker: GitHub Actions security, actions.lock, and thin-workflows gate
/**
 * @file Enforce GitHub Actions workflow security hygiene: every third-party
 *   `uses:` must be pinned to a 40-char commit SHA, every workflow must declare
 *   top-level `permissions:`, and `pull_request_target` must not check out
 *   untrusted PR head refs.
 */

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import { openCleanBlobScope } from './blob-cache.mts'
import { stripYamlComment } from './pnpm-workspace-yaml-scan.mts'
import { REPO_ROOT, isMainModule, runMain } from './runtime.mts'
import type { ScriptMeta } from './runtime.mts'
import { getActiveRepoFileIndex, readTextCached, toPosix } from './shared.mts'
import {
  canonicalizeActionRef,
  parseActionsLockPinnedRefs,
} from './workflows-actions-lock.mts'

export const DEFAULT_MAX_WORKFLOW_RUN_LINES = 3

export interface WorkflowViolation {
  file: string
  line: number
  rule:
    | 'unpinned-action-ref'
    | 'unlabelled-action-sha'
    | 'unpinned-docker-image'
    | 'missing-permissions-block'
    | 'broad-write-permissions'
    | 'unsafe-pull-request-target-checkout'
    | 'workflow-template-injection'
    | 'workflow-curl-pipe-shell'
    | 'workflow-tls-disabled'
    | 'workflow-obfuscated-pipe'
    | 'workflow-ssh-mitm'
    | 'workflow-self-hosted-pr'
    | 'workflow-plaintext-http-download'
    | 'workflow-secrets-in-if'
    | 'thin-workflows'
  message: string
  fixCommand?: string
  fix?: {
    command: readonly string[]
    safe: boolean
  }
}

export interface WorkflowsCheckSummary {
  ok: boolean
  checkedWorkflows: number
  violations: WorkflowViolation[]
}

const USES_RE = /^\s*(?:-\s*)?uses\s*:\s*['"]?([^'"#\s]+)['"]?/u
const FULL_SHA_RE = /^[a-f0-9]{40}$/u
const PR_TARGET_RE = /\bpull_request_target\b/u
const PR_HEAD_REF_RE = /github\.event\.pull_request\.head\.(?:sha|ref)/u
const WRITE_ALL_PERMS_RE =
  /^\s*permissions\s*:\s*['"]?write-all['"]?\s*(?:#.*)?$/u
const RUN_FIELD_RE = /^(\s*(?:-\s*)?)run\s*:\s*(.*)$/u
const IF_FIELD_RE = /^(\s*(?:-\s*)?)if\s*:\s*(.*)$/u
const SECRETS_EXPR_RE = /\bsecrets(?:\.[A-Za-z_][A-Za-z0-9_-]*|\s*\[)/u
const UNTRUSTED_EXPR_RE =
  /\$\{\{\s*(?:github\.head_ref|github\.event\.(?:issue\.(?:title|body)|pull_request\.(?:title|body|head\.(?:ref|label))|comment\.body|review\.body|discussion\.(?:title|body)|head_commit\.message|commits\[[^\]]*\]\.message))\s*\}\}/u
const WORKFLOW_CURL_PIPE_RE = /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u
const WORKFLOW_TLS_DISABLE_RE =
  /\bNODE_TLS_REJECT_UNAUTHORIZED\s*[:=]\s*['"]?0\b|\bcurl\b[^\n]*(?:\s-k(?:\s|$)|\s--insecure\b)/u
const WORKFLOW_OBFUSCATED_PIPE_RE =
  /\bbase64\b[^\n|]*(?:-d|-D|--decode)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/u
const WORKFLOW_SSH_MITM_RE = /\bStrictHostKeyChecking\s*=\s*no\b/iu
const WORKFLOW_PR_EVENT_RE = /\bpull_request(?:_target)?\b/u
const WORKFLOW_SELF_HOSTED_RE = /^\s*runs-on\s*:[^\n]*\bself-hosted\b/iu
const WORKFLOW_HTTP_DOWNLOAD_RE =
  /\b(?:curl|wget)\b[^\n]*http:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\]))/iu

const SHA_LABEL_COMMENT_RE = /#\s*\S+/u
const DOCKER_SHA256_RE = /@sha256:[a-f0-9]{64}$/u

function checkActionUsesLine(
  relFile: string,
  line: string,
  lineNumber: number,
  lockedActionKeys?: ReadonlySet<string>,
): WorkflowViolation | undefined {
  const usesMatch = USES_RE.exec(line)
  const target = usesMatch?.[1]
  if (!target || target.startsWith('./')) {
    return undefined
  }
  if (target.startsWith('docker://')) {
    if (
      target.endsWith(':latest') ||
      (!DOCKER_SHA256_RE.test(target) && !target.includes(':'))
    ) {
      return {
        file: relFile,
        line: lineNumber,
        rule: 'unpinned-docker-image',
        message: `Docker action "${target}" uses an unpinned or :latest reference; pin a version tag or @sha256 digest.`,
      }
    }
    return undefined
  }
  const atIndex = target.lastIndexOf('@')
  const ref = atIndex >= 0 ? target.slice(atIndex + 1) : ''
  if (FULL_SHA_RE.test(ref)) {
    if (!SHA_LABEL_COMMENT_RE.test(line)) {
      return {
        file: relFile,
        line: lineNumber,
        rule: 'unlabelled-action-sha',
        message: `SHA-pinned action "${target}" must carry a trailing version/label comment (for example, "# v4").`,
      }
    }
    return undefined
  }
  const canonical = canonicalizeActionRef(target)
  if (canonical && lockedActionKeys?.has(canonical.key)) {
    return undefined
  }
  return {
    file: relFile,
    line: lineNumber,
    rule: 'unpinned-action-ref',
    message: `Action "${target}" is not pinned to a 40-character commit SHA (or covered by actions.lock).`,
  }
}

const BLOCK_SCALAR_RE = /^(?:&[\w-]+\s+)?[|>][+-]?\d*(?:\s*#.*)?$/u
const ALLOW_RUN_RE = /#\s*code-is-law:\s*allow-run\b/u
const SECRETS_IN_IF_MSG =
  'GitHub Actions forbids referencing secrets.* directly in if: expressions; pass secrets via env: in a prior step and gate on step outputs instead.'

function checkRunAndIfBlocks(
  relFile: string,
  lines: readonly string[],
  maxRunLines = DEFAULT_MAX_WORKFLOW_RUN_LINES,
  enforceThin = true,
): WorkflowViolation[] {
  const violations: WorkflowViolation[] = []
  let blockKind: 'none' | 'run' | 'if' = 'none'
  let blockIndent = -1
  let runStartLine = 0
  let runExecLines = 0
  let runAllowed = false

  const finishRunBlock = () => {
    if (
      blockKind === 'run' &&
      enforceThin &&
      !runAllowed &&
      runExecLines > maxRunLines
    ) {
      violations.push({
        file: relFile,
        line: runStartLine,
        rule: 'thin-workflows',
        message: `Workflow run: block has ${runExecLines} executable lines (limit ${maxRunLines}); extract logic into a typed scripts/ci/*.mts CLI.`,
      })
    }
    blockKind = 'none'
    blockIndent = -1
    runStartLine = 0
    runExecLines = 0
    runAllowed = false
  }

  for (let index = 0, { length } = lines; index < length; index += 1) {
    const line = lines[index]!
    const trimmed = line.trim()
    const indent = line.length - line.trimStart().length
    if (blockKind !== 'none') {
      if (trimmed.length > 0 && indent <= blockIndent) {
        finishRunBlock()
      } else {
        if (blockKind === 'run') {
          if (trimmed.length > 0 && !trimmed.startsWith('#')) {
            runExecLines += 1
          }
          if (UNTRUSTED_EXPR_RE.test(line)) {
            violations.push({
              file: relFile,
              line: index + 1,
              rule: 'workflow-template-injection',
              message:
                'Untrusted GitHub event expression interpolated directly in a run: block; pass it through env: instead.',
            })
          }
        } else if (
          blockKind === 'if' &&
          !trimmed.startsWith('#') &&
          SECRETS_EXPR_RE.test(line)
        ) {
          violations.push({
            file: relFile,
            line: index + 1,
            rule: 'workflow-secrets-in-if',
            message: SECRETS_IN_IF_MSG,
          })
        }
        continue
      }
    }

    const runMatch = RUN_FIELD_RE.exec(line)
    if (runMatch) {
      const rest = runMatch[2]!.trim()
      if (BLOCK_SCALAR_RE.test(rest)) {
        blockKind = 'run'
        blockIndent = runMatch[1]!.length
        runStartLine = index + 1
        runExecLines = 0
        const prevLine = index > 0 ? lines[index - 1]! : ''
        runAllowed = ALLOW_RUN_RE.test(rest) || ALLOW_RUN_RE.test(prevLine)
      } else if (UNTRUSTED_EXPR_RE.test(rest)) {
        violations.push({
          file: relFile,
          line: index + 1,
          rule: 'workflow-template-injection',
          message:
            'Untrusted GitHub event expression interpolated directly in run:; pass it through env: instead.',
        })
      }
      continue
    }

    const ifMatch = IF_FIELD_RE.exec(line)
    if (!ifMatch) {
      continue
    }
    const rest = ifMatch[2]!.trim()
    if (BLOCK_SCALAR_RE.test(rest)) {
      blockKind = 'if'
      blockIndent = ifMatch[1]!.length
    } else if (SECRETS_EXPR_RE.test(stripYamlComment(rest))) {
      violations.push({
        file: relFile,
        line: index + 1,
        rule: 'workflow-secrets-in-if',
        message: SECRETS_IN_IF_MSG,
      })
    }
  }
  finishRunBlock()
  return violations
}

export function checkWorkflowText(
  relFile: string,
  yamlText: string,
  lockedActionKeys?: ReadonlySet<string>,
): WorkflowViolation[] {
  const lines = yamlText.split('\n')
  const violations: WorkflowViolation[] = []
  let hasPermissions = false
  let hasPrTarget = false
  let hasPrEvent = false
  let selfHostedLine = 0
  let prHeadCheckoutLine = 0

  for (let index = 0, { length } = lines; index < length; index += 1) {
    const line = lines[index]!
    if (/^permissions\s*:/u.test(line)) {
      hasPermissions = true
    }
    if (WRITE_ALL_PERMS_RE.test(line)) {
      violations.push({
        file: relFile,
        line: index + 1,
        rule: 'broad-write-permissions',
        message:
          'Workflow grants "permissions: write-all"; declare explicit least-privilege permissions instead.',
      })
    }
    const isComment = line.trimStart().startsWith('#')
    if (!isComment && PR_TARGET_RE.test(line)) {
      hasPrTarget = true
    }
    if (!isComment && WORKFLOW_PR_EVENT_RE.test(line)) {
      hasPrEvent = true
    }
    if (!isComment && WORKFLOW_SELF_HOSTED_RE.test(line)) {
      selfHostedLine = index + 1
    }
    if (!isComment && WORKFLOW_HTTP_DOWNLOAD_RE.test(line)) {
      violations.push({
        file: relFile,
        line: index + 1,
        rule: 'workflow-plaintext-http-download',
        message:
          'Downloading remote content over plaintext http:// with curl/wget in CI is forbidden; use https://.',
      })
    }
    if (!isComment && PR_HEAD_REF_RE.test(line)) {
      prHeadCheckoutLine = index + 1
    }
    if (!isComment && WORKFLOW_CURL_PIPE_RE.test(line)) {
      violations.push({
        file: relFile,
        line: index + 1,
        rule: 'workflow-curl-pipe-shell',
        message:
          'Piping curl/wget directly into sh/bash in a GitHub Actions workflow is forbidden.',
      })
    }
    if (!isComment && WORKFLOW_TLS_DISABLE_RE.test(line)) {
      violations.push({
        file: relFile,
        line: index + 1,
        rule: 'workflow-tls-disabled',
        message:
          'Disabling TLS verification (`NODE_TLS_REJECT_UNAUTHORIZED=0` or `curl -k/--insecure`) in CI is forbidden.',
      })
    }
    if (!isComment && WORKFLOW_OBFUSCATED_PIPE_RE.test(line)) {
      violations.push({
        file: relFile,
        line: index + 1,
        rule: 'workflow-obfuscated-pipe',
        message:
          'Piping base64-decoded payload directly into sh/bash in CI is forbidden.',
      })
    }
    if (!isComment && WORKFLOW_SSH_MITM_RE.test(line)) {
      violations.push({
        file: relFile,
        line: index + 1,
        rule: 'workflow-ssh-mitm',
        message:
          'Disabling SSH host-key verification (`StrictHostKeyChecking=no`) in CI is forbidden.',
      })
    }
    const usesViolation = checkActionUsesLine(
      relFile,
      line,
      index + 1,
      lockedActionKeys,
    )
    if (usesViolation) {
      violations.push(usesViolation)
    }
  }

  violations.push(...checkRunAndIfBlocks(relFile, lines))

  if (!hasPermissions) {
    violations.push({
      file: relFile,
      line: 1,
      rule: 'missing-permissions-block',
      message:
        'Workflow is missing a top-level permissions: block (declare least privilege explicitly).',
    })
  }
  if (hasPrTarget && prHeadCheckoutLine > 0) {
    violations.push({
      file: relFile,
      line: prHeadCheckoutLine,
      rule: 'unsafe-pull-request-target-checkout',
      message:
        'Workflow combines pull_request_target with untrusted PR head ref checkout.',
    })
  }
  if (hasPrEvent && selfHostedLine > 0) {
    violations.push({
      file: relFile,
      line: selfHostedLine,
      rule: 'workflow-self-hosted-pr',
      message:
        'Running a self-hosted runner on untrusted pull_request/pull_request_target events risks persistent host compromise.',
    })
  }

  return violations
}

function collectWorkflowFilesInDir(
  rootDir: string,
  workflowsRelDir: string,
  index: ReturnType<typeof getActiveRepoFileIndex>,
): string[] {
  const rawNormalizedDir = toPosix(workflowsRelDir)
    .replace(/^(?:\.\/)+/u, '')
    .replace(/\/+$/u, '')
  const normalizedDir = rawNormalizedDir === '.' ? '' : rawNormalizedDir
  if (index) {
    return (index.dirChildren.get(normalizedDir) ?? [])
      .filter(item => item.base.endsWith('.yml') || item.base.endsWith('.yaml'))
      .map(item => item.rel)
      .toSorted()
  }
  const absDir = path.resolve(rootDir, workflowsRelDir)
  if (!existsSync(absDir)) {
    return []
  }
  return readdirSync(absDir)
    .filter(name => name.endsWith('.yml') || name.endsWith('.yaml'))
    .toSorted()
    .map(name => (normalizedDir ? `${normalizedDir}/${name}` : name))
}

function discoverPackageWorkflowDirs(rootDir: string): string[] {
  const packagesDir = path.resolve(rootDir, 'packages')
  if (!existsSync(packagesDir)) {
    return []
  }
  const dirs: string[] = []
  try {
    for (const entry of readdirSync(packagesDir, {
      withFileTypes: true,
    }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) {
        continue
      }
      const wfDir = path.join(packagesDir, entry.name, 'github', 'workflows')
      if (existsSync(wfDir)) {
        dirs.push(`packages/${entry.name}/github/workflows`)
      }
    }
  } catch {
    // Ignore unreadable packages directory.
  }
  return dirs
}

export function discoverTemplateWorkflowDirs(rootDir: string): string[] {
  const templateRoot = path.resolve(rootDir, 'template')
  if (!existsSync(templateRoot)) {
    return []
  }
  const dirs: string[] = []
  const stack: Array<{ abs: string; rel: string }> = [
    { abs: templateRoot, rel: 'template' },
  ]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let entries
    try {
      entries = readdirSync(cur.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules') {
        continue
      }
      const nextRel = `${cur.rel}/${entry.name}`
      const nextAbs = path.join(cur.abs, entry.name)
      if (nextRel.endsWith('/.github/workflows')) {
        dirs.push(nextRel)
      } else {
        stack.push({ abs: nextAbs, rel: nextRel })
      }
    }
  }
  return dirs.toSorted()
}

export function countWorkflowAllowRuns(rootDir = REPO_ROOT): number {
  const index = getActiveRepoFileIndex(rootDir)
  const targetDirs = [
    '.github/workflows',
    ...discoverPackageWorkflowDirs(rootDir),
    ...discoverTemplateWorkflowDirs(rootDir),
  ]
  let count = 0
  for (const dirRel of targetDirs) {
    const relFiles = collectWorkflowFilesInDir(rootDir, dirRel, index)
    for (const relFile of relFiles) {
      const lines = readTextCached(rootDir, relFile).split('\n')
      for (let i = 0, { length } = lines; i < length; i += 1) {
        if (ALLOW_RUN_RE.test(lines[i]!)) {
          count += 1
        }
      }
    }
  }
  return count
}

export function checkShipAndTemplateWorkflowLongRuns(
  rootDir = REPO_ROOT,
  maxRunLines = DEFAULT_MAX_WORKFLOW_RUN_LINES,
): WorkflowsCheckSummary {
  const index = getActiveRepoFileIndex(rootDir)
  const targetDirs = [
    ...discoverPackageWorkflowDirs(rootDir),
    ...discoverTemplateWorkflowDirs(rootDir),
  ]
  const violations: WorkflowViolation[] = []
  let checkedWorkflows = 0
  for (const dirRel of targetDirs) {
    const relFiles = collectWorkflowFilesInDir(rootDir, dirRel, index)
    checkedWorkflows += relFiles.length
    for (const relFile of relFiles) {
      const lines = readTextCached(rootDir, relFile).split('\n')
      const hits = checkRunAndIfBlocks(
        relFile,
        lines,
        maxRunLines,
        true,
      ).filter(v => v.rule === 'thin-workflows')
      violations.push(...hits)
    }
  }
  return {
    ok: violations.length === 0,
    checkedWorkflows,
    violations,
  }
}

export function checkWorkflows(
  rootDir = REPO_ROOT,
  workflowsRelDir?: string,
): WorkflowsCheckSummary {
  const index = getActiveRepoFileIndex(rootDir)
  const targetDirs =
    workflowsRelDir !== undefined
      ? [workflowsRelDir]
      : ['.github/workflows', ...discoverPackageWorkflowDirs(rootDir)]

  const violations: WorkflowViolation[] = []
  let checkedWorkflows = 0
  for (const dirRel of targetDirs) {
    const rawNormalizedDir = toPosix(dirRel)
      .replace(/^(?:\.\/)+/u, '')
      .replace(/\/+$/u, '')
    const normalizedDir = rawNormalizedDir === '.' ? '' : rawNormalizedDir
    const relFiles = collectWorkflowFilesInDir(rootDir, dirRel, index)
    checkedWorkflows += relFiles.length
    if (relFiles.length === 0) {
      continue
    }
    const lockRel = normalizedDir
      ? `${normalizedDir}/actions.lock`
      : 'actions.lock'
    const hasActionsLock = existsSync(path.resolve(rootDir, lockRel))
    const lockedByWorkflow = hasActionsLock
      ? parseActionsLockPinnedRefs(readTextCached(rootDir, lockRel))
      : undefined
    const cleanScope = hasActionsLock
      ? undefined
      : openCleanBlobScope(rootDir, index, 'workflows:4')
    for (const relFile of relFiles) {
      if (cleanScope?.isClean(relFile)) {
        continue
      }
      const hits = checkWorkflowText(
        relFile,
        readTextCached(rootDir, relFile),
        lockedByWorkflow?.get(toPosix(relFile).replace(/^(?:\.\/)+/u, '')),
      )
      if (hits.length === 0) {
        cleanScope?.markClean(relFile)
      } else {
        violations.push(...hits)
      }
    }
    cleanScope?.flush()
  }
  if (workflowsRelDir === undefined) {
    for (const dirRel of discoverTemplateWorkflowDirs(rootDir)) {
      const relFiles = collectWorkflowFilesInDir(rootDir, dirRel, index)
      checkedWorkflows += relFiles.length
      for (const relFile of relFiles) {
        const lines = readTextCached(rootDir, relFile).split('\n')
        const hits = checkRunAndIfBlocks(
          relFile,
          lines,
          DEFAULT_MAX_WORKFLOW_RUN_LINES,
          true,
        ).filter(v => v.rule === 'thin-workflows')
        violations.push(...hits)
      }
    }
  }
  return {
    ok: violations.length === 0,
    checkedWorkflows,
    violations: violations.map(v => ({
      fixCommand: 'node packages/check/codify/check-workflows.mts --json',
      ...v,
    })),
  }
}

export function runCheckWorkflowsCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = args.includes('--ship-and-template-runs')
    ? checkShipAndTemplateWorkflowLongRuns(rootDir)
    : checkWorkflows(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Workflows check passed (${summary.checkedWorkflows} workflow(s) verified).`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Verify GitHub Actions workflows pin third-party actions to 40-char SHAs and declare least-privilege permissions',
  help: 'Usage: node packages/check/codify/check-workflows.mts [--ship-and-template-runs] [--json]',
  intents: ['check workflows', 'run security scan on workflows'],
  json: 'native',
  mutates: false,
  replaces: ['actionlint', 'zizmor'],
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckWorkflowsCli, meta)
}

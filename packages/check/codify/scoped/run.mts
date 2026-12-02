#!/usr/bin/env node
// max-file-lines: cli-script: changed-file scoped checker dispatch across codify rules
/**
 * @file Changed-file scoped runner for fast pre-commit / CI enforcement: maps
 *   modified/staged file paths to the exact relevant codify checkers and
 *   runs file-scoped checks ONLY on the matching changed files (zero full-repo
 *   walks on typical commits).
 */

import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

import {
  isAgentsIndexPath,
  scanAgentsBulletIndexLines,
} from '../agents-index-rules.mts'
import { checkAgentsIndex } from '../checks/agents-index.mts'
import { checkAstGrepConfig } from '../checks/ast-grep-config.mts'
import {
  checkBinarySigning,
  checkBinarySigningSource,
  isBinarySigningScannedFile,
} from '../checks/binary-signing.mts'
import { checkCrossFileParity } from '../checks/cross-file-parity.mts'
import { checkDockerHygiene } from '../checks/docker-hygiene.mts'
import { checkDockerignore } from '../checks/dockerignore.mts'
import {
  checkExplicitStateMachineSource,
  checkExplicitStateMachines,
} from '../checks/explicit-state-machines.mts'
import { checkFileSizeText, checkFileSizes } from '../checks/file-size.mts'
import { checkGitignore } from '../checks/gitignore.mts'
import { checkGhcr, checkGhcrText, isGhcrScannedFile } from '../checks/ghcr.mts'
import { checkJsonIntegrity } from '../checks/json-integrity.mts'
import { checkLinterConfig } from '../checks/linter-config.mts'
import {
  checkMarkdownHygiene,
  checkMarkdownHygieneText,
} from '../checks/markdown-hygiene.mts'
import { checkMarkdownlintConfig } from '../checks/markdownlint-config.mts'
import {
  checkBarrelFileText,
  checkNoBarrelFiles,
  collectPackageEntrypoints,
} from '../checks/no-barrel-files.mts'
import { checkPackageScripts } from '../checks/package-scripts.mts'
import { checkPackageSecurity } from '../checks/package-security.mts'
import { checkPrettierIgnore } from '../checks/prettier-ignore.mts'
import { scanMarkdownText, scanProseRecipes } from '../checks/prose-recipes.mts'
import {
  checkRolldownConfig,
  checkRolldownConfigText,
} from '../checks/rolldown-config.mts'
import {
  checkScriptImports,
  checkScriptImportsText,
} from '../checks/script-imports.mts'
import { checkSecrets, scanSecretsText } from '../checks/secrets.mts'
import { checkSkillsCatalog } from '../checks/skills.mts'
import { checkTazeConfig } from '../checks/taze-config.mts'
import {
  checkTimelessDocs,
  checkTimelessDocsText,
} from '../checks/timeless-docs.mts'
import { checkTsconfigs } from '../checks/tsconfig.mts'
import { checkUpstream } from '../checks/upstream.mts'
import { checkVitestConfig } from '../checks/vitest-config.mts'
import { checkWorkflows } from '../checks/workflows.mts'
import { checkWorkspaceSoak } from '../checks/workspace-soak.mts'
import { checkDeclarativeRulePacks } from '../rules/packs.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { readFlagValue, toPosix, withRepoFileIndex } from '../shared.mts'
import {
  checkSourceInvariants,
  checkSourceInvariantsText,
} from '../invariants/run.mts'

const SECRET_FILE_EXT_RE = /\.(?:mts|mjs|ts|js|md|yml|yaml|json)$/u
const MAX_SCOPED_SECRET_BYTES = 2 * 1024 * 1024

export interface ScopedCheckEntry {
  id: string
  group: 'pulk' | 'security' | 'ci' | 'infra' | 'parity' | 'js'
  repoWide?: boolean
  matches: (filePath: string) => boolean
  run: (
    rootDir: string,
    matchedFiles?: readonly string[],
  ) => { ok: boolean; violations: readonly unknown[] }
}

function runScopedFileSizes(
  rootDir: string,
  matchedFiles?: readonly string[],
): { ok: boolean; violations: readonly unknown[] } {
  if (!matchedFiles || matchedFiles.length === 0) {
    return checkFileSizes(rootDir)
  }
  const violations: unknown[] = []
  for (const rel of matchedFiles) {
    if (
      !rel.endsWith('.mts') ||
      rel.endsWith('.test.mts') ||
      rel.endsWith('.generated.mts')
    ) {
      continue
    }
    const abs = path.resolve(rootDir, rel)
    if (!existsSync(abs)) {
      continue
    }
    const hit = checkFileSizeText(rel, readFileSync(abs, 'utf8'))
    if (hit) {
      violations.push(hit)
    }
  }
  return { ok: violations.length === 0, violations }
}

function runScopedSecrets(
  rootDir: string,
  matchedFiles?: readonly string[],
): { ok: boolean; violations: readonly unknown[] } {
  if (!matchedFiles || matchedFiles.length === 0) {
    return checkSecrets(rootDir)
  }
  const violations: unknown[] = []
  for (const rel of matchedFiles) {
    if (!SECRET_FILE_EXT_RE.test(rel) || rel.endsWith('.test.mts')) {
      continue
    }
    const abs = path.resolve(rootDir, rel)
    if (!existsSync(abs) || statSync(abs).size > MAX_SCOPED_SECRET_BYTES) {
      continue
    }
    violations.push(...scanSecretsText(rel, readFileSync(abs, 'utf8')))
  }
  return { ok: violations.length === 0, violations }
}

function runScopedRolldown(
  rootDir: string,
  matchedFiles?: readonly string[],
): { ok: boolean; violations: readonly unknown[] } {
  if (!matchedFiles || matchedFiles.length === 0) {
    return checkRolldownConfig(rootDir)
  }
  const violations: unknown[] = []
  for (const rel of matchedFiles) {
    if (!/\.config\.(?:mts|ts|mjs|js)$/u.test(rel)) {
      continue
    }
    const abs = path.resolve(rootDir, rel)
    if (!existsSync(abs)) {
      continue
    }
    violations.push(...checkRolldownConfigText(rel, readFileSync(abs, 'utf8')))
  }
  return { ok: violations.length === 0, violations }
}

const SCOPED_SOURCE_EXT_RE = /\.[cm]?[jt]s$/u
const SKIP_SCOPED_SOURCE_RE =
  /(?:\/vendor\/|\.(?:generated|validator|test|spec|d)\.[cm]?[jt]s$|(?:^|\/)(?:source-invariants(?:-rules(?:-extra|-extended|-pass\d+)?|-fix(?:-helpers|-extra|-pass\d+)?)?|check-code-hygiene)\.mts$|packages\/check\/codify\/(?:invariants\/(?:run|rules(?:\/.*)?|fix(?:\/.*)?)|checks\/code-hygiene)\.mts$)/u

function isScopedSourceFile(rel: string): boolean {
  return (
    SCOPED_SOURCE_EXT_RE.test(rel) &&
    !SKIP_SCOPED_SOURCE_RE.test(rel) &&
    (rel.startsWith('src/') ||
      rel.startsWith('scripts/') ||
      rel.startsWith('packages/check/'))
  )
}

export const SCOPED_CHECKS: readonly ScopedCheckEntry[] = [
  {
    id: 'agents-index',
    group: 'pulk',
    repoWide: true,
    matches: f => isAgentsIndexPath(f) || f.startsWith('agents/'),
    run: (rootDir, files) => {
      const base = checkAgentsIndex(rootDir)
      const violations: unknown[] = [...base.violations]
      for (const rel of files ?? []) {
        if (rel === 'AGENTS.md' || !isAgentsIndexPath(rel)) {
          continue
        }
        const abs = path.resolve(rootDir, rel)
        if (!existsSync(abs)) {
          continue
        }
        for (const hit of scanAgentsBulletIndexLines(
          readFileSync(abs, 'utf8'),
        )) {
          violations.push({ path: rel, ...hit })
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'markdown-hygiene',
    group: 'pulk',
    matches: f =>
      f.endsWith('.md') && (f.startsWith('docs/') || f.startsWith('agents/')),
    run: (rootDir, files) => {
      if (!files || files.length === 0) {
        return checkMarkdownHygiene(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of files) {
        const abs = path.resolve(rootDir, rel)
        if (existsSync(abs)) {
          violations.push(
            ...checkMarkdownHygieneText(rel, readFileSync(abs, 'utf8')),
          )
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'prose-recipes',
    group: 'pulk',
    matches: f =>
      f.endsWith('.md') &&
      (f.startsWith('docs/') ||
        f.startsWith('agents/') ||
        f.startsWith('skills/') ||
        f.includes('/SKILL.md')),
    run: (rootDir, files) => {
      if (!files || files.length === 0) {
        return scanProseRecipes(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of files) {
        const abs = path.resolve(rootDir, rel)
        if (existsSync(abs)) {
          violations.push(...scanMarkdownText(rel, readFileSync(abs, 'utf8')))
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'skills',
    group: 'pulk',
    repoWide: true,
    matches: f => f.includes('/SKILL.md') || f.startsWith('skills/'),
    run: rootDir => checkSkillsCatalog(rootDir),
  },
  {
    id: 'workflows',
    group: 'ci',
    matches: f => f.startsWith('.github/workflows/'),
    run: rootDir => checkWorkflows(rootDir),
  },
  {
    id: 'package-security',
    group: 'security',
    matches: f => f === 'package.json' || f.endsWith('/package.json'),
    run: (rootDir, files) =>
      checkPackageSecurity(
        rootDir,
        files && files.length > 0 ? files : undefined,
      ),
  },
  {
    id: 'package-scripts',
    group: 'js',
    matches: f => f === 'package.json' || f.endsWith('/package.json'),
    run: rootDir => checkPackageScripts(rootDir),
  },
  {
    id: 'linter-config',
    group: 'js',
    matches: f => f === '.oxlintrc.json' || f.startsWith('.config/oxlint'),
    run: rootDir => checkLinterConfig(rootDir),
  },
  {
    id: 'ast-grep-config',
    group: 'js',
    matches: f =>
      f === 'sgconfig.yml' ||
      f === 'sgconfig.yaml' ||
      f.startsWith('.config/ast-grep/'),
    run: rootDir => checkAstGrepConfig(rootDir),
  },
  {
    id: 'markdownlint-config',
    group: 'pulk',
    matches: f => f.includes('markdownlint'),
    run: rootDir => checkMarkdownlintConfig(rootDir),
  },
  {
    id: 'taze-config',
    group: 'pulk',
    matches: f => f.includes('taze.config') || f.startsWith('.tazerc'),
    run: rootDir => checkTazeConfig(rootDir),
  },
  {
    id: 'vitest-config',
    group: 'js',
    matches: f => f.includes('vitest') && f.includes('.config.'),
    run: rootDir => checkVitestConfig(rootDir),
  },
  {
    id: 'rolldown-config',
    group: 'js',
    matches: f => f.includes('rolldown') || f.includes('rollup'),
    run: (rootDir, files) => runScopedRolldown(rootDir, files),
  },
  {
    id: 'tsconfig',
    group: 'js',
    matches: f => f.includes('tsconfig') && f.endsWith('.json'),
    run: (rootDir, files) =>
      checkTsconfigs(rootDir, files && files.length > 0 ? files : undefined),
  },
  {
    id: 'ignore-files',
    group: 'pulk',
    matches: f =>
      f.endsWith('.gitignore') ||
      f.endsWith('.prettierignore') ||
      f.endsWith('.dockerignore'),
    run: rootDir => {
      const a = checkGitignore(rootDir)
      const b = checkPrettierIgnore(rootDir)
      const c = checkDockerignore(rootDir)
      return {
        ok: a.ok && b.ok && c.ok,
        violations: [...a.violations, ...b.violations, ...c.violations],
      }
    },
  },
  {
    id: 'docker-hygiene',
    group: 'infra',
    repoWide: true,
    matches: f => f.includes('Dockerfile'),
    run: rootDir => checkDockerHygiene(rootDir),
  },
  {
    id: 'workspace-soak',
    group: 'security',
    matches: f => f === 'pnpm-workspace.yaml' || f === 'pnpm-lock.yaml',
    run: rootDir => checkWorkspaceSoak(rootDir),
  },
  {
    id: 'cross-file-parity',
    group: 'parity',
    matches: f =>
      f === '.npmrc' ||
      f === '.mise.toml' ||
      f === '.node-version' ||
      f === 'pnpm-workspace.yaml' ||
      f === '.config/fetch-allowlist.json' ||
      f === '.pulk/scripts/constants/soak.mts',
    run: rootDir => checkCrossFileParity(rootDir),
  },
  {
    id: 'json-integrity',
    group: 'js',
    matches: f => f.endsWith('.json'),
    run: (rootDir, files) =>
      checkJsonIntegrity(
        rootDir,
        files && files.length > 0 ? files : undefined,
      ),
  },
  {
    id: 'script-imports',
    group: 'pulk',
    matches: f =>
      f.endsWith('.mts') &&
      !f.endsWith('.test.mts') &&
      (f.startsWith('scripts/') ||
        f.startsWith('.pulk/scripts/') ||
        f.startsWith('packages/check/') ||
        /^packages\/[^/]+\/scripts\//u.test(f)),
    run: (rootDir, files) => {
      if (!files || files.length === 0) {
        return checkScriptImports(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of files) {
        const abs = path.resolve(rootDir, rel)
        if (!existsSync(abs)) {
          continue
        }
        violations.push(
          ...checkScriptImportsText(rootDir, rel, readFileSync(abs, 'utf8'))
            .violations,
        )
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'source-invariants',
    group: 'js',
    matches: isScopedSourceFile,
    run: (rootDir, files) => {
      if (!files || files.length === 0) {
        return checkSourceInvariants(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of files) {
        const abs = path.resolve(rootDir, rel)
        if (existsSync(abs)) {
          violations.push(
            ...checkSourceInvariantsText(rel, readFileSync(abs, 'utf8')),
          )
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'no-barrel-files',
    group: 'js',
    matches: isScopedSourceFile,
    run: (rootDir, files) => {
      if (!files || files.length === 0) {
        return checkNoBarrelFiles(rootDir)
      }
      const manifests = new Set<string>()
      if (existsSync(path.resolve(rootDir, 'package.json'))) {
        manifests.add('package.json')
      }
      for (const rel of files) {
        const parts = rel.split('/')
        if (parts[0] === 'packages' && parts[1]) {
          const pkgJson = `packages/${parts[1]}/package.json`
          if (existsSync(path.resolve(rootDir, pkgJson))) {
            manifests.add(pkgJson)
          }
        }
      }
      const entrypoints = collectPackageEntrypoints(rootDir, [...manifests])
      const violations: unknown[] = []
      for (const rel of files) {
        const abs = path.resolve(rootDir, rel)
        if (!existsSync(abs)) {
          continue
        }
        violations.push(
          ...checkBarrelFileText(rel, readFileSync(abs, 'utf8'), entrypoints),
        )
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'explicit-state-machines',
    group: 'js',
    matches: isScopedSourceFile,
    run: (rootDir, files) => {
      if (!files || files.length === 0) {
        return checkExplicitStateMachines(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of files) {
        const abs = path.resolve(rootDir, rel)
        if (existsSync(abs)) {
          violations.push(
            ...checkExplicitStateMachineSource(rel, readFileSync(abs, 'utf8')),
          )
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'file-size',
    group: 'pulk',
    matches: f => f.startsWith('packages/check/codify/'),
    run: (rootDir, files) => runScopedFileSizes(rootDir, files),
  },
  {
    id: 'declarative-packs',
    group: 'infra',
    repoWide: true,
    matches: f =>
      /(?:sshd_config|ssh_config|redis\.conf|postgresql\.conf|pg_hba\.conf|otel-collector|\.sops\.ya?ml|dbt_project\.yml|profiles\.yml|traefik\.|envoy\.ya?ml|\.sentryclirc|sentry\.properties|datadog\.ya?ml)$/u.test(
        f,
      ),
    run: rootDir => checkDeclarativeRulePacks(rootDir),
  },
  {
    id: 'timeless-docs',
    group: 'pulk',
    matches: f =>
      f.endsWith('.md') &&
      !f.endsWith('/CHANGELOG.md') &&
      f !== 'CHANGELOG.md' &&
      !f.startsWith('docs/audit/') &&
      (f.startsWith('docs/') ||
        f.startsWith('agents/') ||
        f.startsWith('template/base/universal/docs/') ||
        (f.startsWith('template/base/conditional/') && f.includes('/docs/'))),
    run: (rootDir, files) => {
      if (!files || files.length === 0) {
        return checkTimelessDocs(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of files) {
        const abs = path.resolve(rootDir, rel)
        if (!existsSync(abs)) {
          continue
        }
        violations.push(
          ...checkTimelessDocsText(rel, readFileSync(abs, 'utf8')),
        )
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'ghcr',
    group: 'security',
    matches: isGhcrScannedFile,
    run(rootDir, matchedFiles) {
      if (!matchedFiles || matchedFiles.length === 0) {
        return checkGhcr(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of matchedFiles) {
        const abs = path.resolve(rootDir, rel)
        if (existsSync(abs)) {
          violations.push(...checkGhcrText(rel, readFileSync(abs, 'utf8')))
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'binary-signing',
    group: 'security',
    matches: isBinarySigningScannedFile,
    run(rootDir, matchedFiles) {
      if (!matchedFiles || matchedFiles.length === 0) {
        return checkBinarySigning(rootDir)
      }
      const violations: unknown[] = []
      for (const rel of matchedFiles) {
        const abs = path.resolve(rootDir, rel)
        if (existsSync(abs)) {
          violations.push(
            ...checkBinarySigningSource(rel, readFileSync(abs, 'utf8')),
          )
        }
      }
      return { ok: violations.length === 0, violations }
    },
  },
  {
    id: 'upstream',
    group: 'pulk',
    matches: f => f === '.config/upstream.json' || f.startsWith('data/upstream/'),
    run: rootDir => checkUpstream(rootDir),
  },
  {
    id: 'secrets',
    group: 'security',
    matches: () => true,
    run: (rootDir, files) => runScopedSecrets(rootDir, files),
  },
]

export interface ScopedRunSummary {
  ok: boolean
  changedFiles: string[]
  executedChecks: Array<{ id: string; ok: boolean; violations: number }>
}

export function discoverChangedFiles(
  rootDir = REPO_ROOT,
  stagedOnly = false,
): string[] {
  const gitArgs = stagedOnly
    ? ['diff', '--cached', '--name-only', '--diff-filter=ACMR']
    : ['status', '--porcelain']
  const res = spawnSync('git', gitArgs, { cwd: rootDir, encoding: 'utf8' })
  if (res.status !== 0 || !res.stdout) {
    return []
  }
  const files: string[] = []
  for (const rawLine of res.stdout.split('\n')) {
    if (!rawLine.trim()) {
      continue
    }
    const candidate = stagedOnly ? rawLine.trim() : rawLine.slice(3).trim()
    const clean = candidate.includes(' -> ')
      ? candidate.split(' -> ').pop()!
      : candidate
    files.push(toPosix(clean))
  }
  return [...new Set(files)].toSorted()
}

export function selectScopedChecks(
  changedFiles: readonly string[],
  group?: string,
): ScopedCheckEntry[] {
  return SCOPED_CHECKS.filter(entry => {
    if (group && entry.group !== group) {
      return false
    }
    if (changedFiles.length === 0) {
      return Boolean(group)
    }
    return changedFiles.some(file => entry.matches(file))
  })
}

export function runScopedChecks(
  rootDir = REPO_ROOT,
  options: {
    files?: readonly string[]
    stagedOnly?: boolean
    group?: string
  } = {},
): ScopedRunSummary {
  const changedFiles = options.files
    ? [...options.files].map(toPosix).toSorted()
    : discoverChangedFiles(rootDir, Boolean(options.stagedOnly))
  const selected = selectScopedChecks(changedFiles, options.group)
  const needsRepoIndex = selected.some(entry => entry.repoWide)
  const execute = () =>
    selected.map(entry => {
      const matched =
        changedFiles.length > 0
          ? changedFiles.filter(file => entry.matches(file))
          : undefined
      const res = entry.run(rootDir, matched)
      return { id: entry.id, ok: res.ok, violations: res.violations.length }
    })
  const executedChecks = needsRepoIndex
    ? withRepoFileIndex(rootDir, execute)
    : execute()
  return {
    ok: executedChecks.every(item => item.ok),
    changedFiles,
    executedChecks,
  }
}

export function runScopedChecksCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  if (args.includes('--list-checks')) {
    for (const entry of SCOPED_CHECKS) {
      console.log(`${entry.id}\t[${entry.group}]`)
    }
    return 0
  }
  const filesArg = readFlagValue(args, '--files')
  const groupArg = readFlagValue(args, '--group')
  const stagedOnly = args.includes('--staged')
  const files = filesArg
    ? filesArg
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : undefined
  const summary = runScopedChecks(rootDir, {
    ...(files ? { files } : {}),
    stagedOnly,
    ...(groupArg ? { group: groupArg } : {}),
  })
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Scoped checks passed (${summary.executedChecks.length} check(s) for ${summary.changedFiles.length} changed file(s)).`,
    )
  } else {
    for (const item of summary.executedChecks) {
      if (!item.ok) {
        console.error(`FAIL [${item.id}]: ${item.violations} violation(s).`)
      }
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Run only codify checks affected by staged or changed files (--staged, --files a,b, --group <g>, --list-checks)',
  help: 'Usage: node scoped-runner.mts [--staged] [--files a,b] [--group <group>] [--list-checks] [--json]',
  json: 'native',
  mutates: false,
  intents: [
    'run only codify checks affected by staged or changed files',
    'run scoped codify checks on changed files',
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runScopedChecksCli, meta)
}

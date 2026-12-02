#!/usr/bin/env node
// max-file-lines: autofix-engine: deterministic mechanical autofixers and structured violation fix dispatch
/**
 * @file Safe, deterministic autofix engine for mechanical code-is-law
 *   violations: normalizes LF/slashes/duplicates in ignore files, prunes
 *   expired/stale/duplicate pnpm soak exclusions, syncs derived
 *   `allowDomains` in `.config/fetch-allowlist.json`, and refreshes stale
 *   `data/scripts-catalog.generated.json` when present.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
  CODE_IS_LAW_BUNDLE_REL,
  CODE_IS_LAW_ROLLDOWN_CONFIG_REL,
  buildCodeIsLawBundle,
} from './build-bundle.mts'
import {
  DEFAULT_CATALOG_PATH,
  buildScriptCatalog,
  isCatalogCurrent,
  renderCatalogJson,
} from './catalog.mts'
import { DEFAULT_ACTIONS_REGISTRY, buildActionsRegistry } from './route.mts'
import { checkAgentsIndex } from './check-agents-index.mts'
import { checkCodifyWiring } from './check-codify-wiring.mts'
import { checkCrossFileParity } from './check-cross-file-parity.mts'
import { checkDockerignore } from './check-dockerignore.mts'
import { checkFileSizes } from './check-file-size.mts'
import { checkGhcr } from './check-ghcr.mts'
import { checkGitignore } from './check-gitignore.mts'
import { checkLinterConfig } from './check-linter-config.mts'
import { checkLockstep } from './check-lockstep.mts'
import { checkMarkdownHygiene } from './check-markdown-hygiene.mts'
import { checkNodeImports } from './check-node-imports.mts'
import { checkNpmignore } from './check-npmignore.mts'
import { checkScriptOutputs } from './check-outputs.mts'
import { checkOxfmtConfig } from './check-oxfmt-config.mts'
import { checkWorkspacePackageExports } from './check-package-exports.mts'
import { checkPnpmWorkspace } from './check-pnpm-workspace.mts'
import { checkPrettierIgnore } from './check-prettier-ignore.mts'
import { scanProseRecipes } from './check-prose-recipes.mts'
import { checkScriptImports } from './check-script-imports.mts'
import { checkSvgHygiene } from './check-svg-hygiene.mts'
import { checkTestWiring } from './check-test-wiring.mts'
import { checkTimelessDocs, fixTimelessDocs } from './check-timeless-docs.mts'
import { checkWorkflows } from './check-workflows.mts'
import {
  checkWorkspaceSoak,
  pruneSoakExcludes,
} from './check-workspace-soak.mts'
import { migratePnpmWorkspaceText } from './pnpm-workspace-migrate.mts'
import { REPO_ROOT, isMainModule, runMain } from './runtime.mts'
import type { ScriptMeta } from './runtime.mts'
import type { ViolationFix } from './rule-engine.mts'
import { readFlagValue } from './shared.mts'
import { fixSourceInvariants } from './source-invariants.mts'

export type { ViolationFix }

export interface FixAction {
  file: string
  fixer:
    | 'normalize-ignore-file'
    | 'prune-workspace-soak'
    | 'migrate-pnpm-workspace'
    | 'sync-fetch-allowlist'
    | 'refresh-script-catalog'
    | 'refresh-actions-registry'
    | 'rebuild-codify-bundles'
    | 'clean-timeless-docs'
    | 'fix-source-invariants'
    | 'run-fix-command'
    | 'run-structured-fix'
  applied: boolean
  detail: string
}

export interface AutofixSummary {
  ok: boolean
  dryRun: boolean
  changedCount: number
  actions: FixAction[]
}

const IGNORE_FILES = [
  '.gitignore',
  '.prettierignore',
  '.config/.prettierignore',
  '.dockerignore',
  '.npmignore',
]

export function normalizeIgnoreFileContent(raw: string): string {
  const lf = raw.replace(/\r\n/gu, '\n')
  const seen = new Set<string>()
  const out: string[] = []
  for (const line of lf.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      out.push(line)
      continue
    }
    const normalized = trimmed.includes('\\') ? line.replace(/\\/gu, '/') : line
    const key = normalized.trim()
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    out.push(normalized)
  }
  return out.join('\n')
}

function fixIgnoreFiles(
  rootDir: string,
  dryRun: boolean,
  actions: FixAction[],
): void {
  for (const rel of IGNORE_FILES) {
    const abs = path.resolve(rootDir, rel)
    if (!existsSync(abs)) {
      continue
    }
    const before = readFileSync(abs, 'utf8')
    const after = normalizeIgnoreFileContent(before)
    if (after !== before) {
      if (!dryRun) {
        writeFileSync(abs, after, 'utf8')
      }
      actions.push({
        file: rel,
        fixer: 'normalize-ignore-file',
        applied: !dryRun,
        detail: 'Normalized LF/slashes and deduplicated ignore patterns.',
      })
    }
  }
}

function fixWorkspaceYaml(
  rootDir: string,
  dryRun: boolean,
  today: string | undefined,
  actions: FixAction[],
): void {
  const wsPath = path.resolve(rootDir, 'pnpm-workspace.yaml')
  if (!existsSync(wsPath)) {
    return
  }
  const lockPath = path.resolve(rootDir, 'pnpm-lock.yaml')
  const lockText = existsSync(lockPath) ? readFileSync(lockPath, 'utf8') : ''
  const rawWs = readFileSync(wsPath, 'utf8')
  const soak = pruneSoakExcludes(rawWs, lockText, today ? { today } : {})
  let currentWs = rawWs
  if (soak.changed) {
    currentWs = soak.updatedYaml
    actions.push({
      file: 'pnpm-workspace.yaml',
      fixer: 'prune-workspace-soak',
      applied: !dryRun,
      detail: `Pruned ${soak.removedCount} expired/stale/duplicate soak exclusion(s).`,
    })
  }
  const migrated = migratePnpmWorkspaceText(currentWs)
  if (migrated.changed) {
    currentWs = migrated.updated
    actions.push({
      file: 'pnpm-workspace.yaml',
      fixer: 'migrate-pnpm-workspace',
      applied: !dryRun,
      detail: `Migrated pnpm-workspace.yaml to pnpm 13-aligned config (${migrated.changes.join(', ')}).`,
    })
  }
  if (!dryRun && currentWs !== rawWs) {
    writeFileSync(wsPath, currentWs, 'utf8')
  }
}

function fixFetchAllowlist(
  rootDir: string,
  dryRun: boolean,
  actions: FixAction[],
): void {
  const rel = '.config/fetch-allowlist.json'
  const abs = path.resolve(rootDir, rel)
  if (!existsSync(abs)) return
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(abs, 'utf8'))
  } catch {
    return
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const doc = parsed as Record<string, unknown>
  if (!Array.isArray(doc['hosts']) || !Array.isArray(doc['allowDomains']))
    return
  const expected = [
    ...new Set(
      doc['hosts']
        .filter((e): e is { host: string } => {
          const rec =
            e && typeof e === 'object' ? (e as Record<string, unknown>) : null
          return (
            typeof rec?.['host'] === 'string' &&
            Array.isArray(rec['scopes']) &&
            rec['scopes'].includes('runtime')
          )
        })
        .map(entry => entry.host),
    ),
  ].toSorted()
  const actual = [
    ...new Set(
      doc['allowDomains'].filter((d): d is string => typeof d === 'string'),
    ),
  ].toSorted()
  if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    if (!dryRun) {
      writeFileSync(
        abs,
        `${JSON.stringify({ ...doc, allowDomains: expected }, null, 2)}\n`,
        'utf8',
      )
    }
    actions.push({
      file: rel,
      fixer: 'sync-fetch-allowlist',
      applied: !dryRun,
      detail: 'Synchronized derived allowDomains with runtime-scoped hosts.',
    })
  }
}

function isRegisteredScriptOutput(rootDir: string, relOutput: string): boolean {
  const manifestPath = path.resolve(rootDir, '.config/script-outputs.json')
  if (!existsSync(manifestPath)) {
    return false
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      outputs?: Array<{ output?: string }>
    }
    return (parsed.outputs ?? []).some(entry => entry.output === relOutput)
  } catch {
    return false
  }
}

function refreshGeneratedJson(
  rootDir: string,
  spec: {
    relPath: string
    fixer: 'refresh-script-catalog' | 'refresh-actions-registry'
    label: string
    render: () => string
  },
  dryRun: boolean,
  actions: FixAction[],
): void {
  const abs = path.resolve(rootDir, spec.relPath)
  const exists = existsSync(abs)
  if (!exists && !isRegisteredScriptOutput(rootDir, spec.relPath)) {
    return
  }
  const existing = exists ? readFileSync(abs, 'utf8') : ''
  const expected = spec.render()
  if (exists && isCatalogCurrent(existing, expected, false)) {
    return
  }
  if (!dryRun) {
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, expected, 'utf8')
  }
  actions.push({
    file: spec.relPath,
    fixer: spec.fixer,
    applied: !dryRun,
    detail: `${exists ? 'Refreshed stale' : 'Generated missing'} ${spec.label} JSON.`,
  })
}

function fixCodifyBundles(
  rootDir: string,
  dryRun: boolean,
  actions: FixAction[],
): void {
  if (!existsSync(path.resolve(rootDir, CODE_IS_LAW_ROLLDOWN_CONFIG_REL))) {
    return
  }
  const check = buildCodeIsLawBundle(rootDir, { checkOnly: true })
  if (check.ok) {
    return
  }
  const res = dryRun ? check : buildCodeIsLawBundle(rootDir)
  actions.push({
    file: res.bundlePath || CODE_IS_LAW_BUNDLE_REL,
    fixer: 'rebuild-codify-bundles',
    applied: !dryRun && res.ok,
    detail: dryRun
      ? 'Would rebuild stale codify bundles via Rolldown.'
      : res.ok
        ? 'Rebuilt stale codify bundles via Rolldown.'
        : `Failed to rebuild codify bundles: ${res.reason ?? 'unknown error'}`,
  })
}

function fixTimelessDocFiles(
  rootDir: string,
  dryRun: boolean,
  actions: FixAction[],
): void {
  const result = fixTimelessDocs(rootDir, { dryRun })
  for (let i = 0, { length } = result.changedFiles; i < length; i += 1) {
    const rel = result.changedFiles[i]!
    actions.push({
      file: rel,
      fixer: 'clean-timeless-docs',
      applied: !dryRun,
      detail: 'Stripped dated doc stamps and non-timeless prose labels.',
    })
  }
}

function fixSourceInvariantFiles(
  rootDir: string,
  dryRun: boolean,
  actions: FixAction[],
): void {
  const summary = fixSourceInvariants(rootDir, { dryRun })
  for (let i = 0, { length } = summary.results; i < length; i += 1) {
    const res = summary.results[i]!
    if (!res.changed) {
      continue
    }
    const rules = [...new Set(res.fixes.map(f => f.rule))].toSorted().join(', ')
    actions.push({
      file: res.file,
      fixer: 'fix-source-invariants',
      applied: !dryRun,
      detail: `Applied ${res.fixes.length} mechanical source-invariant fix(es) (${rules}).`,
    })
  }
}

const ALLOWED_SCRIPT_CMD_RE =
  /^node\s+((?:packages|scripts|\.pulk\/scripts)\/[A-Za-z0-9_./-]+\.(?:mts|mjs|js))(?:\s|$)/u
const ALLOWED_PNPM_CMD_RE = /^pnpm\s+run\s+[A-Za-z0-9:_-]+(?:\s|$)/u

function isSafeRepoScript(rootDir: string, target: string): boolean {
  if (target.includes('\\') || target.split('/').includes('..')) {
    return false
  }
  const rootAbs = path.resolve(rootDir)
  const abs = path.resolve(rootAbs, target)
  const rel = path.relative(rootAbs, abs)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return false
  }
  return existsSync(abs)
}

export function isAllowedFixCommand(cmd: string, rootDir: string): boolean {
  if (/[;&|`$()<>]/u.test(cmd)) {
    return false
  }
  const scriptMatch = ALLOWED_SCRIPT_CMD_RE.exec(cmd)
  if (scriptMatch) {
    if (scriptMatch[1] === 'packages/check/codify/fixers.mts') {
      return false
    }
    return isSafeRepoScript(rootDir, scriptMatch[1]!)
  }
  return ALLOWED_PNPM_CMD_RE.test(cmd)
}

export function executeFixCommands(
  rootDir: string,
  dryRun: boolean,
  fixCommands: readonly string[],
  actions: FixAction[],
): void {
  const seen = new Set<string>()
  for (const raw of fixCommands) {
    const cmd = raw.trim()
    if (!cmd || seen.has(cmd)) {
      continue
    }
    seen.add(cmd)
    if (!isAllowedFixCommand(cmd, rootDir)) {
      actions.push({
        file: cmd,
        fixer: 'run-fix-command',
        applied: false,
        detail: `Rejected fixCommand outside committed-script / pnpm-run allowlist: ${cmd}`,
      })
      continue
    }
    if (dryRun) {
      actions.push({
        file: cmd,
        fixer: 'run-fix-command',
        applied: false,
        detail: `Would execute fixCommand: ${cmd}`,
      })
      continue
    }
    const parts = cmd.split(/\s+/u)
    const bin = parts[0]!
    const cmdArgs = parts.slice(1)
    const res = spawnSync(bin, cmdArgs, {
      cwd: rootDir,
      encoding: 'utf8',
    })
    actions.push({
      file: cmd,
      fixer: 'run-fix-command',
      applied: res.status === 0,
      detail:
        res.status === 0
          ? `Executed fixCommand: ${cmd}`
          : `fixCommand failed (exit ${res.status ?? 1}): ${cmd}`,
    })
  }
}

const ALLOWED_SCRIPT_PATH_RE =
  /^(?:packages|scripts|\.pulk\/scripts)\/[A-Za-z0-9_./-]+\.(?:mts|mjs|js)$/u
const SAFE_ARG_RE = /^[A-Za-z0-9_.:/@=+-]+$/u

export function isAllowedFixArgv(
  argv: readonly string[],
  rootDir: string,
): boolean {
  if (argv.length < 2) {
    return false
  }
  for (const token of argv) {
    if (!token || !SAFE_ARG_RE.test(token)) {
      return false
    }
  }
  const [bin, target, third] = argv
  if (bin === 'node' && target && ALLOWED_SCRIPT_PATH_RE.test(target)) {
    if (target === 'packages/check/codify/fixers.mts') {
      return false
    }
    return isSafeRepoScript(rootDir, target)
  }
  if (
    bin === 'pnpm' &&
    target === 'run' &&
    third &&
    /^[A-Za-z0-9:_-]+$/u.test(third)
  ) {
    return true
  }
  return false
}

export function executeStructuredFixes(
  rootDir: string,
  dryRun: boolean,
  fixes: readonly ViolationFix[],
  actions: FixAction[],
): void {
  const seen = new Set<string>()
  for (const fix of fixes) {
    if (!fix.safe || fix.command.length === 0) {
      continue
    }
    const key = fix.command.join(' ')
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    if (!isAllowedFixArgv(fix.command, rootDir)) {
      actions.push({
        file: key,
        fixer: 'run-structured-fix',
        applied: false,
        detail: `Rejected structured fix outside allowlist: ${key}`,
      })
      continue
    }
    if (dryRun) {
      actions.push({
        file: key,
        fixer: 'run-structured-fix',
        applied: false,
        detail: `Would execute safe structured fix: ${key}`,
      })
      continue
    }
    const [bin, ...cmdArgs] = fix.command
    const res = spawnSync(bin!, cmdArgs, {
      cwd: rootDir,
      encoding: 'utf8',
    })
    actions.push({
      file: key,
      fixer: 'run-structured-fix',
      applied: res.status === 0,
      detail:
        res.status === 0
          ? `Executed safe structured fix: ${key}`
          : `Structured fix failed (exit ${res.status ?? 1}): ${key}`,
    })
  }
}

export function runSafeAutofixers(
  rootDir = REPO_ROOT,
  options: {
    dryRun?: boolean
    today?: string
    fixCommands?: readonly string[]
    fixes?: readonly ViolationFix[]
  } = {},
): AutofixSummary {
  const dryRun = Boolean(options.dryRun)
  const actions: FixAction[] = []
  fixIgnoreFiles(rootDir, dryRun, actions)
  fixWorkspaceYaml(rootDir, dryRun, options.today, actions)
  fixFetchAllowlist(rootDir, dryRun, actions)
  fixTimelessDocFiles(rootDir, dryRun, actions)
  fixSourceInvariantFiles(rootDir, dryRun, actions)
  for (const spec of [
    {
      relPath: DEFAULT_CATALOG_PATH,
      fixer: 'refresh-script-catalog' as const,
      label: 'script catalog',
      render: () => renderCatalogJson(buildScriptCatalog(rootDir)),
    },
    {
      relPath: DEFAULT_ACTIONS_REGISTRY,
      fixer: 'refresh-actions-registry' as const,
      label: 'actions registry',
      render: () =>
        `${JSON.stringify(buildActionsRegistry(rootDir), null, 2)}\n`,
    },
  ]) {
    refreshGeneratedJson(rootDir, spec, dryRun, actions)
  }
  fixCodifyBundles(rootDir, dryRun, actions)
  if (options.fixes?.length) {
    executeStructuredFixes(rootDir, dryRun, options.fixes, actions)
  }
  if (options.fixCommands?.length) {
    executeFixCommands(rootDir, dryRun, options.fixCommands, actions)
  }
  return {
    ok: dryRun || actions.every(action => action.applied),
    dryRun,
    changedCount: actions.length,
    actions,
  }
}

export const AUTOFIX_WIRED_CHECKERS: readonly string[] = [
  'check-agents-index.mts',
  'check-codify-wiring.mts',
  'check-cross-file-parity.mts',
  'check-dockerignore.mts',
  'check-file-size.mts',
  'check-ghcr.mts',
  'check-gitignore.mts',
  'check-linter-config.mts',
  'check-lockstep.mts',
  'check-markdown-hygiene.mts',
  'check-node-imports.mts',
  'check-npmignore.mts',
  'check-outputs.mts',
  'check-oxfmt-config.mts',
  'check-package-exports.mts',
  'check-pnpm-workspace.mts',
  'check-prettier-ignore.mts',
  'check-prose-recipes.mts',
  'check-script-imports.mts',
  'check-svg-hygiene.mts',
  'check-test-wiring.mts',
  'check-timeless-docs.mts',
  'check-workflows.mts',
  'check-workspace-soak.mts',
]

export function collectViolationRemediations(rootDir: string): {
  fixes: ViolationFix[]
  fixCommands: string[]
} {
  const fixes: ViolationFix[] = []
  const fixCommands: string[] = []
  if (existsSync(path.join(rootDir, '.config/script-outputs.json'))) {
    for (const item of checkScriptOutputs(rootDir).results) {
      if (!item.ok) {
        if (item.fix?.safe) {
          fixes.push(item.fix)
        } else if (item.generator) {
          fixes.push({ command: ['node', item.generator], safe: true })
        }
        if (item.fixCommand) {
          fixCommands.push(item.fixCommand)
        } else if (item.generator) {
          fixCommands.push(`node ${item.generator}`)
        }
      }
    }
  }
  const summaries: Array<{
    violations?: ReadonlyArray<{ fix?: ViolationFix; fixCommand?: string }>
  }> = [
    checkGhcr(rootDir),
    checkAgentsIndex(rootDir),
    checkWorkspacePackageExports(rootDir),
    checkWorkflows(rootDir),
    checkLockstep(rootDir),
    scanProseRecipes(rootDir),
    checkFileSizes(rootDir),
    checkCodifyWiring(rootDir),
    checkGitignore(rootDir),
    checkDockerignore(rootDir),
    checkPrettierIgnore(rootDir),
    checkNpmignore(rootDir),
    checkWorkspaceSoak(rootDir),
    checkPnpmWorkspace(rootDir),
    checkTimelessDocs(rootDir),
    checkCrossFileParity(rootDir),
    checkScriptImports(rootDir),
    checkSvgHygiene(rootDir),
    checkOxfmtConfig(rootDir),
    checkLinterConfig(rootDir),
    checkMarkdownHygiene(rootDir),
    checkNodeImports(rootDir),
    checkTestWiring(rootDir),
  ]
  for (const summary of summaries) {
    for (const v of summary.violations ?? []) {
      if (v.fix) {
        if (v.fix.safe) {
          fixes.push(v.fix)
        }
        continue
      }
      if (v.fixCommand) {
        fixCommands.push(v.fixCommand)
      }
    }
  }
  return { fixes, fixCommands }
}

export function collectSafeViolationFixes(rootDir: string): ViolationFix[] {
  return collectViolationRemediations(rootDir).fixes
}

export function collectAutofixCommands(rootDir: string): string[] {
  return collectViolationRemediations(rootDir).fixCommands
}

export function runAutofixCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const today = readFlagValue(args, '--today')
  const summary = runSafeAutofixers(rootDir, { dryRun, today })
  const { fixes: structuredFixes, fixCommands: rawFixCommands } =
    collectViolationRemediations(rootDir)
  const dispatched = new Set<string>()
  if (structuredFixes.length > 0) {
    for (const fix of structuredFixes) {
      dispatched.add(fix.command.join(' '))
    }
    executeStructuredFixes(rootDir, dryRun, structuredFixes, summary.actions)
  }
  const fixCommands = rawFixCommands.filter(cmd => !dispatched.has(cmd.trim()))
  if (fixCommands.length > 0) {
    executeFixCommands(rootDir, dryRun, fixCommands, summary.actions)
  }
  summary.changedCount = summary.actions.length
  summary.ok = dryRun || summary.actions.every(action => action.applied)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.changedCount === 0) {
    console.log('No safe autofixes needed.')
  } else {
    for (const action of summary.actions) {
      const verb = dryRun ? 'WOULD FIX' : action.applied ? 'FIXED' : 'FAILED'
      console.log(`${verb} [${action.fixer}] ${action.file}: ${action.detail}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Run safe mechanical code-is-law autofixers (ignore files, pnpm soak prune, fetch-allowlist sync, script catalog, actions registry, codify bundles)',
  help: 'Usage: node fixers.mts [--dry-run] [--today YYYY-MM-DD] [--json]',
  json: 'native',
  mutates: true,
  intents: [
    'fix codify drift',
    'fix code-is-law',
    'refresh codify artifacts and regenerate catalog',
  ],
  recipes: [
    {
      intent: 'preview codify autofixes without writing',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview safe codify autofixes in JSON without modifying disk',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runAutofixCli, meta)
}

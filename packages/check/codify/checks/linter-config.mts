#!/usr/bin/env node
/**
 * @file Enforce oxlint + oxfmt only policy: reject legacy ESLint, Prettier, and
 *   Biome config files or devDependencies, and validate .oxlintrc.json and
 *   .oxfmtrc.json JSON syntax when present.
 */

import { readJsonCached } from '../cache/json.mts'
import type { ViolationFix } from '../rules/engine.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { hasRepoFile, readTextCached } from '../shared.mts'

export interface LinterConfigViolation {
  rule:
    | 'forbidden-linter-config'
    | 'forbidden-linter-dependency'
    | 'invalid-oxc-config'
    | 'relaxed-no-explicit-any'
    | 'disabled-pulk-lint-rule'
    | 'relaxed-complexity-limit'
    | 'disabled-correctness-category'
    | 'missing-submodule-ignore'
  target: string
  message: string
  fixCommand?: string
  fix?: ViolationFix
}

export interface LinterConfigSummary {
  ok: boolean
  checkedConfigs: number
  violations: LinterConfigViolation[]
}

const FORBIDDEN_CONFIG_FILES = [
  '.eslintrc',
  '.eslintrc.cjs',
  '.eslintrc.js',
  '.eslintrc.json',
  '.eslintrc.yaml',
  '.eslintrc.yml',
  'eslint.config.cjs',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.mts',
  'eslint.config.ts',
  '.prettierrc',
  '.prettierrc.cjs',
  '.prettierrc.js',
  '.prettierrc.json',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  'prettier.config.cjs',
  'prettier.config.js',
  'prettier.config.mjs',
  'biome.json',
  'biome.jsonc',
] as const

const FORBIDDEN_LINTER_DEPS = ['eslint', 'prettier', '@biomejs/biome'] as const

const OXC_CONFIG_FILES = ['.oxlintrc.json', '.oxfmtrc.json'] as const

function isRelaxedSeverity(value: unknown): boolean {
  const level = Array.isArray(value) ? value[0] : value
  return level === 'off' || level === 'warn' || level === 0 || level === 1
}

function checkOxlintRules(
  parsed: unknown,
  violations: LinterConfigViolation[],
): void {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return
  }
  const categories = (parsed as { categories?: unknown }).categories
  if (
    categories &&
    typeof categories === 'object' &&
    !Array.isArray(categories) &&
    isRelaxedSeverity((categories as Record<string, unknown>)['correctness'])
  ) {
    violations.push({
      rule: 'disabled-correctness-category',
      target: 'categories.correctness',
      message:
        '"categories.correctness" must remain "error" in .oxlintrc.json.',
    })
  }
  const rules = (parsed as { rules?: unknown }).rules
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) {
    return
  }
  for (const [ruleName, severity] of Object.entries(
    rules as Record<string, unknown>,
  )) {
    if (
      ruleName === 'typescript/no-explicit-any' &&
      isRelaxedSeverity(severity)
    ) {
      violations.push({
        rule: 'relaxed-no-explicit-any',
        target: ruleName,
        message:
          '"typescript/no-explicit-any" must stay "error" in .oxlintrc.json; never relax it to "off" or "warn".',
      })
    } else if (ruleName.startsWith('pulk/') && isRelaxedSeverity(severity)) {
      violations.push({
        rule: 'disabled-pulk-lint-rule',
        target: ruleName,
        message: `Pulk rule "${ruleName}" cannot be disabled or downgraded to warn in .oxlintrc.json.`,
      })
    } else if (ruleName === 'eslint/complexity') {
      const limit = Array.isArray(severity) ? severity[1] : undefined
      if (
        isRelaxedSeverity(severity) ||
        (typeof limit === 'number' && limit > 15)
      ) {
        violations.push({
          rule: 'relaxed-complexity-limit',
          target: ruleName,
          message:
            '"eslint/complexity" must stay "error" with limit <= 15 in .oxlintrc.json.',
        })
      }
    }
  }
}

function extractSubmodulePaths(raw: string): string[] {
  const paths: string[] = []
  for (const line of raw.split(/\r?\n/)) {
    const match = /^\s*path\s*=\s*(.+?)\s*$/.exec(line)
    if (!match) {
      continue
    }
    const normalized = match[1]!
      .replaceAll('\\', '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '')
    if (normalized) {
      paths.push(normalized)
    }
  }
  return paths
}

function patternCoversSubmodule(pattern: string, subPath: string): boolean {
  const norm = pattern
    .replaceAll('\\', '/')
    .replace(/^\.\//, '')
    .replace(/\/+$/, '')
  if (
    norm === subPath ||
    norm === `${subPath}/**` ||
    norm === `**/${subPath}` ||
    norm === `**/${subPath}/**`
  ) {
    return true
  }
  const parts = subPath.split('/')
  for (let i = 1, { length } = parts; i < length; i += 1) {
    const prefix = parts.slice(0, i).join('/')
    if (norm === `${prefix}/**` || norm === `**/${prefix}/**`) {
      return true
    }
  }
  return false
}

function checkSubmoduleIgnores(
  filename: string,
  parsed: unknown,
  submodulePaths: readonly string[],
  violations: LinterConfigViolation[],
): void {
  if (
    submodulePaths.length === 0 ||
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed)
  ) {
    return
  }
  const rawIgnore = (parsed as { ignorePatterns?: unknown }).ignorePatterns
  const patterns = Array.isArray(rawIgnore)
    ? rawIgnore.filter((p): p is string => typeof p === 'string')
    : []
  for (const subPath of submodulePaths) {
    if (!patterns.some(p => patternCoversSubmodule(p, subPath))) {
      const topDir = subPath.includes('/')
        ? `${subPath.split('/')[0]}/**`
        : `${subPath}/**`
      violations.push({
        rule: 'missing-submodule-ignore',
        target: `${filename}:${subPath}`,
        message: `Submodule "${subPath}" is not ignored in "${filename}" ignorePatterns; add "${topDir}" so oxfmt/oxlint never scan or dirty submodules.`,
      })
    }
  }
}

export function checkLinterConfig(rootDir = REPO_ROOT): LinterConfigSummary {
  const violations: LinterConfigViolation[] = []
  let checkedConfigs = 0
  const submodulePaths = hasRepoFile(rootDir, '.gitmodules')
    ? extractSubmodulePaths(readTextCached(rootDir, '.gitmodules'))
    : []

  for (const filename of FORBIDDEN_CONFIG_FILES) {
    if (hasRepoFile(rootDir, filename)) {
      violations.push({
        rule: 'forbidden-linter-config',
        target: filename,
        message: `Forbidden legacy linter/formatter config "${filename}"; Pulk uses oxlint + oxfmt only.`,
      })
    }
  }

  if (hasRepoFile(rootDir, 'package.json')) {
    const manifest = readJsonCached(rootDir, 'package.json') as {
      dependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    for (const dep of FORBIDDEN_LINTER_DEPS) {
      if (
        Object.hasOwn(manifest.dependencies ?? {}, dep) ||
        Object.hasOwn(manifest.devDependencies ?? {}, dep)
      ) {
        violations.push({
          rule: 'forbidden-linter-dependency',
          target: dep,
          message: `Forbidden legacy linter/formatter dependency "${dep}" in package.json; use oxlint + oxfmt only.`,
        })
      }
    }
  }

  for (const filename of OXC_CONFIG_FILES) {
    if (!hasRepoFile(rootDir, filename)) {
      continue
    }
    checkedConfigs += 1
    try {
      const parsed = JSON.parse(readTextCached(rootDir, filename)) as unknown
      if (filename === '.oxlintrc.json') {
        checkOxlintRules(parsed, violations)
      }
      checkSubmoduleIgnores(filename, parsed, submodulePaths, violations)
    } catch (error) {
      violations.push({
        rule: 'invalid-oxc-config',
        target: filename,
        message: `Invalid JSON in "${filename}": ${String(error)}`,
      })
    }
  }

  return {
    ok: violations.length === 0,
    checkedConfigs,
    violations: violations.map(v => ({
      fixCommand: 'node packages/check/codify/checks/linter-config.mts --json',
      fix: {
        command: [
          'node',
          'packages/check/codify/checks/linter-config.mts',
          '--json',
        ],
        safe: false,
      },
      ...v,
    })),
  }
}

export function runCheckLinterConfigCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkLinterConfig(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Linter config check passed (${summary.checkedConfigs} oxc config(s) verified).`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`FAIL [${v.rule}] ${v.target}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Enforce oxlint + oxfmt only (no ESLint/Prettier/Biome) and valid .oxlintrc.json/.oxfmtrc.json',
  help: 'Usage: node check-linter-config.mts [--json]',
  json: 'native',
  intents: ['check linter config', 'enforce oxlint + oxfmt only'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckLinterConfigCli, meta)
}

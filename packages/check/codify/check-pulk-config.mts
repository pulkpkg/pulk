#!/usr/bin/env node
/**
 * @file Enforce `.pulk/` JSON configuration integrity when present:
 *
 *   - `.pulk/config.json`, `.pulk/advisor-policy.json`, and
 *     `.pulk/npm-workspace.json` must be valid JSON objects with a positive
 *     integer `schemaVersion`.
 *   - `.pulk/advisor-policy.json` must declare non-empty `mode`,
 *     `advisor.model`, and `triggers` list.
 *   - `.pulk/npm-workspace.json` must declare non-empty `mainPackage`.
 */

import { REPO_ROOT, isMainModule, runMain } from './runtime.mts'
import type { ScriptMeta } from './runtime.mts'
import { hasRepoFile, readTextCached } from './shared.mts'

export interface PulkConfigViolation {
  file: string
  rule:
    | 'pulk-invalid-json'
    | 'pulk-invalid-schema-version'
    | 'pulk-invalid-advisor-policy'
    | 'pulk-invalid-npm-workspace'
  message: string
}

export interface PulkConfigSummary {
  ok: boolean
  checkedFiles: number
  violations: PulkConfigViolation[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function checkPulkConfigText(
  relPath: string,
  rawText: string,
): PulkConfigViolation[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    return [
      {
        file: relPath,
        rule: 'pulk-invalid-json',
        message: `Invalid JSON in "${relPath}": ${String(error)}`,
      },
    ]
  }
  if (!isRecord(parsed)) {
    return [
      {
        file: relPath,
        rule: 'pulk-invalid-json',
        message: `"${relPath}" root must be a JSON object.`,
      },
    ]
  }
  const violations: PulkConfigViolation[] = []
  const sv = parsed['schemaVersion']
  if (typeof sv !== 'number' || !Number.isInteger(sv) || sv < 1) {
    violations.push({
      file: relPath,
      rule: 'pulk-invalid-schema-version',
      message: `"${relPath}" must declare a positive integer schemaVersion.`,
    })
  }
  if (relPath.endsWith('advisor-policy.json')) {
    const mode = typeof parsed['mode'] === 'string' ? parsed['mode'].trim() : ''
    const advisor = isRecord(parsed['advisor']) ? parsed['advisor'] : {}
    const model =
      typeof advisor['model'] === 'string' ? advisor['model'].trim() : ''
    const triggers = Array.isArray(parsed['triggers']) ? parsed['triggers'] : []
    if (!mode || !model || triggers.length === 0) {
      violations.push({
        file: relPath,
        rule: 'pulk-invalid-advisor-policy',
        message: `"${relPath}" must declare non-empty mode, advisor.model, and triggers.`,
      })
    }
  }
  if (relPath.endsWith('npm-workspace.json')) {
    const mainPkg =
      typeof parsed['mainPackage'] === 'string'
        ? parsed['mainPackage'].trim()
        : ''
    if (!mainPkg) {
      violations.push({
        file: relPath,
        rule: 'pulk-invalid-npm-workspace',
        message: `"${relPath}" must declare a non-empty mainPackage.`,
      })
    }
  }
  return violations
}

export function checkPulkConfig(rootDir = REPO_ROOT): PulkConfigSummary {
  const candidates = [
    '.pulk/config.json',
    '.pulk/advisor-policy.json',
    '.pulk/npm-workspace.json',
  ]
  const violations: PulkConfigViolation[] = []
  let checkedFiles = 0
  for (const relPath of candidates) {
    if (!hasRepoFile(rootDir, relPath)) {
      continue
    }
    checkedFiles += 1
    violations.push(
      ...checkPulkConfigText(relPath, readTextCached(rootDir, relPath)),
    )
  }
  return {
    ok: violations.length === 0,
    checkedFiles,
    violations,
  }
}

export function runCheckPulkConfigCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkPulkConfig(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Pulk config check passed (${summary.checkedFiles} file(s) verified).`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`FAIL [${v.rule}] ${v.file}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Validate .pulk/config.json, advisor-policy.json, and npm-workspace.json schema integrity',
  help: 'Usage: node check-pulk-config.mts [--json]',
  json: 'native',
  intents: ['check pulk config'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckPulkConfigCli, meta)
}

#!/usr/bin/env node
/**
 * @file Enforce `.pulk/checks/` file hygiene when present:
 *
 *   - `.json` artifacts must parse as valid JSON without conflict markers.
 *   - `.mjs` / `.mts` check helpers must use LF line endings and avoid `eval()`
 *     or `NODE_TLS_REJECT_UNAUTHORIZED=0`.
 */

import { REPO_ROOT, isMainModule, runMain } from './runtime.mts'
import type { ScriptMeta } from './runtime.mts'
import { readRepoDirFiles, readTextCached } from './shared.mts'

export interface PulkChecksViolation {
  file: string
  rule:
    | 'pulk-check-invalid-json'
    | 'pulk-check-crlf'
    | 'pulk-check-unsafe-code'
  message: string
}

export interface PulkChecksSummary {
  ok: boolean
  checkedFiles: number
  violations: PulkChecksViolation[]
}

const UNSAFE_CODE_RE =
  /(?:^|[^.\w$])eval\s*\(|\bNODE_TLS_REJECT_UNAUTHORIZED\s*=\s*['"]?0\b/u

export function checkPulkCheckFileText(
  relPath: string,
  text: string,
): PulkChecksViolation[] {
  const violations: PulkChecksViolation[] = []
  if (relPath.endsWith('.json')) {
    try {
      JSON.parse(text)
    } catch (error) {
      violations.push({
        file: relPath,
        rule: 'pulk-check-invalid-json',
        message: `Invalid JSON in "${relPath}": ${String(error)}`,
      })
    }
    return violations
  }
  if (text.includes('\r\n')) {
    violations.push({
      file: relPath,
      rule: 'pulk-check-crlf',
      message: `Check script "${relPath}" contains CRLF line endings; normalize to LF.`,
    })
  }
  if (UNSAFE_CODE_RE.test(text)) {
    violations.push({
      file: relPath,
      rule: 'pulk-check-unsafe-code',
      message: `Check script "${relPath}" uses eval() or disables TLS verification.`,
    })
  }
  return violations
}

export function checkPulkChecks(
  rootDir = REPO_ROOT,
  checksRelDir = '.pulk/checks',
): PulkChecksSummary {
  const names = readRepoDirFiles(rootDir, checksRelDir)
  if (!names) {
    return { ok: true, checkedFiles: 0, violations: [] }
  }
  const violations: PulkChecksViolation[] = []
  let checkedFiles = 0
  for (const name of [...names].toSorted()) {
    if (!/\.(?:json|mjs|mts)$/u.test(name)) {
      continue
    }
    checkedFiles += 1
    const relPath = `${checksRelDir}/${name}`
    violations.push(
      ...checkPulkCheckFileText(relPath, readTextCached(rootDir, relPath)),
    )
  }
  return {
    ok: violations.length === 0,
    checkedFiles,
    violations,
  }
}

export function runCheckPulkChecksCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkPulkChecks(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Pulk checks directory passed (${summary.checkedFiles} file(s) verified).`,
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
    'Validate .pulk/checks/ JSON artifacts and JS/TS check helpers for validity, LF endings, and safe code',
  help: 'Usage: node check-pulk-checks.mts [--json]',
  json: 'native',
  intents: ['check pulk checks'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckPulkChecksCli, meta)
}

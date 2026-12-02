#!/usr/bin/env node
/**
 * @file Enforce `.config/guard-bypass-list.txt` firewall bypass list hygiene
 *   when present: every non-comment entry must match `bypass:<valid-hostname>`
 *   (no wildcards, no plaintext `http://` schemes, no duplicates).
 */

import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { hasRepoFile, readTextCached } from '../shared.mts'

export interface GuardBypassViolation {
  line: number
  rule: 'guard-invalid-entry' | 'guard-duplicate-entry'
  message: string
}

export interface GuardBypassSummary {
  ok: boolean
  present: boolean
  checkedEntries: number
  violations: GuardBypassViolation[]
}

const VALID_BYPASS_ENTRY_RE = /^bypass:[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u

export function checkGuardBypassText(text: string): {
  checkedEntries: number
  violations: GuardBypassViolation[]
} {
  const violations: GuardBypassViolation[] = []
  const seen = new Set<string>()
  const lines = text.split('\n')
  let checkedEntries = 0

  for (let index = 0, { length } = lines; index < length; index += 1) {
    const trimmed = lines[index]!.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    checkedEntries += 1
    if (!VALID_BYPASS_ENTRY_RE.test(trimmed)) {
      violations.push({
        line: index + 1,
        rule: 'guard-invalid-entry',
        message: `Invalid guard bypass entry "${trimmed}"; expected \`bypass:<lowercase-hostname>\` without wildcards or schemes.`,
      })
      continue
    }
    if (seen.has(trimmed)) {
      violations.push({
        line: index + 1,
        rule: 'guard-duplicate-entry',
        message: `Duplicate guard bypass entry "${trimmed}".`,
      })
    } else {
      seen.add(trimmed)
    }
  }
  return { checkedEntries, violations }
}

export function checkGuardBypass(rootDir = REPO_ROOT): GuardBypassSummary {
  if (!hasRepoFile(rootDir, '.config/guard-bypass-list.txt')) {
    return { ok: true, present: false, checkedEntries: 0, violations: [] }
  }
  const { checkedEntries, violations } = checkGuardBypassText(
    readTextCached(rootDir, '.config/guard-bypass-list.txt'),
  )
  return {
    ok: violations.length === 0,
    present: true,
    checkedEntries,
    violations,
  }
}

export function runCheckGuardBypassCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkGuardBypass(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      summary.present
        ? `Guard bypass list check passed (${summary.checkedEntries} entry/entries verified).`
        : 'Guard bypass list check passed (no .config/guard-bypass-list.txt present).',
    )
  } else {
    for (const v of summary.violations) {
      console.error(
        `FAIL [${v.rule}] .config/guard-bypass-list.txt:${v.line}: ${v.message}`,
      )
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Validate .config/guard-bypass-list.txt entries use bypass:<hostname> syntax with no wildcards or duplicates',
  help: 'Usage: node guard-bypass.mts [--json]',
  json: 'native',
  intents: ['check guard bypass'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckGuardBypassCli, meta)
}

#!/usr/bin/env node
/**
 * @file Run unit tests for all custom Pulk oxlint plugin rules.
 */

import { spawnSync } from 'node:child_process'
import { globSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
)

export const OXLINT_RULE_TEST_GLOB =
  'test/pulk/unit/oxlint-plugin/pulk/*/index.test.mts'

export function runOxlintRulesTestCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const forwarded = args.filter(a => a !== '--dry-run' && a !== '--json')
  const targets = globSync(OXLINT_RULE_TEST_GLOB, { cwd: rootDir })
    .map(p => p.replaceAll('\\', '/'))
    .toSorted()
  const argv = ['--test', ...targets, ...forwarded]
  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      targetCount: targets.length,
      command: `node --test ${OXLINT_RULE_TEST_GLOB}`,
    }
    if (json) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log(payload.command)
    }
    return 0
  }
  const res = spawnSync(process.execPath, argv, {
    cwd: rootDir,
    stdio: json ? ['inherit', 2, 2] : 'inherit',
  })
  const exitCode = res.status ?? 1
  if (json) {
    console.log(JSON.stringify({ ok: exitCode === 0, exitCode }, null, 2))
  }
  return exitCode
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run unit tests for all custom Pulk oxlint plugin rules',
  help: 'Usage: node scripts/testing/oxlint-rules.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'test',
  intents: ['run oxlint rule unit tests', 'test custom pulk oxlint rules'],
}

if (isMainModule(import.meta.url)) {
  runMain(runOxlintRulesTestCli, SCRIPT_META)
}

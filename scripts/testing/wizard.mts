#!/usr/bin/env node
/**
 * @file Run Pulk interactive wizard unit, E2E, and terminal-capture test
 *   suites.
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

export const WIZARD_TEST_PATTERNS: readonly string[] = [
  'test/src/pulk/wizard/*.test.mts',
  'test/src/pulk/wizard/e2e/*.test.mts',
  'test/scripts/testing/terminal/capture.test.mts',
]

export function runWizardTestsCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const forwarded = args.filter(a => a !== '--dry-run' && a !== '--json')
  const targets: string[] = []
  for (const pattern of WIZARD_TEST_PATTERNS) {
    if (/[*?[{]/u.test(pattern)) {
      targets.push(
        ...globSync(pattern, { cwd: rootDir })
          .map(p => p.replaceAll('\\', '/'))
          .toSorted(),
      )
    } else {
      targets.push(pattern)
    }
  }
  const argv = ['--experimental-ffi', '--test', ...targets, ...forwarded]
  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      targetCount: targets.length,
      command: `node --experimental-ffi --test ${WIZARD_TEST_PATTERNS.join(' ')}`,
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
  describe:
    'Run Pulk wizard unit, E2E, and terminal capture tests with --experimental-ffi',
  help: 'Usage: node scripts/testing/wizard.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'test',
  intents: ['run wizard tests', 'run pulk wizard e2e tests'],
}

if (isMainModule(import.meta.url)) {
  runMain(runWizardTestsCli, SCRIPT_META)
}

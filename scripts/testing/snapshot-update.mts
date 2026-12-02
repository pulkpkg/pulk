#!/usr/bin/env node
/**
 * @file Update termless wizard E2E test snapshots via Node's native test
 *   runner.
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
)

export const SNAPSHOT_TEST_TARGET =
  'test/src/pulk/wizard/e2e/termless-snapshots.test.mts'

export function runSnapshotUpdateCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const forwarded = args.filter(a => a !== '--dry-run' && a !== '--json')
  const argv = [
    '--experimental-ffi',
    '--test',
    '--test-update-snapshots',
    SNAPSHOT_TEST_TARGET,
    ...forwarded,
  ]
  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      command: `node ${argv.join(' ')}`,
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
  describe: 'Update wizard termless E2E test snapshots',
  help: 'Usage: node scripts/testing/snapshot-update.mts [--dry-run] [--json]',
  json: 'native',
  mutates: true,
  heavyJob: 'test',
  intents: [
    'update wizard termless test snapshots',
    'regenerate wizard snapshots',
  ],
  recipes: [
    {
      intent: 'preview wizard snapshot update command',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe:
        'Print snapshot update command without modifying snapshot files',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runSnapshotUpdateCli, SCRIPT_META)
}

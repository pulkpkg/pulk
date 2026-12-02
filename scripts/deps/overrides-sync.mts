#!/usr/bin/env node
/**
 * @file Synchronize package.json overrides and pastoralist appendix metadata.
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

function resolvePastoralistBin(rootDir: string): string {
  return path.join(
    rootDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'pastoralist.cmd' : 'pastoralist',
  )
}

export function runOverridesSyncCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const forwarded = args.filter(a => a !== '--dry-run' && a !== '--json')
  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      command: ['pastoralist', ...forwarded].join(' '),
    }
    if (json) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log(payload.command)
    }
    return 0
  }
  const res = spawnSync(resolvePastoralistBin(rootDir), forwarded, {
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
    'Synchronize package.json dependency overrides and pastoralist appendix metadata',
  help: 'Usage: node scripts/deps/overrides-sync.mts [--dry-run] [--json]',
  json: 'native',
  mutates: true,
  intents: [
    'sync dependency overrides with pastoralist',
    'update pastoralist overrides appendix',
  ],
  recipes: [
    {
      intent: 'preview pastoralist overrides sync dry run',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview pastoralist sync command without mutating disk',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runOverridesSyncCli, SCRIPT_META)
}

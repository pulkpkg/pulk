#!/usr/bin/env node
/**
 * @file Tune GitHub-hosted Linux ephemeral runners for faster build I/O and
 *   parallel git checkouts (remount nodiscard, relax dirty writeback ratios,
 *   enable parallel git checkout workers).
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

export interface RunnerTuneDeps {
  platform?: string
  exec?: (
    cmd: string,
    args: readonly string[],
  ) => { status: number; stdout: string }
}

function defaultExec(cmd: string, args: readonly string[]) {
  const res = spawnSync(cmd, [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return { status: res.status ?? 1, stdout: res.stdout ?? '' }
}

export function tuneLinuxRunner(
  options: { dryRun?: boolean } = {},
  deps: RunnerTuneDeps = {},
): { ok: boolean; skipped: boolean; applied: string[] } {
  const plat = deps.platform ?? process.platform
  if (plat !== 'linux') {
    return { ok: true, skipped: true, applied: [] }
  }
  const exec = deps.exec ?? defaultExec
  const applied: string[] = []

  const findmnt = exec('findmnt', ['-no', 'OPTIONS', '/'])
  const mountOpts = findmnt.stdout
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
  if (findmnt.status === 0 && mountOpts.includes('discard')) {
    if (!options.dryRun) {
      exec('sudo', ['mount', '-o', 'remount,nodiscard', '/'])
    }
    applied.push('remount-nodiscard')
  }

  if (!options.dryRun) {
    exec('sudo', [
      'sysctl',
      '-w',
      'vm.dirty_background_ratio=50',
      'vm.dirty_ratio=80',
      'vm.dirty_expire_centisecs=60000',
      'vm.dirty_writeback_centisecs=60000',
    ])
    exec('sudo', ['git', 'config', '--system', 'checkout.workers', '0'])
  }
  applied.push('sysctl-dirty-ratios', 'git-checkout-workers')
  return { ok: true, skipped: false, applied }
}

export function runTuneLinuxRunnerCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: RunnerTuneDeps = {},
): number {
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const result = tuneLinuxRunner({ dryRun }, deps)
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.skipped) {
    console.log('Skipped Linux runner tuning on non-Linux platform.')
  } else {
    console.log(
      `${dryRun ? 'Would apply' : 'Applied'} Linux runner tuning: ${result.applied.join(', ')}`,
    )
  }
  return 0
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Tune GitHub-hosted Linux ephemeral runners for faster build I/O and git checkouts',
  help: 'Usage: node scripts/ci/tune-linux-runner.mts [--dry-run] [--json]',
  json: 'native',
  intents: ['tune linux ci runner io', 'optimize github actions linux runner'],
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(runTuneLinuxRunnerCli, SCRIPT_META)
}

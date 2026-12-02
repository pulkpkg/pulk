#!/usr/bin/env node
/**
 * @file CI runner for `template/base/universal/.github/workflows/sweep-jobs.yml`:
 *   forwards workflow inputs (`DAYS`, `DRY_RUN`) to `.pulk/scripts/workflow/runs/prune.mts`
 *   and `.pulk/scripts/workflow/caches/prune.mts`.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

export function runSweepJobsStep(
  target: 'runs' | 'caches',
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const script =
    target === 'runs'
      ? '.pulk/scripts/workflow/runs/prune.mts'
      : '.pulk/scripts/workflow/caches/prune.mts'
  const args: string[] = [script]
  const days = env['DAYS']?.trim()
  if (target === 'runs' && days) {
    args.push('--days', days)
  }
  if (env['DRY_RUN'] === 'true') {
    args.push('--dry-run')
  }
  const res = spawnSync(process.execPath, args, {
    cwd,
    env,
    stdio: 'inherit',
  })
  return res.status ?? 1
}

export function main(args: readonly string[] = process.argv.slice(2)): number {
  const mode = args[0]
  if (mode === 'runs' || mode === 'caches') {
    return runSweepJobsStep(mode)
  }
  console.error('Usage: node .pulk/scripts/ci/sweep-jobs-step.mts <runs|caches>')
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run sweep-jobs.yml workflow prune step (runs or caches) with env-derived flags',
  help: 'Usage: node .pulk/scripts/ci/sweep-jobs-step.mts <runs|caches>',
  intents: ['run sweep jobs ci prune step'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

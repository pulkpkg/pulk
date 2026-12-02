#!/usr/bin/env node
/**
 * @file CI runners for `template/preset/universal/.github/workflows/ci-fix.yml`:
 *   executes `pnpm run ci:fix --deliver` with filtered output logging, and
 *   validates positive numeric `RUN_ID` for `ci:fix:observe`.
 */

import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

export function runCiFixRepairStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const sourceBranch = env['SOURCE_BRANCH'] ?? ''
  const logLevel = env['CI_LOGLEVEL'] || 'errors'
  const nextEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(logLevel === 'verbose' ? { DEBUG: '*' } : {}),
  }
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pulk-ci-fix-'))
  const logFile = path.join(tmpDir, 'repair.log')
  try {
    const res = spawnSync(
      'pnpm',
      ['run', 'ci:fix', '--branch', sourceBranch, '--deliver', '--json'],
      { cwd, env: nextEnv, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
    )
    writeFileSync(
      logFile,
      `${res.stdout ?? ''}${res.stderr ?? ''}`,
      'utf8',
    )
    const exitCode = res.status ?? 1
    const filter = spawnSync(
      process.execPath,
      [
        '.github/actions/pulk/run-script/filter-output.mts',
        '--input',
        logFile,
        '--loglevel',
        logLevel,
      ],
      { cwd, env: nextEnv, stdio: 'inherit' },
    )
    if ((filter.status ?? 1) !== 0) {
      return filter.status ?? 1
    }
    if (exitCode !== 0) {
      console.log(
        `::error::Repair command exited with status ${exitCode}; output was filtered at log level ${logLevel}.`,
      )
    }
    return exitCode
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export function runCiFixObserveStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runId = env['RUN_ID'] ?? ''
  if (!/^[1-9][0-9]*$/u.test(runId)) {
    console.log('::error::run-id must be a positive Actions run ID for observe.')
    return 2
  }
  const res = spawnSync(
    'pnpm',
    ['run', 'ci:fix:observe', '--run-id', runId, '--json'],
    { cwd, env, stdio: 'inherit' },
  )
  return res.status ?? 1
}

export function main(args: readonly string[] = process.argv.slice(2)): number {
  const mode = args[0]
  if (mode === 'repair') {
    return runCiFixRepairStep()
  }
  if (mode === 'observe') {
    return runCiFixObserveStep()
  }
  console.error('Usage: node .pulk/scripts/ci/ci-fix-steps.mts <repair|observe>')
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run ci-fix.yml CI workflow steps (repair with filtered logs or observe)',
  help: 'Usage: node .pulk/scripts/ci/ci-fix-steps.mts <repair|observe>',
  intents: ['run ci fix workflow steps'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

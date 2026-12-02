#!/usr/bin/env node
/**
 * @file CI runner for `template/base/conditional/npm/.github/workflows/release-npm-record.yml`:
 *   validates `ALL_PACKAGES` / `PACKAGE_NAME` mutual exclusivity and invokes
 *   `pnpm run npm:release-record --abandon --record-only`.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

export function runReleaseNpmRecordStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const allPackages = env['ALL_PACKAGES'] === 'true'
  const pkgName = env['PACKAGE_NAME']?.trim() ?? ''
  const version = env['RELEASE_VERSION'] ?? ''
  const reason = env['RELEASE_REASON'] ?? ''
  if (allPackages && pkgName) {
    console.error('PACKAGE_NAME must be empty when ALL_PACKAGES is true.')
    return 1
  }
  const args = [
    'run',
    'npm:release-record',
    '--abandon',
    '--record-only',
    ...(allPackages ? ['--all-packages'] : ['--name', pkgName]),
    '--version',
    version,
    '--reason',
    reason,
  ]
  const res = spawnSync('pnpm', args, { cwd, env, stdio: 'inherit' })
  return res.status ?? 1
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Record an abandoned npm version in release-npm-record.yml',
  help: 'Usage: node .pulk/scripts/ci/release-npm-record-step.mts',
  intents: ['record abandoned npm version in ci'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => runReleaseNpmRecordStep(), SCRIPT_META)
}

#!/usr/bin/env node
/**
 * @file CI runners for `template/base/conditional/cargo/.github/workflows/publish-cargo.yml`:
 *   publishes crates with unshimmed rustup cargo, ensures pulk team ownership,
 *   and reports unconfigured trusted publishers.
 */

import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

function envWithRustupCargo(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const cargoBin = path.join(env['HOME'] || os.homedir(), '.cargo', 'bin')
  return { ...env, PATH: `${cargoBin}:${env['PATH'] ?? ''}` }
}

function readWorkspaceCrateNames(
  env: NodeJS.ProcessEnv,
  cwd: string,
): string[] {
  const res = spawnSync('cargo', ['metadata', '--no-deps', '--format-version', '1'], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  })
  if ((res.status ?? 1) !== 0) {
    process.stderr.write(res.stderr ?? '')
    throw new Error(`cargo metadata failed with exit ${res.status ?? 1}`)
  }
  const parsed = JSON.parse(res.stdout) as {
    packages?: Array<{ name?: string }>
  }
  return (parsed.packages ?? [])
    .map(p => p.name)
    .filter((n): n is string => typeof n === 'string' && n.length > 0)
}

export function runCargoPublishStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const nextEnv = envWithRustupCargo(env)
  const args = ['.pulk/scripts/registry/cargo/publish/run.mts', '--direct']
  const nightly = env['NIGHTLY_VERSION']?.trim()
  if (nightly) {
    args.push('--bump', '--nightly-version', nightly)
  }
  const res = spawnSync(process.execPath, args, {
    cwd,
    env: nextEnv,
    stdio: 'inherit',
  })
  return res.status ?? 1
}

export function runEnsureCargoOwnersStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const nextEnv = envWithRustupCargo(env)
  const crates = readWorkspaceCrateNames(nextEnv, cwd)
  for (const crate of crates) {
    const res = spawnSync(
      process.execPath,
      ['.pulk/scripts/registry/cargo/trusted-token.mts', '--ensure-owner', crate],
      { cwd, env: nextEnv, stdio: 'inherit' },
    )
    if ((res.status ?? 1) !== 0) {
      return res.status ?? 1
    }
  }
  return 0
}

export function runReportCargoTrustedPublishersStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const nextEnv = envWithRustupCargo(env)
  const crates = readWorkspaceCrateNames(nextEnv, cwd)
  for (const crate of crates) {
    spawnSync(
      process.execPath,
      ['.pulk/scripts/registry/cargo/trusted-publisher.mts', crate],
      { cwd, env: nextEnv, stdio: 'inherit' },
    )
  }
  return 0
}

export function main(args: readonly string[] = process.argv.slice(2)): number {
  const mode = args[0]
  if (mode === 'publish') {
    return runCargoPublishStep()
  }
  if (mode === 'ensure-owners') {
    return runEnsureCargoOwnersStep()
  }
  if (mode === 'report-trusted-publishers') {
    return runReportCargoTrustedPublishersStep()
  }
  console.error(
    'Usage: node .pulk/scripts/ci/publish-cargo-steps.mts <publish|ensure-owners|report-trusted-publishers>',
  )
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run publish-cargo.yml CI steps (publish crate, ensure owners, report trusted publishers)',
  help: 'Usage: node .pulk/scripts/ci/publish-cargo-steps.mts <publish|ensure-owners|report-trusted-publishers>',
  intents: ['run cargo publish template ci steps'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

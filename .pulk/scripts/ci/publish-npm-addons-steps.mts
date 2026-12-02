#!/usr/bin/env node
/**
 * @file CI runners for `template/base/conditional/napi/.github/workflows/publish-npm-addons.yml`:
 *   snapshots/restores native build controllers, fetches opentui prebuilt,
 *   builds pulk-addon stub, and builds + compresses pulk-tui.node.
 */

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

const CONTROLLER_FILES: ReadonlyArray<readonly [string, string]> = [
  ['.pulk/scripts/registry/napi-matrix.mts', 'napi-matrix.mts'],
  ['.pulk/scripts/npm/native/build.mts', 'native-build.mts'],
  ['.pulk/scripts/npm/native-artifact-files.mts', 'native-artifact-files.mts'],
  ['.pulk/scripts/npm/native-artifacts.mts', 'native-artifacts.mts'],
]

export function snapshotNativeControllers(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runnerTemp = env['RUNNER_TEMP'] ?? '/tmp'
  mkdirSync(runnerTemp, { recursive: true })
  for (const [srcRel, tmpName] of CONTROLLER_FILES) {
    const dest = path.join(runnerTemp, tmpName)
    copyFileSync(path.join(cwd, srcRel), dest)
    chmodSync(dest, 0o600)
  }
  return 0
}

export function restoreNativeControllers(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runnerTemp = env['RUNNER_TEMP'] ?? '/tmp'
  mkdirSync(path.join(cwd, '.pulk/scripts/npm/native'), { recursive: true })
  for (const [destRel, tmpName] of CONTROLLER_FILES) {
    const dest = path.join(cwd, destRel)
    mkdirSync(path.dirname(dest), { recursive: true })
    copyFileSync(path.join(runnerTemp, tmpName), dest)
    chmodSync(dest, 0o600)
  }
  return 0
}

export function fetchOpentuiPrebuilt(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const platformId = env['PLATFORM_ID'] ?? ''
  const tag = env['OPENTUI_BUILD_TAG'] ?? ''
  const outDir = path.join(cwd, '.cache/pulk/native-addons/build', platformId)
  mkdirSync(outDir, { recursive: true })
  const outFile = path.join(outDir, 'opentui.node')
  const dl = spawnSync(
    'gh',
    [
      'release',
      'download',
      tag,
      '-R',
      'example-org/pulk-btm',
      '--pattern',
      `${tag}-${platformId}.node`,
      '--output',
      outFile,
    ],
    { cwd, env, stdio: 'inherit' },
  )
  if ((dl.status ?? 1) !== 0) {
    return dl.status ?? 1
  }
  if (!existsSync(outFile) || statSync(outFile).size === 0) {
    console.error(
      `opentui.node missing at ${outDir} after the prebuilt fetch.`,
    )
    return 1
  }
  return 0
}

export function buildPulkAddonStub(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const version = env['PULK_ADDON_VERSION'] ?? '0.1.0'
  const cloned = spawnSync(
    'git',
    [
      'clone',
      '--depth=1',
      '--single-branch',
      '--branch',
      `v${version}`,
      'https://github.com/example-org/pulk-addon',
      'pulk-addon-src',
    ],
    { cwd, env, stdio: 'inherit' },
  )
  if ((cloned.status ?? 1) !== 0) {
    return cloned.status ?? 1
  }
  const built = spawnSync(
    'cargo',
    [
      'build',
      '--manifest-path',
      'pulk-addon-src/Cargo.toml',
      '-p',
      'pulk-addon-stub',
      '--release',
    ],
    { cwd, env, stdio: 'inherit' },
  )
  return built.status ?? 1
}

export function buildPulkTuiAddon(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const platformId = env['PLATFORM_ID'] ?? ''
  const stubFile = platformId.startsWith('darwin-')
    ? 'libpulk-addon_stub.dylib'
    : platformId.startsWith('win-')
      ? 'pulk-addon_stub.dll'
      : 'libpulk-addon_stub.so'
  const built = spawnSync(
    'abi',
    [
      'build',
      '--compress',
      '--release',
      '-p',
      'pulk-tui-node',
      '--stub',
      `pulk-addon-src/target/release/${stubFile}`,
    ],
    { cwd, env, stdio: 'inherit' },
  )
  if ((built.status ?? 1) !== 0) {
    return built.status ?? 1
  }
  const outDir = path.join(cwd, '.cache/pulk/native-addons/build', platformId)
  mkdirSync(outDir, { recursive: true })
  renameSync(path.join(cwd, 'pulk_tui_node.node'), path.join(outDir, 'pulk-tui.node'))
  return 0
}

export function main(args: readonly string[] = process.argv.slice(2)): number {
  const mode = args[0]
  if (mode === 'snapshot-controllers') return snapshotNativeControllers()
  if (mode === 'restore-controllers') return restoreNativeControllers()
  if (mode === 'fetch-opentui') return fetchOpentuiPrebuilt()
  if (mode === 'build-stub') return buildPulkAddonStub()
  if (mode === 'build-pulk-tui') return buildPulkTuiAddon()
  console.error(
    'Usage: node .pulk/scripts/ci/publish-npm-addons-steps.mts <snapshot-controllers|restore-controllers|fetch-opentui|build-stub|build-pulk-tui>',
  )
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run publish-npm-addons.yml CI steps (snapshot/restore controllers, fetch opentui, build stub & pulk-tui.node)',
  help: 'Usage: node .pulk/scripts/ci/publish-npm-addons-steps.mts <snapshot-controllers|restore-controllers|fetch-opentui|build-stub|build-pulk-tui>',
  intents: ['run publish npm addons ci steps'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

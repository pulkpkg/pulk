#!/usr/bin/env node
/**
 * @file CLI wrapper for pulk-check native binary.
 */
import { spawnSync } from 'node:child_process'
import process from 'node:process'

import {
  checkNativePlatformPackageName,
  detectCheckNativePlatformSlug,
  resolveCheckCtlBinary,
} from '../../native/resolve.mts'

const binary = resolveCheckCtlBinary()
if (!binary) {
  const slug = detectCheckNativePlatformSlug()
  const pkgHint = slug
    ? `Ensure optional dependency ${checkNativePlatformPackageName(slug)} is installed`
    : `Platform ${process.platform}/${process.arch} has no prebuilt @pulk/check binary`
  console.error(
    `[pulk-check] Unable to locate native binary. ${pkgHint}, or set PULK_CHECK_BIN to a local build.`,
  )
  process.exitCode = 1
} else {
  const result = spawnSync(binary, process.argv.slice(2), {
    stdio: 'inherit',
  })
  if (result.error) {
    console.error(
      `[pulk-check] Failed to execute ${binary}: ${result.error.message}`,
    )
    process.exitCode = 1
  } else if (result.signal) {
    process.kill(process.pid, result.signal)
  } else {
    process.exitCode = result.status ?? 1
  }
}

export const SCRIPT_META = {
  describe: 'Run the native pulk-check binary',
  help: 'Usage: pulk-check [options]',
  json: 'none',
  intents: ['run pulk check ctl binary'],
  mutates: false,
} as const

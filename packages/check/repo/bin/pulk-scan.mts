#!/usr/bin/env node
/**
 * @file CLI wrapper for pulk-scan native binary.
 */
import { spawnSync } from 'node:child_process'
import process from 'node:process'

import {
  checkNativePlatformPackageName,
  detectCheckNativePlatformSlug,
  resolveScanBinary,
} from '../../native/resolve.mts'

const binary = resolveScanBinary()
if (!binary) {
  const slug = detectCheckNativePlatformSlug()
  const pkgHint = slug
    ? `Ensure optional dependency ${checkNativePlatformPackageName(slug)} is installed`
    : `Platform ${process.platform}/${process.arch} has no prebuilt @pulk/check binary`
  console.error(
    `[pulk-scan] Unable to locate native binary. ${pkgHint}, or set PULK_SCAN_BIN to a local build.`,
  )
  process.exitCode = 1
} else {
  const result = spawnSync(binary, process.argv.slice(2), {
    stdio: 'inherit',
  })
  if (result.error) {
    console.error(
      `[pulk-scan] Failed to execute ${binary}: ${result.error.message}`,
    )
    process.exitCode = 1
  } else if (result.signal) {
    process.kill(process.pid, result.signal)
  } else {
    process.exitCode = result.status ?? 1
  }
}

export const SCRIPT_META = {
  describe: 'Run the native pulk-scan binary',
  help: 'Usage: pulk-scan [options]',
  json: 'none',
  intents: ['run pulk scan binary'],
  mutates: false,
} as const

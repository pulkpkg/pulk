/**
 * @file Reusable `mbx` / `blaze` disk-bloat guards for Rust build wrappers.
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

export const DEFAULT_BLAZE_MAX_CACHE_GB = 8

export function isBlazeDisabled(
  env: NodeJS.ProcessEnv = process.env,
  extraEnvKeys: readonly string[] = [],
): boolean {
  if (env['PULK_DISABLE_BLAZE'] === '1') {
    return true
  }
  return extraEnvKeys.some(key => env[key] === '1')
}

export function enforceBlazeCacheCap(
  blazeBin: string,
  options: {
    readonly maxCacheGb?: number | undefined
    readonly cacheDir?: string | undefined
    readonly onWarn?: ((msg: string) => void) | undefined
  } = {},
): boolean {
  const maxGbRaw = process.env['PULK_BLAZE_MAX_CACHE_GB']
  const maxGb =
    options.maxCacheGb ??
    (maxGbRaw !== undefined && Number.isFinite(Number(maxGbRaw))
      ? Number(maxGbRaw)
      : DEFAULT_BLAZE_MAX_CACHE_GB)
  if (maxGb <= 0) {
    return false
  }
  const cacheDir =
    options.cacheDir ?? path.join(os.homedir(), '.cache', 'blaze')
  if (!existsSync(cacheDir)) {
    return false
  }
  try {
    const out = execFileSync('du', ['-sk', cacheDir], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const kb = Number.parseInt(out.split(/\s+/u)[0] ?? '0', 10)
    if (Number.isFinite(kb) && kb > maxGb * 1024 * 1024) {
      options.onWarn?.(
        `Blaze cache (${(kb / (1024 * 1024)).toFixed(1)} GiB) exceeded ${maxGb} GiB cap; running blaze clean --store.`,
      )
      execFileSync(blazeBin, ['clean', '--store'], {
        timeout: 30_000,
        stdio: 'ignore',
      })
      return true
    }
  } catch {
    // Non-fatal: never block a dev command if du/clean times out.
  }
  return false
}

export function releaseCargoEnv(isRelease: boolean): NodeJS.ProcessEnv {
  return isRelease ? { CARGO_INCREMENTAL: '0' } : {}
}

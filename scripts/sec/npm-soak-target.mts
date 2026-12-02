#!/usr/bin/env node
/**
 * @file Resolve the highest soaked in-major npm version at or above a patched
 *   floor, or check whether a specific npm version meets the minimum release
 *   soak age.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../packages/check/codify/shared.mts'

const SEMVER_STABLE_RE = /^(\d+)\.(\d+)\.(\d+)$/u
const MS_PER_DAY = 86_400_000

export interface SoakTargetResult {
  ok: boolean
  pkg: string
  minVersion: string
  soakDays: number
  target: string | null
  status: 'soaked' | 'awaiting-soak' | 'none-in-major-soaked' | 'error'
  publishedAt?: string
  ageDays?: number
  error?: string
}

export function compareSemverTuple(a: string, b: string): number {
  const ma = SEMVER_STABLE_RE.exec(a)
  const mb = SEMVER_STABLE_RE.exec(b)
  if (!ma || !mb) {
    return a.localeCompare(b)
  }
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) {
      return diff
    }
  }
  return 0
}

export function resolveSoakedPatchFromTimes(
  pkg: string,
  minVersion: string,
  times: Readonly<Record<string, string>>,
  options: { soakDays?: number; nowMs?: number } = {},
): SoakTargetResult {
  const soakDays = options.soakDays ?? 7
  const nowMs = options.nowMs ?? Date.now()
  const minMatch = SEMVER_STABLE_RE.exec(minVersion)
  if (!minMatch) {
    return {
      ok: false,
      pkg,
      minVersion,
      soakDays,
      target: null,
      status: 'error',
      error: `Invalid stable semver floor: ${minVersion}`,
    }
  }
  const major = minMatch[1]!
  const soaked: Array<{
    version: string
    publishedAt: string
    ageDays: number
  }> = []
  let newestInMajor:
    | { version: string; publishedAt: string; ageDays: number }
    | undefined

  for (const [version, publishedAt] of Object.entries(times)) {
    const m = SEMVER_STABLE_RE.exec(version)
    if (!m || m[1] !== major) {
      continue
    }
    if (compareSemverTuple(version, minVersion) < 0) {
      continue
    }
    const pubMs = Date.parse(publishedAt)
    if (!Number.isFinite(pubMs)) {
      continue
    }
    const ageDays = Math.floor((nowMs - pubMs) / MS_PER_DAY)
    const item = { version, publishedAt, ageDays }
    if (
      !newestInMajor ||
      compareSemverTuple(version, newestInMajor.version) > 0
    ) {
      newestInMajor = item
    }
    if (ageDays >= soakDays) {
      soaked.push(item)
    }
  }

  if (soaked.length > 0) {
    const sorted = soaked.toSorted((a, b) =>
      compareSemverTuple(a.version, b.version),
    )
    const best = sorted[sorted.length - 1]!
    return {
      ok: true,
      pkg,
      minVersion,
      soakDays,
      target: best.version,
      status: 'soaked',
      publishedAt: best.publishedAt,
      ageDays: best.ageDays,
    }
  }

  if (newestInMajor) {
    return {
      ok: false,
      pkg,
      minVersion,
      soakDays,
      target: null,
      status: 'awaiting-soak',
      publishedAt: newestInMajor.publishedAt,
      ageDays: newestInMajor.ageDays,
    }
  }

  return {
    ok: false,
    pkg,
    minVersion,
    soakDays,
    target: null,
    status: 'none-in-major-soaked',
  }
}

export function runNpmSoakTargetCli(
  argv: readonly string[] = process.argv.slice(2),
  fetchTimes?: (pkg: string) => Record<string, string>,
): number {
  const json = argv.includes('--json')
  const pkg = readFlagValue(argv, '--pkg')
  const minVersion = readFlagValue(argv, '--min')
  const soakRaw = readFlagValue(argv, '--soak-days')
  let soakDays = 7
  if (soakRaw !== undefined) {
    if (!/^\d+$/u.test(soakRaw)) {
      const msg = `Invalid --soak-days value "${soakRaw}"; expected non-negative integer.`
      if (json) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              pkg: pkg ?? '',
              minVersion: minVersion ?? '',
              soakDays: 0,
              target: null,
              status: 'error',
              error: msg,
            },
            null,
            2,
          ),
        )
      } else {
        console.error(msg)
      }
      return 1
    }
    soakDays = Number.parseInt(soakRaw, 10)
  }

  if (!pkg || !minVersion) {
    console.error(SCRIPT_META.help)
    return 1
  }

  let times: Record<string, string>
  try {
    if (fetchTimes) {
      times = fetchTimes(pkg)
    } else {
      const res = spawnSync('npm', ['view', pkg, 'time', '--json'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      if (res.status !== 0) {
        throw new Error(
          res.stderr.trim() || `npm view exited ${res.status ?? 1}`,
        )
      }
      times = JSON.parse(res.stdout || '{}') as Record<string, string>
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const errResult: SoakTargetResult = {
      ok: false,
      pkg,
      minVersion,
      soakDays,
      target: null,
      status: 'error',
      error: message,
    }
    if (json) {
      console.log(JSON.stringify(errResult, null, 2))
    } else {
      console.error(message)
    }
    return 1
  }

  const result = resolveSoakedPatchFromTimes(pkg, minVersion, times, {
    soakDays,
  })
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok && result.target) {
    console.log(result.target)
  } else if (result.status === 'error') {
    console.error(result.error ?? 'Invalid input')
  } else if (result.status === 'awaiting-soak') {
    console.log(
      `AWAITING-SOAK: ${pkg}@${minVersion} (age ${result.ageDays ?? 0}d < ${soakDays}d)`,
    )
  } else {
    console.log('NONE-IN-MAJOR-SOAKED')
  }
  return result.ok ? 0 : 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Resolve the highest soaked in-major npm patch version meeting the minimum release age gate',
  help: 'Usage: node scripts/sec/npm-soak-target.mts --pkg <name> --min <semver> [--soak-days 7] [--json]',
  json: 'native',
  intents: [
    'resolve soaked npm patch version',
    'check npm package release age soak gate',
    'find highest soaked in-major npm version',
  ],
  mutates: false,
  replaces: ['npm view * time'],
  recipes: [
    {
      intent: 'resolve 7 day soaked npm version json',
      args: ['--soak-days', '7', '--json'],
      mutates: false,
      describe: 'Check npm release age soak gate with a 7-day window as JSON',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runNpmSoakTargetCli, SCRIPT_META)
}

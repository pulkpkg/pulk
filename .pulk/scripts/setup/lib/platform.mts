#!/usr/bin/env node
/**
 * @file Prints the canonical Pulk platform string for this runner. Output:
 *   linux-x64, linux-arm64, linux-x64-musl, linux-arm64-musl, darwin-x64,
 *   darwin-arm64, win-x64, win-arm64. Replaces the uname + ldd dance repeated
 *   across action steps. Node gives us platform/arch directly, and
 *   `process.report` exposes libc (glibcVersionRuntime is the string "musl" on
 *   musl Node, otherwise a glibc version number). No shelling out. Usage: node
 *   .github/actions/lib/platform.mjs Exits non-zero on unsupported
 *   platform/arch.
 */

import { existsSync, readdirSync, realpathSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const archMap: Record<string, string | undefined> = {
  __proto__: null,
  arm64: 'arm64',
  x64: 'x64',
}
const platformMap: Record<string, string | undefined> = {
  __proto__: null,
  darwin: 'darwin',
  linux: 'linux',
  win32: 'win',
}

export interface DetectPlatformDeps {
  readonly platform?: string | undefined
  readonly arch?: string | undefined
  readonly glibcVersionRuntime?: unknown
  readonly existsSync?: ((target: string) => boolean) | undefined
  readonly readdirSync?: ((target: string) => string[]) | undefined
}

export function detectPlatform(deps: DetectPlatformDeps = {}): string {
  const rawPlatform = deps.platform ?? process.platform
  const rawArch = deps.arch ?? process.arch
  const arch = archMap[rawArch]
  const platform = platformMap[rawPlatform]

  if (!arch || !platform) {
    throw new Error(`unsupported runner: ${rawPlatform}-${rawArch}`)
  }

  let suffix = ''
  if (platform === 'linux') {
    const libc =
      'glibcVersionRuntime' in deps
        ? deps.glibcVersionRuntime
        : (
            process.report?.getReport() as
              | { header?: { glibcVersionRuntime?: unknown } }
              | undefined
          )?.header?.glibcVersionRuntime
    if (libc === 'musl') {
      suffix = '-musl'
    } else if (!libc) {
      // glibcVersionRuntime undefined on Linux is unusual — confirm
      // libc by probing for the musl dynamic loader. Both /lib/ld-musl-*
      // and /lib64/ld-musl-* are valid musl ABI paths.
      const pathExists = deps.existsSync ?? existsSync
      const readDir = deps.readdirSync ?? (readdirSync as (d: string) => string[])
      const probeDirs = ['/lib', '/lib64']
      const isMusl = probeDirs.some(d => {
        if (!pathExists(d)) {
          return false
        }
        try {
          return readDir(d).some(f => f.startsWith('ld-musl-'))
        } catch {
          return false
        }
      })
      if (isMusl) {
        suffix = '-musl'
      }
    }
  }

  return `${platform}-${arch}${suffix}`
}

export function runPlatformCli(deps: DetectPlatformDeps = {}): number {
  try {
    // Composite-action helper runs on the raw runner before setup-node; the
    // action's stdout IS the contract (consumed via `id: detect` output).
    // oxlint-disable-next-line pulk/no-console-prefer-logger -- composite-action
    console.log(detectPlatform(deps))
    return 0
  } catch (error) {
    // This helper runs on the raw runner before setup-node.
    // oxlint-disable-next-line pulk/no-console-prefer-logger -- raw runner
    console.error(`× ${(error as Error).message}`)
    return 1
  }
}

export const SCRIPT_META = {
  describe:
    'Print the canonical Pulk platform string (os-arch[-musl]) for the current runner',
  help: 'Usage: node .pulk/scripts/setup/lib/platform.mts',
  json: 'none',
  intents: ['detect runner platform'],
  mutates: false,
} as const

function isMain(entry = process.argv[1]): boolean {
  return Boolean(
    entry &&
      existsSync(entry) &&
      realpathSync(fileURLToPath(import.meta.url)) === realpathSync(entry),
  )
}

if (isMain()) {
  process.exitCode = runPlatformCli()
}

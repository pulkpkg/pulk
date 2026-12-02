/**
 * @file Resolve the optional native `@pulk/cli-exe-<tail>` binary with JS
 *   fallback.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { isNativeRuntime } from './target.mts'

export function detectCliPlatformTail(): string {
  const { arch, platform } = process
  if (platform === 'linux') {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined
    const isMusl = !report?.header?.glibcVersionRuntime
    return isMusl ? `linux-${arch}-musl` : `linux-${arch}`
  }
  return `${platform}-${arch}`
}

export function cliPlatformPackageName(tail: string): string {
  return `@pulk/cli-exe-${tail}`
}

export function resolveCliNativeBinary(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (env['PULK_CLI_USE_JS'] === '1' || isNativeRuntime()) {
    return undefined
  }
  const override = env['PULK_CLI_BIN']
  if (override && existsSync(override)) {
    return override
  }
  const pkgName = cliPlatformPackageName(detectCliPlatformTail())
  try {
    const require = createRequire(import.meta.url)
    const pkgJson = require.resolve(`${pkgName}/package.json`)
    const binName = process.platform === 'win32' ? 'pulk.exe' : 'pulk'
    const candidate = path.join(path.dirname(pkgJson), binName)
    return existsSync(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

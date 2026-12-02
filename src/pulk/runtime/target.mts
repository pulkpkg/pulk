/**
 * @file Shared native-runtime target detection and process/setup helpers.
 */

import process from 'node:process'

export type PulkRuntimeTarget = 'tsn' | 'perry' | 'node'

let activeTarget: PulkRuntimeTarget | undefined

export function registerRuntimeTarget(
  target: PulkRuntimeTarget | undefined,
): void {
  activeTarget = target
}

export function getRuntimeTarget(): PulkRuntimeTarget {
  if (activeTarget) {
    return activeTarget
  }
  const target = process.env['PULK_RUNTIME_TARGET']
  if (target === 'tsn' || target === 'perry') {
    return target
  }
  const versions = process.versions as Record<string, unknown>
  if (typeof versions['tsn'] === 'string') {
    return 'tsn'
  }
  if (typeof versions['perry'] === 'string') {
    return 'perry'
  }
  return 'node'
}

export function isNativeRuntime(): boolean {
  return getRuntimeTarget() !== 'node'
}

/**
 * Workaround for `typenoon/tsn#43` (TSN reports `process.versions.node` as
 * `v24.x`) and Perry's non-Node `process.versions.node`.
 */
export function shouldSkipRuntimeNodeVersionCheck(
  version: string | undefined,
): boolean {
  return version === undefined && isNativeRuntime()
}

/**
 * Workaround for `typenoon/tsn#40` (TSN lacks `--experimental-ffi`) and
 * Perry's standalone runtime lacking Node's `--experimental-ffi` CLI flag.
 */
export function resolveRuntimeSetupExecutable(): string {
  return isNativeRuntime() ? 'node' : process.execPath
}

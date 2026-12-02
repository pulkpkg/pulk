/**
 * @file Namespace-handling helpers — `extractOptions` normalises the
 *   polymorphic first argument that every `*Ns` function takes,
 *   `getDebugJsInstance` per-namespace caches the underlying `debug-js`
 *   instance with `customLog` patched in, and `isEnabled` / `isDebug` /
 *   `isDebugNs` are the gate predicates every output function consults before
 *   writing.
 */

import { getDebug } from '../env/debug.mjs'
import { getPulkDebug } from '../env/pulk.mjs'
import { StringPrototypeStartsWith } from '../primordials/string.mjs'

import { customLog, debugByNamespace, getDebugJs } from './shared.mjs'

import type { DebugOptions, NamespacesOrOptions } from './types.mjs'

/**
 * Extract options from namespaces parameter.
 *
 * @private
 */
export function extractOptions(namespaces: NamespacesOrOptions): DebugOptions {
  return namespaces !== null && typeof namespaces === 'object'
    ? ({ __proto__: null, ...namespaces } as DebugOptions)
    : ({ __proto__: null, namespaces } as DebugOptions)
}

/**
 * Get or create a debug instance for a namespace.
 *
 * @private
 */
export function getDebugJsInstance(namespace: string) {
  let inst = debugByNamespace.get(namespace)
  // Per-namespace cache hit; first-call always misses. Same-namespace
  // hit fires only when isEnabled() reuses the cached probe.
  /* c8 ignore start - cache-hit arm needs a repeated same-namespace probe */
  if (inst) {
    return inst
  }
  /* c8 ignore stop */
  const debugJs = getDebugJs()
  /* c8 ignore start - error/notice auto-enable needs PULK_DEBUG without DEBUG */
  if (
    !getDebug() &&
    getPulkDebug() &&
    (namespace === 'error' || namespace === 'notice')
  ) {
    debugJs.enable(namespace)
  }
  /* c8 ignore stop */
  /* c8 ignore next - External debug library call */
  inst = debugJs(namespace)
  inst.log = customLog
  debugByNamespace.set(namespace, inst)
  return inst
}

/**
 * Check if debug mode is enabled.
 */
export function isDebug(): boolean {
  return isPulkDebugEnabled()
}

/**
 * Check if debug mode is enabled.
 */
export function isDebugNs(namespaces: string | undefined): boolean {
  return isPulkDebugEnabled() && isEnabled(namespaces)
}

/**
 * Check if debug is enabled for given namespaces.
 *
 * @private
 */
export function isEnabled(namespaces: string | undefined) {
  // Check if debugging is enabled at all
  if (!getPulkDebug()) {
    return false
  }
  if (typeof namespaces !== 'string' || !namespaces || namespaces === '*') {
    return true
  }
  // Namespace splitting logic is based the 'debug' package implementation:
  // https://github.com/debug-js/debug/blob/4.4.1/src/common.js#L169-L173.
  const split = namespaces
    .trim()
    .replace(/\s+/g, ',')
    .split(',')
    .filter(Boolean)
  const names = []
  const skips = []
  for (let i = 0, { length } = split; i < length; i += 1) {
    const ns = split[i]!
    if (StringPrototypeStartsWith(ns, '-')) {
      skips.push(ns.slice(1))
    } else {
      names.push(ns)
    }
  }
  if (names.length && !names.some(ns => getDebugJsInstance(ns).enabled)) {
    return false
  }
  return skips.every(ns => !getDebugJsInstance(ns).enabled)
}

/**
 * Whether PULK_DEBUG enables debug output. A namespace value like `*` or
 * `pulk:foo` enables it (these aren't boolean literals, so `envAsBoolean`
 * alone would wrongly read them as false); an explicit boolean-false (`0`,
 * `false`, `no`) or an empty/unset value disables it.
 */
export function isPulkDebugEnabled(): boolean {
  const value = getPulkDebug()
  if (!value) {
    return false
  }
  const lower = value.trim().toLowerCase()
  if (lower === '0' || lower === 'false' || lower === 'no') {
    return false
  }
  return true
}

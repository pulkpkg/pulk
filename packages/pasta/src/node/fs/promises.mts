// MIT licensed. See LICENSE in the generated library.
import __pulkBuiltin0 from 'node:fs/promises'
/**
 * @file Lazy-loader for `node:fs/promises`. See `node/fs.ts` for the design
 *   rationale shared across all `node/*.ts` lazy-loaders.
 */

import { IS_NODE } from '../../constants/runtime.mts'

let fsPromises

export function getNodeFsPromises() {
  if (!IS_NODE) {
    return undefined
  }
  // Bare specifier, not node:, so webpack resolve.fallback / the browser
  // field can stub this builtin in browser bundles; a node: prefix throws
  // UnhandledSchemeError there.
  fsPromises ??= __pulkBuiltin0
  return fsPromises
}

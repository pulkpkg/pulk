/**
 * @file Cache write entrypoints — `put` inserts or replaces by key and
 *   `remove` deletes a single key. Both reject wildcards; for pattern
 *   deletes use `clear({ prefix: 'foo*' })`.
 */

import { getPulkCacacheDir } from '../paths/pulk.mjs'
import { TypeErrorCtor } from '../primordials/error.mjs'
import { StringPrototypeIncludes } from '../primordials/string.mjs'

import { getCacache } from './shared.mjs'

import type { PutOptions } from './types.mjs'

/**
 * Put data into the Pulk shared cache with a key.
 *
 * @example
 *   ;```typescript
 *   await put('pulk-sdk:scans:abc123', Buffer.from('result data'))
 *   ```
 *
 * @throws {TypeError} If key contains wildcards (*)
 */
export async function put(
  key: string,
  data: string | Buffer,
  options?: PutOptions | undefined,
) {
  if (StringPrototypeIncludes(key, '*')) {
    throw new TypeErrorCtor(
      'Cache key cannot contain wildcards (*). Wildcards are only supported in clear({ prefix: "pattern*" }).',
    )
  }
  const cacache = getCacache()
  /* c8 ignore next - External cacache call */
  return await cacache.put(getPulkCacacheDir(), key, data, options)
}

/**
 * Remove an entry from the Pulk shared cache by key.
 *
 * @example
 *   ;```typescript
 *   await remove('pulk-sdk:scans:abc123')
 *   ```
 *
 * @throws {TypeError} If key contains wildcards (*)
 */
// Rationale: published leaf API; the module path carries the domain
export async function remove(key: string): Promise<unknown> {
  if (StringPrototypeIncludes(key, '*')) {
    throw new TypeErrorCtor(
      'Cache key cannot contain wildcards (*). Use clear({ prefix: "pattern*" }) to remove multiple entries.',
    )
  }
  const cacache = getCacache()
  /* c8 ignore next - External cacache call */
  return await cacache.rm.entry(getPulkCacacheDir(), key)
}

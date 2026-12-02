/**
 * @file Cache read entrypoints: `get` throws on miss and `safeGet` returns
 *   `undefined` on miss. Both reject keys containing wildcards; bulk reads go
 *   through `clear` / `ls` patterns.
 */

import { getPulkCacacheDir } from '../paths/pulk.mjs'
import { TypeErrorCtor } from '../primordials/error.mjs'
import { StringPrototypeIncludes } from '../primordials/string.mjs'

import { getCacache } from './shared.mjs'

import type { CacheEntry, GetOptions } from './types.mjs'

/**
 * Get data from the Pulk shared cache by key.
 *
 * @example
 *   ;```typescript
 *   const entry = await get('pulk-sdk:scans:abc123')
 *   console.log(entry.data.toString('utf8'))
 *   ```
 *
 * @throws {Error} When cache entry is not found.
 * @throws {TypeError} If key contains wildcards (*)
 */
// Rationale: published leaf API; the module path carries the domain
export async function get(
  key: string,
  options?: GetOptions | undefined,
): Promise<CacheEntry> {
  if (StringPrototypeIncludes(key, '*')) {
    throw new TypeErrorCtor(
      'Cache key cannot contain wildcards (*). Wildcards are only supported in clear({ prefix: "pattern*" }).',
    )
  }
  const cacache = getCacache()
  /* c8 ignore next - External cacache call */
  return await cacache.get(getPulkCacacheDir(), key, options)
}

/**
 * Get data from the Pulk shared cache by key without throwing.
 *
 * @example
 *   ;```typescript
 *   const entry = await safeGet('pulk-sdk:scans:abc123')
 *   if (entry) {
 *     console.log(entry.data.toString('utf8'))
 *   }
 *   ```
 */
export async function safeGet(
  key: string,
  options?: GetOptions | undefined,
): Promise<CacheEntry | undefined> {
  try {
    return await get(key, options)
  } catch {
    return undefined
  }
}

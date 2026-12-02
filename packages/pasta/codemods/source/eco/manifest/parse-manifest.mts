/**
 * @file `parseManifest(content, ecosystem)` — dispatches to the right
 *   per-ecosystem manifest parser. On pulk-runtime's native Node binary this
 *   routes to `node:native-manifest`'s native `parseManifest`; on stock Node it
 *   dispatches to `src/eco/<eco>/parse-manifest.ts` (or `parse-package-json.ts`
 *   for npm). Throws `ManifestError(ERR_UNSUPPORTED)` for ecosystems with no
 *   parser yet (e.g. `'composer'`).
 */

import { ManifestError } from './manifest-error.mjs'
import { parsePackageJson } from '../npm/parse-package-json.mjs'

import type { ParsedManifest } from './types.mjs'
import type { EcosystemString } from '../purl.mjs'

export function jsParseManifest(
  content: string,
  ecosystem: EcosystemString,
): ParsedManifest {
  switch (ecosystem) {
    case 'npm':
      return parsePackageJson(content)
    default:
      throw new ManifestError(
        `Unsupported ecosystem: ${ecosystem}`,
        'ERR_UNSUPPORTED',
      )
  }
}

export const parseManifest: (
  content: string,
  ecosystem: EcosystemString,
) => ParsedManifest = jsParseManifest

/**
 * @file `parse(filename, content)` — auto-detects format from filename then
 *   dispatches to `parseManifest` or `parseLockfile`. Throws
 *   `ManifestError(ERR_UNKNOWN_FORMAT)` when the filename doesn't match any
 *   recognized manifest or lockfile basename.
 */

import { ManifestError } from './manifest-error.mjs'
import { detectFormat } from './detect-format.mjs'
import { parseLockfile } from './parse-lockfile.mjs'
import { parseManifest } from './parse-manifest.mjs'

import type { ParsedLockfile, ParsedManifest } from './types.mjs'

export function jsParse(
  filename: string,
  content: string,
): ParsedManifest | ParsedLockfile {
  const format = detectFormat(filename)
  if (!format) {
    throw new ManifestError(
      `Unknown file format: ${filename}`,
      'ERR_UNKNOWN_FORMAT',
    )
  }
  if (format.type === 'manifest') {
    return parseManifest(content, format.ecosystem)
  }
  return parseLockfile(content, format.ecosystem, format.format)
}

// Rationale: published leaf API; the module path carries the domain
export const parse: (
  filename: string,
  content: string,
) => ParsedManifest | ParsedLockfile = jsParse

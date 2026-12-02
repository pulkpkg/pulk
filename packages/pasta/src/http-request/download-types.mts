// MIT licensed. See LICENSE in the generated library.

/**
 * @file Types for HTTP download + checksum-fetch operations. Split out of
 *   `http-request/types.ts` for size hygiene.
 *
 *   - `HttpDownloadOptions` / `HttpDownloadResult` — file-download surface
 *   - `ChecksumFile` / `FetchChecksumFileOptions` — checksum-file helpers
 */

import type { IncomingHttpHeaders } from 'node:http'
import type { Writable } from 'node:stream'

/**
 * Injectable destination stream used for direct-to-filesystem transforms.
 */
export type DownloadWriteStream = Writable

/**
 * Configuration options for file downloads.
 */
export interface HttpDownloadOptions {
  ca?: string | Buffer | Array<string | Buffer> | undefined
  createWriteStream?:
    | ((destPath: string, options?: { size?: number }) => DownloadWriteStream)
    | undefined
  followRedirects?: boolean | undefined
  headers?: Record<string, string> | undefined
  integrity?: string | undefined
  logger?: { log: (message: string) => void } | undefined
  maxRedirects?: number | undefined
  onProgress?: ((downloaded: number, total: number) => void) | undefined
  progressInterval?: number | undefined
  retries?: number | undefined
  retryDelay?: number | undefined
  sha256?: string | undefined
  timeout?: number | undefined
}

/**
 * Result of a successful file download.
 */
export interface HttpDownloadResult {
  headers: IncomingHttpHeaders
  integrity: string
  ok: boolean
  path: string
  sha256: string
  size: number
  status: number
  statusText: string
}

/**
 * Map of filenames to SRI integrity strings (`sha256-<base64>=`). Returned by
 * `parseChecksumFile` / `fetchChecksumFile`. Pass through `parseHash(x).hex`
 * to feed `httpDownload({ sha256 })`, or pass the SRI string directly to
 * consumers that accept SRI.
 *
 * @example
 *   ;```ts
 *   const sums: ChecksumFile = {
 *     'file.zip': 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
 *     'other.tar.gz': 'sha256-...',
 *   }
 *   ```
 */
export type ChecksumFile = Record<string, string>

/**
 * Options for fetching a checksum file from a URL.
 */
export interface FetchChecksumFileOptions {
  ca?: string | Buffer | Array<string | Buffer> | undefined
  headers?: Record<string, string> | undefined
  retries?: number | undefined
  retryDelay?: number | undefined
  timeout?: number | undefined
}

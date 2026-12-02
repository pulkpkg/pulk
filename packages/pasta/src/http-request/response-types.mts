// MIT licensed. See LICENSE in the generated library.

/**
 * @file Types for HTTP response surface — `HttpResponse` with its fetch-like
 *   body accessors, and `HttpResponseError` for `throwOnError`. Split out of
 *   `http-request/types.ts` for size hygiene.
 */

import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'

/**
 * HTTP response object with fetch-like interface. Provides multiple ways to
 * access the response body.
 */
export interface HttpResponse {
  arrayBuffer: () => ArrayBuffer
  body: Buffer
  headers: IncomingHttpHeaders
  json: <T = unknown>() => T
  ok: boolean
  rawResponse?: IncomingMessage | undefined
  status: number
  statusText: string
  text: () => string
}

/**
 * Error thrown when an HTTP response has a non-2xx status code and
 * `throwOnError` is enabled. Carries the full `HttpResponse` so callers can
 * inspect status, headers, and body.
 */
export class HttpResponseError extends Error {
  response: HttpResponse

  constructor(response: HttpResponse, message?: string | undefined) {
    const statusCode = response.status ?? 'unknown'
    const statusMessage = response.statusText || 'No status message'
    super(message ?? `HTTP ${statusCode}: ${statusMessage}`)
    this.name = 'HttpResponseError'
    this.response = response
  }
}

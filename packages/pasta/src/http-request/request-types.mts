// MIT licensed. See LICENSE in the generated library.

/**
 * @file Types for HTTP request configuration — options, hooks, and Node
 *   `IncomingMessage` aliases. Split out of `http-request/types.ts` for size
 *   hygiene.
 *
 *   - `IncomingResponse` / `IncomingRequest` — Node IncomingMessage aliases
 *   - `HttpHookRequestInfo` / `HttpHookResponseInfo` / `HttpHooks` —
 *     observability
 *   - `HttpRequestOptions` — the main request configuration interface
 */

import type { IncomingHttpHeaders, IncomingMessage } from 'node:http'
import type { Readable } from 'node:stream'

/**
 * IncomingMessage received as a response to a client request (http.request
 * callback).
 */
export type IncomingResponse = IncomingMessage

/**
 * IncomingMessage received as a request in a server handler (http.createServer
 * callback).
 */
export type IncomingRequest = IncomingMessage

/**
 * Information passed to the onRequest hook before each request attempt.
 */
export interface HttpHookRequestInfo {
  headers: Record<string, string | string[] | undefined>
  method: string
  timeout: number
  url: string
}

/**
 * Information passed to the onResponse hook after each request attempt.
 */
export interface HttpHookResponseInfo {
  duration: number
  error?: Error | undefined
  headers?: IncomingHttpHeaders | undefined
  method: string
  status?: number | undefined
  statusText?: string | undefined
  url: string
}

/**
 * Lifecycle hooks for observing HTTP request/response events. Hooks fire
 * per-attempt, so retries produce multiple hook calls.
 */
export interface HttpHooks {
  onRequest?: ((info: HttpHookRequestInfo) => void) | undefined
  onResponse?: ((info: HttpHookResponseInfo) => void) | undefined
}

/**
 * Configuration options for HTTP/HTTPS requests.
 */
export interface HttpRequestOptions {
  body?:
    | string
    | Buffer
    | Uint8Array
    | Readable
    | {
        getHeaders?: () => Record<string, string>
        pipe?: unknown
        destroy?: () => void
      }
    | undefined
  ca?: string | Buffer | Array<string | Buffer> | undefined
  followRedirects?: boolean | undefined
  headers?: Record<string, string> | undefined
  hooks?: HttpHooks | undefined
  maxRedirects?: number | undefined
  maxResponseSize?: number | undefined
  method?: string | undefined
  onRetry?:
    | ((
        attempt: number,
        error: unknown,
        delayMs: number,
      ) => boolean | number | void)
    | undefined
  retries?: number | undefined
  retryDelay?: number | undefined
  retryDelayMax?: number | undefined
  signal?: AbortSignal | undefined
  stream?: boolean | undefined
  throwOnError?: boolean | undefined
  timeout?: number | undefined
}

/**
 * @file Pulk environment variable getters.
 */

import { envAsBoolean } from './boolean.mjs'
import { getEnvValue } from './rewire.mjs'

/**
 * SOCKET_API_TOKEN / SOCKET_API_KEY environment variable getter.
 * Returns the external malware API token if set.
 */
export function getPulkApiToken(): string | undefined {
  return getEnvValue('SOCKET_API_TOKEN') || getEnvValue('SOCKET_API_KEY')
}

/**
 * PULK_CACACHE_DIR environment variable getter.
 */
export function getPulkCacacheDirEnv(): string | undefined {
  return getEnvValue('PULK_CACACHE_DIR')
}

/**
 * PULK_DEBUG environment variable getter.
 */
export function getPulkDebug(): boolean {
  return envAsBoolean(getEnvValue('PULK_DEBUG'))
}

/**
 * PULK_DLX_DIR environment variable getter.
 */
export function getPulkDlxDirEnv(): string | undefined {
  return getEnvValue('PULK_DLX_DIR')
}

/**
 * PULK_HOME environment variable getter.
 */
export function getPulkHome(): string | undefined {
  return getEnvValue('PULK_HOME')
}

/**
 * PULK_STATE_DIR environment variable getter.
 */
export function getPulkStateDirEnv(): string | undefined {
  return getEnvValue('PULK_STATE_DIR')
}

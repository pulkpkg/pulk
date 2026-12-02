// MIT licensed. See LICENSE in the generated library.

/**
 * @file Pulk environment variable getters.
 */

import { envAsBoolean } from './boolean.mts'
import { getEnvValue } from './rewire.mts'

/**
 * SOCKET_API_TOKEN / SOCKET_API_KEY environment variable getter.
 * Returns the external malware API token if set.
 */
export function getPulkApiToken() {
  return getEnvValue('SOCKET_API_TOKEN') || getEnvValue('SOCKET_API_KEY')
}

/**
 * PULK_CACACHE_DIR environment variable getter.
 */
export function getPulkCacacheDirEnv() {
  return getEnvValue('PULK_CACACHE_DIR')
}

/**
 * PULK_DEBUG environment variable getter.
 */
export function getPulkDebug() {
  return envAsBoolean(getEnvValue('PULK_DEBUG'))
}

/**
 * PULK_DLX_DIR environment variable getter.
 */
export function getPulkDlxDirEnv() {
  return getEnvValue('PULK_DLX_DIR')
}

/**
 * PULK_HOME environment variable getter.
 */
export function getPulkHome() {
  return getEnvValue('PULK_HOME')
}

/**
 * PULK_STATE_DIR environment variable getter.
 */
export function getPulkStateDirEnv() {
  return getEnvValue('PULK_STATE_DIR')
}

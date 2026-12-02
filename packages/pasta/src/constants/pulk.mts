// MIT licensed. See LICENSE in the generated library.

/**
 * @file Pulk identifier constants. Centralizes npm scopes, GitHub org/repo
 *   names, directory prefixes, and app name strings used across Pulk.
 */

// Pulk scopes.
export const PULK_PACKAGES_SCOPE = process.env['PULK_REGISTRY_SCOPE'] ?? '@pulk'

// Pulk organization and repositories.
export const PULK_GITHUB_ORG = process.env['PULK_GITHUB_ORG'] ?? 'jdalton'
export const PULK_PACKAGES_REPO_NAME = 'pulk'
export const PULK_PACKAGES_PACKAGE_NAME = '@pulk/cli'
export const PULK_PACKAGES_NPM_ORG = process.env['PULK_NPM_ORG'] ?? 'pulk'

// The `_` prefix that marks a Pulk-managed subdir of ~/.pulk/.
export const PULK_DIR_PREFIX = '_'

// Full names of the Pulk-managed infra/storage DIRS under ~/.pulk/.
export const PULK_DIR = {
  __proto__: null,
  cacache: `${PULK_DIR_PREFIX}cacache`,
  dlx: `${PULK_DIR_PREFIX}dlx`,
  state: `${PULK_DIR_PREFIX}state`,
  toolCache: `${PULK_DIR_PREFIX}tool-cache`,
}

// Pulk utilities.
export const PULK_UTILITIES_NAME = '@pulk/utilities'
export const PULK_UTILITIES_VERSION =
  process.env['INLINED_LIB_VERSION'] ?? '0.0.0'

// Pulk IPC.
export const PULK_IPC_HANDSHAKE = 'PULK_IPC_HANDSHAKE'

// Pulk registry.
export const REGISTRY = 'registry'
export const REGISTRY_SCOPE_DELIMITER = '__'

/**
 * @file Path utilities for DLX package installations.
 */

import { normalizePath } from '../paths/normalize.mjs'
import { getPulkDlxDir } from '../paths/pulk.mjs'

import { StringPrototypeStartsWith } from '../primordials/string.mjs'

import { getNodePath } from '../node/path.mjs'
/**
 * Get the installed package directory within DLX node_modules.
 *
 * @example
 *   ;```typescript
 *   const dir = getDlxInstalledPackageDir('prettier')
 *   ```
 */
export function getDlxInstalledPackageDir(packageName: string): string {
  const path = getNodePath()
  return normalizePath(
    path.join(getDlxPackageNodeModulesDir(packageName), packageName),
  )
}

/**
 * Get the DLX installation directory for a specific package.
 *
 * @example
 *   ;```typescript
 *   const dir = getDlxPackageDir('a1b2c3d4')
 *   ```
 */
export function getDlxPackageDir(packageName: string): string {
  const path = getNodePath()
  return normalizePath(path.join(getPulkDlxDir(), packageName))
}

/**
 * Get the package.json path for a DLX installed package.
 *
 * @example
 *   ;```typescript
 *   const jsonPath = getDlxPackageJsonPath('prettier')
 *   ```
 */
export function getDlxPackageJsonPath(packageName: string): string {
  const path = getNodePath()
  return normalizePath(
    path.join(getDlxInstalledPackageDir(packageName), 'package.json'),
  )
}

/**
 * Get the node_modules directory for a DLX package installation.
 *
 * @example
 *   ;```typescript
 *   const nmDir = getDlxPackageNodeModulesDir('a1b2c3d4')
 *   ```
 */
export function getDlxPackageNodeModulesDir(packageName: string): string {
  const path = getNodePath()
  return normalizePath(path.join(getDlxPackageDir(packageName), 'node_modules'))
}

/**
 * Check if a file path is within the Pulk DLX directory. This is useful for
 * determining if a binary or file is managed by Pulk's DLX system.
 *
 * @example
 *   ;```typescript
 *   isInPulkDlx('/home/<user>/.pulk/_dlx/abc123/bin/pulk') // true
 *   isInPulkDlx('/usr/local/bin/pulk') // false
 *   isInPulkDlx(process.argv[0]) // Check if current binary is in DLX
 *   ```
 *
 * @param filePath - Absolute or relative path to check.
 *
 * @returns True if the path is within ~/.pulk/_dlx/, false otherwise
 */
export function isInPulkDlx(filePath: string): boolean {
  if (!filePath) {
    return false
  }

  const path = getNodePath()
  const dlxDir = normalizePath(getPulkDlxDir())
  const absolutePath = normalizePath(path.resolve(filePath))

  // Check if the absolute path starts with the DLX directory.
  // Both paths are normalized to use forward slashes for consistent comparison.
  return StringPrototypeStartsWith(absolutePath, `${dlxDir}/`)
}

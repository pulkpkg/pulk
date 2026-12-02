/**
 * @file Unit tests for Pulk ecosystem path utilities. Tests Pulk-specific
 *   directory path getters for caching and storage:
 *
 *   - getPulkHomePath() / getPulkUserDir() - base ~/.pulk directory
 *   - getPulkAppDir() - application directory
 *   - getPulkAppCacheDir() - app-level cache storage
 *   - getPulkAppCacheTtlDir() - TTL-based cache directory
 *   - getPulkCacacheDir() - cacache content-addressable cache directory
 *   - getPulkDlxDir() - dlx (name+version binary store) directory
 *   - getPulkStateDir() - _state directory for version-less persistent app
 *     state
 *   - getPulkAppStateDir() / getPulkAppRuntimeDir() - per-app state + run/
 *     dir (daemon socket + lock) Tests validate path existence, normalization,
 *     cross-platform consistency, and aliasing. These paths are critical for
 *     Pulk tool state management and caching strategies.
 */

import { normalizePath } from '../../../../packages/pasta/src/paths/normalize.mts'
import process from 'node:process'
import {
  getPulkAppCacheDir,
  getPulkAppCacheTtlDir,
  getPulkAppDir,
  getPulkAppRuntimeDir,
  getPulkAppStateDir,
  getPulkCacacheDir,
  getPulkDlxDir,
  getPulkHomePath,
  getPulkStateDir,
  getPulkUserDir,
} from '../../../../packages/pasta/src/paths/pulk.mts'
import { describe, expect, it } from 'vitest'

describe('paths', () => {
  describe('getPulkHomePath', () => {
    it('should return the Pulk home directory', () => {
      const result = getPulkHomePath()
      expect(result).toBeTruthy()
      expect(result).toContain('.pulk')
      expect(typeof result).toBe('string')
    })

    it('should be an alias for getPulkUserDir', () => {
      const homePath = getPulkHomePath()
      const userDir = getPulkUserDir()
      expect(homePath).toBe(userDir)
    })

    it('should return normalized path', () => {
      const result = getPulkHomePath()
      expect(result).not.toContain('\\')
      if (process.platform === 'win32') {
        expect(normalizePath(result)).toMatch(/^[A-Za-z]:\//)
      } else {
        expect(normalizePath(result)).toMatch(/^\//)
      }
    })
  })

  describe('getPulkUserDir', () => {
    it('should return the Pulk user directory', () => {
      const result = getPulkUserDir()
      expect(result).toBeTruthy()
      expect(result).toContain('.pulk')
      expect(typeof result).toBe('string')
    })

    it('should end with .pulk directory', () => {
      const result = getPulkUserDir()
      expect(normalizePath(result)).toMatch(/\.pulk$/)
    })

    it('should be absolute path', () => {
      const result = getPulkUserDir()
      if (process.platform === 'win32') {
        expect(normalizePath(result)).toMatch(/^[A-Za-z]:\//)
      } else {
        expect(normalizePath(result)).toMatch(/^\//)
      }
    })

    it('should use forward slashes', () => {
      const result = getPulkUserDir()
      expect(result).not.toContain('\\')
    })
  })

  describe('getPulkAppDir', () => {
    it('should return app directory with underscore prefix', () => {
      const result = getPulkAppDir('myapp')
      expect(result).toContain('.pulk/_myapp')
    })

    it('should work with different app names', () => {
      const app1 = getPulkAppDir('app1')
      const app2 = getPulkAppDir('app2')
      expect(app1).toContain('_app1')
      expect(app2).toContain('_app2')
      expect(app1).not.toBe(app2)
    })

    it('should return normalized path', () => {
      const result = getPulkAppDir('test')
      expect(result).not.toContain('\\')
    })

    it('should handle empty app name', () => {
      const result = getPulkAppDir('')
      expect(result).toContain('.pulk/_')
      expect(normalizePath(result)).toMatch(/\/_$/)
    })

    it('should handle app name with special characters', () => {
      const result = getPulkAppDir('my-app.test')
      expect(result).toContain('_my-app.test')
    })

    it('should be under Pulk user directory', () => {
      const userDir = getPulkUserDir()
      const appDir = getPulkAppDir('test')
      expect(appDir).toContain(userDir)
    })
  })

  describe('getPulkCacacheDir', () => {
    it('should return cacache directory', () => {
      const result = getPulkCacacheDir()
      expect(result).toContain('.pulk/_cacache')
    })

    it('should return normalized path', () => {
      const result = getPulkCacacheDir()
      expect(result).not.toContain('\\')
    })

    it('should be under Pulk user directory when env var not set', () => {
      const userDir = getPulkUserDir()
      const cacacheDir = getPulkCacacheDir()
      expect(cacacheDir).toContain(userDir)
    })
  })

  describe('getPulkDlxDir', () => {
    it('should return DLX directory', () => {
      const result = getPulkDlxDir()
      expect(result).toContain('.pulk/_dlx')
    })

    it('should return normalized path', () => {
      const result = getPulkDlxDir()
      expect(result).not.toContain('\\')
    })

    it('should be under Pulk user directory', () => {
      const userDir = getPulkUserDir()
      const dlxDir = getPulkDlxDir()
      expect(dlxDir).toContain(userDir)
    })
  })

  describe('getPulkAppCacheDir', () => {
    it('should return app cache directory', () => {
      const result = getPulkAppCacheDir('myapp')
      expect(result).toContain('.pulk/_myapp/cache')
    })

    it('should be under app directory', () => {
      const appDir = getPulkAppDir('test')
      const cacheDir = getPulkAppCacheDir('test')
      expect(cacheDir).toContain(appDir)
      expect(normalizePath(cacheDir)).toMatch(/cache$/)
    })

    it('should return normalized path', () => {
      const result = getPulkAppCacheDir('test')
      expect(result).not.toContain('\\')
    })

    it('should work with different app names', () => {
      const cache1 = getPulkAppCacheDir('app1')
      const cache2 = getPulkAppCacheDir('app2')
      expect(cache1).toContain('_app1/cache')
      expect(cache2).toContain('_app2/cache')
      expect(cache1).not.toBe(cache2)
    })

    it('should handle empty app name', () => {
      const result = getPulkAppCacheDir('')
      expect(result).toContain('.pulk/_/cache')
    })
  })

  describe('getPulkAppCacheTtlDir', () => {
    it('should return app TTL cache directory', () => {
      const result = getPulkAppCacheTtlDir('myapp')
      expect(result).toContain('.pulk/_myapp/cache/ttl')
    })

    it('should be under app cache directory', () => {
      const cacheDir = getPulkAppCacheDir('test')
      const ttlDir = getPulkAppCacheTtlDir('test')
      expect(ttlDir).toContain(cacheDir)
      expect(normalizePath(ttlDir)).toMatch(/ttl$/)
    })

    it('should return normalized path', () => {
      const result = getPulkAppCacheTtlDir('test')
      expect(result).not.toContain('\\')
    })

    it('should work with different app names', () => {
      const ttl1 = getPulkAppCacheTtlDir('app1')
      const ttl2 = getPulkAppCacheTtlDir('app2')
      expect(ttl1).toContain('_app1/cache/ttl')
      expect(ttl2).toContain('_app2/cache/ttl')
      expect(ttl1).not.toBe(ttl2)
    })

    it('should handle empty app name', () => {
      const result = getPulkAppCacheTtlDir('')
      expect(result).toContain('.pulk/_/cache/ttl')
    })
  })

  describe('getPulkStateDir', () => {
    it('should return the _state infra directory', () => {
      const result = getPulkStateDir()
      expect(result).toContain('.pulk/_state')
    })

    it('should return normalized path', () => {
      const result = getPulkStateDir()
      expect(result).not.toContain('\\')
    })

    it('should be under Pulk user directory', () => {
      const userDir = getPulkUserDir()
      const stateDir = getPulkStateDir()
      expect(stateDir).toContain(userDir)
    })
  })

  describe('getPulkAppStateDir', () => {
    it('should nest the app inside _state', () => {
      const result = getPulkAppStateDir('acorn')
      expect(result).toContain('.pulk/_state/acorn')
    })

    it('should nest under the _state dir', () => {
      const result = getPulkAppStateDir('acorn')
      expect(normalizePath(result)).toMatch(/\/_state\/acorn$/)
    })
  })

  describe('getPulkAppRuntimeDir', () => {
    it('should return the app run/ dir under _state', () => {
      const result = getPulkAppRuntimeDir('acorn')
      expect(result).toContain('.pulk/_state/acorn/run')
    })

    it('should end with the app state dir + /run', () => {
      const runDir = getPulkAppRuntimeDir('acorn')
      expect(normalizePath(runDir)).toMatch(/\/_state\/acorn\/run$/)
    })

    it('should return normalized path', () => {
      const result = getPulkAppRuntimeDir('acorn')
      expect(result).not.toContain('\\')
    })
  })

  describe('path hierarchy', () => {
    it('should maintain correct directory hierarchy', () => {
      const userDir = getPulkUserDir()
      const appDir = getPulkAppDir('test')
      const cacheDir = getPulkAppCacheDir('test')
      const ttlDir = getPulkAppCacheTtlDir('test')

      // User dir should be the base
      expect(appDir).toContain(userDir)
      expect(cacheDir).toContain(userDir)
      expect(ttlDir).toContain(userDir)

      // Cache dir should be under app dir
      expect(cacheDir).toContain(appDir)

      // TTL dir should be under cache dir
      expect(ttlDir).toContain(cacheDir)
    })

    it('should have consistent path structure', () => {
      const paths = [
        getPulkUserDir(),
        getPulkAppDir('test'),
        getPulkCacacheDir(),
        getPulkDlxDir(),
        getPulkStateDir(),
        getPulkAppStateDir('test'),
        getPulkAppCacheDir('test'),
        getPulkAppCacheTtlDir('test'),
        getPulkAppRuntimeDir('test'),
      ]

      // All paths should be non-empty strings
      for (let i = 0, { length } = paths; i < length; i += 1) {
        const path = paths[i]!
        expect(typeof path).toBe('string')
        expect(path.length).toBeGreaterThan(0)
      }

      // All paths should use forward slashes (normalized)
      for (let i = 0, { length } = paths; i < length; i += 1) {
        const path = paths[i]!
        expect(path).not.toContain('\\')
      }

      // All paths should contain .pulk
      for (let i = 0, { length } = paths; i < length; i += 1) {
        const path = paths[i]!
        expect(path).toContain('.pulk')
      }
    })

    it('should generate unique paths for different apps', () => {
      const app1Dir = getPulkAppDir('app1')
      const app2Dir = getPulkAppDir('app2')
      const app1Cache = getPulkAppCacheDir('app1')
      const app2Cache = getPulkAppCacheDir('app2')

      expect(app1Dir).not.toBe(app2Dir)
      expect(app1Cache).not.toBe(app2Cache)
    })
  })

  describe('cross-platform compatibility', () => {
    it('should handle home directory correctly on different platforms', () => {
      const userDir = getPulkUserDir()

      if (process.platform === 'win32') {
        // Windows paths should have drive letter and forward slashes after normalization
        expect(normalizePath(userDir)).toMatch(/^[A-Za-z]:\//)
        expect(userDir).not.toContain('\\')
      } else {
        // Unix-like paths should start with /
        expect(normalizePath(userDir)).toMatch(/^\//)
      }
    })

    it('should return absolute paths on all platforms', () => {
      const paths = [
        getPulkUserDir(),
        getPulkAppDir('test'),
        getPulkCacacheDir(),
        getPulkDlxDir(),
      ]

      for (let i = 0, { length } = paths; i < length; i += 1) {
        const path = paths[i]!
        if (process.platform === 'win32') {
          expect(normalizePath(path)).toMatch(/^[A-Za-z]:\//)
        } else {
          expect(normalizePath(path)).toMatch(/^\//)
        }
      }
    })

    it('should not contain backslashes in normalized paths', () => {
      const paths = [
        getPulkUserDir(),
        getPulkAppDir('test'),
        getPulkCacacheDir(),
        getPulkDlxDir(),
        getPulkAppCacheDir('test'),
        getPulkAppCacheTtlDir('test'),
      ]

      for (let i = 0, { length } = paths; i < length; i += 1) {
        const path = paths[i]!
        expect(path).not.toContain('\\')
      }
    })
  })

  describe('edge cases', () => {
    it('should handle app names with various characters', () => {
      const testCases = [
        'simple',
        'with-dash',
        'with.dot',
        'with_underscore',
        'MixedCase',
        '123numeric',
      ]

      for (let i = 0, { length } = testCases; i < length; i += 1) {
        const appName = testCases[i]!
        const result = getPulkAppDir(appName)
        expect(result).toContain(`_${appName}`)
        expect(result).toContain('.pulk')
      }
    })

    it('should handle empty string app name gracefully', () => {
      const result = getPulkAppDir('')
      expect(result).toContain('.pulk/_')
      expect(typeof result).toBe('string')
    })

    it('should return consistent results on multiple calls', () => {
      const call1 = getPulkUserDir()
      const call2 = getPulkUserDir()
      const call3 = getPulkUserDir()

      expect(call1).toBe(call2)
      expect(call2).toBe(call3)
    })

    it('should return consistent results for same app name', () => {
      const call1 = getPulkAppDir('test')
      const call2 = getPulkAppDir('test')
      const call3 = getPulkAppDir('test')

      expect(call1).toBe(call2)
      expect(call2).toBe(call3)
    })
  })

  describe('specific app directories', () => {
    it('should generate correct app directory from a bare name', () => {
      const cliDir = getPulkAppDir('pulk')
      expect(cliDir).toContain('_pulk')
      expect(normalizePath(cliDir)).toMatch(/\/_pulk$/)
    })

    it('should generate correct state directory', () => {
      const stateDir = getPulkStateDir()
      expect(stateDir).toContain('_state')
      expect(normalizePath(stateDir)).toMatch(/\/_state$/)
    })

    it('should generate correct DLX directory', () => {
      const dlxDir = getPulkDlxDir()
      expect(dlxDir).toContain('_dlx')
      expect(normalizePath(dlxDir)).toMatch(/\/_dlx$/)
    })

    it('should generate correct cacache directory', () => {
      const cacacheDir = getPulkCacacheDir()
      expect(cacacheDir).toContain('_cacache')
      expect(normalizePath(cacacheDir)).toMatch(/\/_cacache$/)
    })
  })
})

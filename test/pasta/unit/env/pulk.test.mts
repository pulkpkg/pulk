import { describe, expect, it } from 'vitest'

import {
  getPulkApiToken,
  getPulkCacacheDirEnv,
  getPulkDebug,
  getPulkDlxDirEnv,
  getPulkHome,
  getPulkStateDirEnv,
} from '../../../../packages/pasta/src/env/pulk.mts'
import { withEnv } from '../../../../packages/pasta/src/env/rewire.mts'

describe('env/pulk', () => {
  it('getPulkApiToken reads SOCKET_API_TOKEN or SOCKET_API_KEY', async () => {
    await withEnv({ SOCKET_API_TOKEN: 'tok-1', SOCKET_API_KEY: undefined }, () => {
      expect(getPulkApiToken()).toBe('tok-1')
    })
    await withEnv({ SOCKET_API_TOKEN: undefined, SOCKET_API_KEY: 'key-2' }, () => {
      expect(getPulkApiToken()).toBe('key-2')
    })
  })

  it('getPulkHome reads PULK_HOME', async () => {
    await withEnv({ PULK_HOME: '/tmp/pulk-home' }, () => {
      expect(getPulkHome()).toBe('/tmp/pulk-home')
    })
  })

  it('getPulkCacacheDirEnv reads PULK_CACACHE_DIR', async () => {
    await withEnv({ PULK_CACACHE_DIR: '/tmp/pulk-cacache' }, () => {
      expect(getPulkCacacheDirEnv()).toBe('/tmp/pulk-cacache')
    })
  })

  it('getPulkDlxDirEnv reads PULK_DLX_DIR', async () => {
    await withEnv({ PULK_DLX_DIR: '/tmp/pulk-dlx' }, () => {
      expect(getPulkDlxDirEnv()).toBe('/tmp/pulk-dlx')
    })
  })

  it('getPulkStateDirEnv reads PULK_STATE_DIR', async () => {
    await withEnv({ PULK_STATE_DIR: '/tmp/pulk-state' }, () => {
      expect(getPulkStateDirEnv()).toBe('/tmp/pulk-state')
    })
  })

  it('getPulkDebug reads PULK_DEBUG', async () => {
    await withEnv({ PULK_DEBUG: '1' }, () => {
      expect(getPulkDebug()).toBe(true)
    })
    await withEnv({ PULK_DEBUG: undefined }, () => {
      expect(getPulkDebug()).toBe(false)
    })
  })
})

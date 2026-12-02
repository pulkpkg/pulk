import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'

const caller = vi.hoisted(() => ({
  windows: false,
  home: undefined as string | undefined,
  profile: undefined as string | undefined,
  pulkHome: undefined as string | undefined,
  cache: undefined as string | undefined,
  dlx: undefined as string | undefined,
  state: undefined as string | undefined,
  runtime: undefined as string | undefined,
  osHome: vi.fn(() => '/caller/os-home'),
  tmp: vi.fn(() => '/caller/tmp'),
}))
vi.mock(import('../../../packages/pasta/src/constants/platform.mts'), () => ({
  isWin32: () => caller.windows,
}))
vi.mock(import('../../../packages/pasta/src/env/home.mts'), () => ({
  getHome: () => caller.home,
}))
vi.mock(import('../../../packages/pasta/src/env/windows.mts'), () => ({
  getUserprofile: () => caller.profile,
}))
vi.mock(import('../../../packages/pasta/src/env/xdg.mts'), () => ({
  getXdgRuntimeDir: () => caller.runtime,
}))
vi.mock(import('../../../packages/pasta/src/env/pulk.mts'), () => ({
  getPulkHome: () => caller.pulkHome,
  getPulkCacacheDirEnv: () => caller.cache,
  getPulkDlxDirEnv: () => caller.dlx,
  getPulkStateDirEnv: () => caller.state,
}))
vi.mock(import('../../../packages/pasta/src/node/os.mts'), () => ({
  getNodeOs: () => ({
    homedir: caller.osHome,
    tmpdir: caller.tmp,
    userInfo: () => ({ uid: 1234 }),
  }),
}))
import * as subject from '../../../packages/pasta/src/paths/pulk.mts'
import * as dlx from '../../../packages/pasta/src/dlx/paths.mts'
import {
  resetPaths,
  setPath,
} from '../../../packages/pasta/src/paths/rewire.mts'

afterEach(() => {
  caller.windows = false
  caller.home =
    caller.profile =
    caller.pulkHome =
    caller.cache =
    caller.dlx =
    caller.state =
    caller.runtime =
      undefined
  caller.osHome.mockReset().mockReturnValue('/caller/os-home')
  caller.tmp.mockReset().mockReturnValue('/caller/tmp')
  resetPaths()
})

it('selects home providers in precedence order and recovers from a restricted OS provider', () => {
  caller.home = '/caller/home'
  caller.profile = '/caller/profile'
  expect(subject.getUserHomeDir()).toBe('/caller/home')
  caller.home = undefined
  expect(subject.getUserHomeDir()).toBe('/caller/profile')
  caller.profile = undefined
  expect(subject.getUserHomeDir()).toBe('/caller/os-home')
  caller.osHome.mockReturnValue('')
  expect(subject.getUserHomeDir()).toBe('/caller/tmp')
  caller.osHome.mockImplementation(() => {
    throw new Error('restricted capability')
  })
  expect(subject.getUserHomeDir()).toBe('/caller/tmp')
})

it('chooses runtime endpoints using supplied Windows, XDG and uid capabilities', () => {
  expect(subject.getRuntimeSocketPath('pulk')).toBe(
    '/caller/tmp/pulk-1234.sock',
  )
  caller.runtime = '/caller/run'
  expect(subject.getRuntimeSocketPath('pulk')).toBe('/caller/run/pulk.sock')
  caller.windows = true
  expect(subject.getRuntimeSocketPath('pulk')).toBe('\\\\.\\pipe\\pulk-sock')
})

it('honors caller directory overrides and constructs package paths without creating directories', () => {
  setPath('pulk-user-dir', '/caller/data')
  expect(subject.getPulkHomePath()).toBe('/caller/data')
  expect(subject.getPulkAppDir('pulk')).toBe('/caller/data/_pulk')
  expect(subject.getPulkAppCacheDir('pulk')).toBe(
    '/caller/data/_pulk/cache',
  )
  expect(subject.getPulkAppCacheTtlDir('pulk')).toBe(
    '/caller/data/_pulk/cache/ttl',
  )
  caller.cache = '/caller/content-cache'
  caller.dlx = '/caller/installations'
  caller.state = '/caller/state'
  expect(subject.getPulkCacacheDir()).toBe('/caller/content-cache')
  expect(subject.getPulkDlxDir()).toBe('/caller/installations')
  expect(subject.getPulkStateDir()).toBe('/caller/state')
  expect(subject.getPulkAppStateDir('pulk')).toBe('/caller/state/pulk')
  expect(subject.getPulkAppRuntimeDir('pulk')).toBe(
    '/caller/state/pulk/run',
  )
  expect(subject.getPulkStateDbPath('pulk')).toBe(
    '/caller/state/pulk.sqlite',
  )
  setPath('pulk-dlx-dir', '/caller/packages')
  expect(dlx.getDlxPackageDir('@scope/tool')).toBe(
    '/caller/packages/@scope/tool',
  )
  expect(dlx.getDlxPackageNodeModulesDir('@scope/tool')).toBe(
    '/caller/packages/@scope/tool/node_modules',
  )
  expect(dlx.getDlxInstalledPackageDir('@scope/tool')).toBe(
    '/caller/packages/@scope/tool/node_modules/@scope/tool',
  )
  expect(dlx.getDlxPackageJsonPath('tool')).toBe(
    '/caller/packages/tool/node_modules/tool/package.json',
  )
  expect(dlx.isInPulkDlx('/caller/packages/tool')).toBe(true)
  expect(dlx.isInPulkDlx('/caller/packages')).toBe(false)
  expect(dlx.isInPulkDlx('/caller/packages-other/tool')).toBe(false)
  expect(dlx.isInPulkDlx('')).toBe(false)
  expect(
    dlx.isInPulkDlx(path.relative(process.cwd(), '/caller/packages/tool')),
  ).toBe(true)
})

it('resolves explicitly supplied infrastructure roots without reading the real home', () => {
  caller.pulkHome = '/caller/root'
  expect(subject.getPulkUserDir()).toBe('/caller/root')
  caller.pulkHome = undefined
  caller.home = '/caller/home'
  expect(subject.getPulkUserDir()).toBe('/caller/home/.pulk')
  setPath('pulk-tool-cache-dir', '/caller/tools')
  expect(subject.getPulkRackDir()).toBe('/caller/tools/rack')
  expect(
    subject.getPulkRackToolDir({ tool: 'pulk', version: '1.0.0' }),
  ).toBe('/caller/tools/rack/pulk/1.0.0')
  expect(subject.getPulkRepoClonesDir()).toBe('/caller/tools/repo-clones')
  expect(subject.getPulkToolCacheBinDir()).toBe('/caller/tools/bin')
  expect(caller.osHome).not.toHaveBeenCalled()
})

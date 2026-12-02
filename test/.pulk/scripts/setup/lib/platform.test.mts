import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import {
  detectPlatform,
  runPlatformCli,
} from '../../../../../.pulk/scripts/setup/lib/platform.mts'

test('detectPlatform maps supported OS/arch and Linux libc variants', () => {
  assert.equal(
    detectPlatform({ platform: 'darwin', arch: 'arm64' }),
    'darwin-arm64',
  )
  assert.equal(detectPlatform({ platform: 'win32', arch: 'x64' }), 'win-x64')
  assert.equal(
    detectPlatform({
      platform: 'linux',
      arch: 'x64',
      glibcVersionRuntime: '2.39',
    }),
    'linux-x64',
  )
  assert.equal(
    detectPlatform({
      platform: 'linux',
      arch: 'arm64',
      glibcVersionRuntime: 'musl',
    }),
    'linux-arm64-musl',
  )
  assert.equal(
    detectPlatform({
      platform: 'linux',
      arch: 'x64',
      glibcVersionRuntime: undefined,
      existsSync: dir => dir === '/lib64',
      readdirSync: dir =>
        dir === '/lib64' ? ['ld-musl-x86_64.so.1'] : [],
    }),
    'linux-x64-musl',
  )
  assert.equal(
    detectPlatform({
      platform: 'linux',
      arch: 'x64',
      glibcVersionRuntime: undefined,
      existsSync: () => true,
      readdirSync: () => {
        throw new Error('EACCES')
      },
    }),
    'linux-x64',
  )
  assert.throws(
    () => detectPlatform({ platform: 'freebsd', arch: 'x64' }),
    /unsupported runner: freebsd-x64/,
  )
})

test('runPlatformCli returns exit codes and direct CLI prints current platform', () => {
  assert.equal(runPlatformCli({ platform: 'darwin', arch: 'x64' }), 0)
  assert.equal(runPlatformCli({ platform: 'aix', arch: 'ppc64' }), 1)

  const res = spawnSync(
    process.execPath,
    ['.pulk/scripts/setup/lib/platform.mts'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr)
  assert.equal(res.stdout.trim(), detectPlatform())
})

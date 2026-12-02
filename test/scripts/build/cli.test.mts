import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CLI_COMPILER_BY_PLATFORM,
  selectCliCompiler,
} from '../../../scripts/build/cli.mts'

test('CLI_COMPILER_BY_PLATFORM favors tsn on 3 platforms and perry on 5', () => {
  assert.deepEqual(CLI_COMPILER_BY_PLATFORM, {
    'darwin-arm64': 'tsn',
    'darwin-x64': 'perry',
    'linux-arm64': 'tsn',
    'linux-arm64-musl': 'perry',
    'linux-x64': 'tsn',
    'linux-x64-musl': 'perry',
    'win32-arm64': 'perry',
    'win32-x64': 'perry',
  })
  assert.equal(selectCliCompiler('darwin-arm64'), 'tsn')
  assert.equal(selectCliCompiler('win32-x64'), 'perry')
  assert.throws(() => selectCliCompiler('freebsd-x64'), /Unsupported/)
})

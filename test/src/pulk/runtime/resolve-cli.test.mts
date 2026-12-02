import assert from 'node:assert/strict'
import test from 'node:test'
import {
  cliPlatformPackageName,
  resolveCliNativeBinary,
} from '../../../../src/pulk/runtime/resolve-cli.mts'

test('cliPlatformPackageName formats @pulk/cli-exe-<tail>', () => {
  assert.equal(
    cliPlatformPackageName('darwin-arm64'),
    '@pulk/cli-exe-darwin-arm64',
  )
})

test('resolveCliNativeBinary respects PULK_CLI_USE_JS and PULK_CLI_BIN', () => {
  assert.equal(resolveCliNativeBinary({ PULK_CLI_USE_JS: '1' }), undefined)
  assert.equal(
    resolveCliNativeBinary({ PULK_CLI_BIN: process.execPath }),
    process.execPath,
  )
})

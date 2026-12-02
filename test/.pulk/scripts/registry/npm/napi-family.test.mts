import assert from 'node:assert/strict'
import test from 'node:test'

import { expandNapiFamilyForTargets } from '../../../../../.pulk/scripts/registry/npm/napi-family.mts'

test('expandNapiFamilyForTargets returns undefined when meta already has a dotted target token', () => {
  assert.equal(
    expandNapiFamilyForTargets('native/binding.node', ['darwin-arm64']),
    undefined,
  )
  assert.equal(
    expandNapiFamilyForTargets('native/binding-napi-linux-x64', [
      'darwin-arm64',
    ]),
    undefined,
  )
  assert.equal(
    expandNapiFamilyForTargets('bin/tool.exe', ['win32-x64']),
    undefined,
  )
  assert.equal(
    expandNapiFamilyForTargets('pkg/module.wasm.map', ['wasm32-wasi']),
    undefined,
  )
})

test('expandNapiFamilyForTargets expands base meta and target variants', () => {
  assert.deepEqual(
    expandNapiFamilyForTargets('native/binding', [
      'darwin-arm64',
      'linux-x64',
    ]),
    [
      'native/binding',
      'native/binding-napi-darwin-arm64',
      'native/binding-napi-linux-x64',
    ],
  )
  assert.deepEqual(expandNapiFamilyForTargets('native/binding', []), [
    'native/binding',
  ])
})

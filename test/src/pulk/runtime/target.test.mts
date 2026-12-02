import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getRuntimeTarget,
  isNativeRuntime,
  resolveRuntimeSetupExecutable,
  shouldSkipRuntimeNodeVersionCheck,
} from '../../../../src/pulk/runtime/target.mts'

test('runtime target helpers dispatch across tsn, perry, and node', () => {
  const prev = process.env['PULK_RUNTIME_TARGET']
  try {
    for (const target of ['tsn', 'perry'] as const) {
      process.env['PULK_RUNTIME_TARGET'] = target
      assert.equal(getRuntimeTarget(), target)
      assert.equal(isNativeRuntime(), true)
      assert.equal(shouldSkipRuntimeNodeVersionCheck(undefined), true)
      assert.equal(shouldSkipRuntimeNodeVersionCheck('24.0.0'), false)
      assert.equal(resolveRuntimeSetupExecutable(), 'node')
    }

    delete process.env['PULK_RUNTIME_TARGET']
    assert.equal(getRuntimeTarget(), 'node')
    assert.equal(isNativeRuntime(), false)
    assert.equal(shouldSkipRuntimeNodeVersionCheck(undefined), false)
    assert.equal(resolveRuntimeSetupExecutable(), process.execPath)
  } finally {
    if (prev === undefined) {
      delete process.env['PULK_RUNTIME_TARGET']
    } else {
      process.env['PULK_RUNTIME_TARGET'] = prev
    }
  }
})

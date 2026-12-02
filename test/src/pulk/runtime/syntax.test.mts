import assert from 'node:assert/strict'
import test from 'node:test'
import { registerPerryRuntime } from '../../../../src/pulk/runtime/perry.mts'
import {
  registerRuntimeTypeScriptValidator,
  validateRuntimeTypeScriptSyntax,
} from '../../../../src/pulk/runtime/syntax.mts'
import {
  getRuntimeTarget,
  registerRuntimeTarget,
} from '../../../../src/pulk/runtime/target.mts'
import { registerTsnRuntime } from '../../../../src/pulk/runtime/tsn.mts'

test('validateRuntimeTypeScriptSyntax works for node, tsn, and perry', () => {
  const prev = process.env['PULK_RUNTIME_TARGET']
  try {
    registerRuntimeTypeScriptValidator(undefined)
    assert.doesNotThrow(() =>
      validateRuntimeTypeScriptSyntax('export const x: number = 1'),
    )
    assert.throws(() => validateRuntimeTypeScriptSyntax('export const x: = 1'))

    registerTsnRuntime()
    assert.equal(getRuntimeTarget(), 'tsn')
    assert.doesNotThrow(() =>
      validateRuntimeTypeScriptSyntax('export const x: number = 1'),
    )
    assert.throws(() => validateRuntimeTypeScriptSyntax('export const x: = 1'))

    registerPerryRuntime()
    assert.equal(getRuntimeTarget(), 'perry')
    assert.doesNotThrow(() =>
      validateRuntimeTypeScriptSyntax('export const x: number = 1'),
    )
    assert.throws(() => validateRuntimeTypeScriptSyntax('export const x: = 1'))
  } finally {
    registerRuntimeTarget(undefined)
    registerRuntimeTypeScriptValidator(undefined)
    if (prev === undefined) {
      delete process.env['PULK_RUNTIME_TARGET']
    } else {
      process.env['PULK_RUNTIME_TARGET'] = prev
    }
  }
})

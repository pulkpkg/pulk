import test from 'node:test'
import assert from 'node:assert/strict'
import { arrayChunk } from '../../packages/pasta/src/arrays/chunk.mts'
import { splitLines } from '../../packages/pasta/src/strings/lines.mts'
import { envAsBoolean } from '../../packages/pasta/src/env/boolean.mts'
import { createDebouncer } from '../../packages/pasta/src/promises/debounce.mts'
test('line splitting handles platform line endings and trim/empty combinations', () => {
  assert.deepEqual(splitLines('a\r\nb\rc\nd'), ['a', 'b', 'c', 'd'])
  assert.deepEqual(splitLines(' a \r\n \nb', { trim: true, skipEmpty: true }), [
    'a',
    'b',
  ])
})
test('boolean environment parsing keeps false and whitespace behavior explicit', () => {
  for (const s of ['true', 'TRUE', '1', 'yes', ' yes ']) {
    assert.equal(envAsBoolean(s), true)
  }
  for (const s of ['false', '0', 'no', 'nope']) {
    assert.equal(envAsBoolean(s), false)
  }
  assert.equal(envAsBoolean(undefined, { defaultValue: true }), true)
  assert.equal(envAsBoolean(' true ', { trim: false }), false)
})
test('audit finding: imported arrayChunk accepts invalid NaN size', () => {
  assert.deepEqual(arrayChunk([1, 2, 3], 2), [[1, 2], [3]])
  assert.throws(() => arrayChunk([1], 0))
  // Characterization of a defect, NOT approval of this contract.
  assert.deepEqual(arrayChunk([1, 2, 3], NaN), [[]])
})
test('audit finding: replacing a debounced request leaves its promise pending', async () => {
  const schedule = createDebouncer(async () => 42, { delayMs: 5 })
  const first = schedule('first'),
    second = schedule('second')
  assert.equal(await second.promise, 42)
  const state = await Promise.race([
    first.promise.then(
      () => 'resolved',
      () => 'rejected',
    ),
    new Promise(resolve => setTimeout(() => resolve('pending'), 25)),
  ])
  assert.equal(state, 'pending')
})

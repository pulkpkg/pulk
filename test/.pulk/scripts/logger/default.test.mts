import assert from 'node:assert/strict'
import test from 'node:test'

import { getDefaultLogger } from '../../../../.pulk/scripts/logger/default.mts'
import { Logger } from '../../../../.pulk/scripts/logger/logger.mts'

test('getDefaultLogger returns a memoized Logger instance', () => {
  const first = getDefaultLogger()
  const second = getDefaultLogger()

  assert.ok(first instanceof Logger)
  assert.equal(second, first)
})

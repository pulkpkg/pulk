import assert from 'node:assert/strict'
import test from 'node:test'
import { basePulkAggregateThresholds } from '../../.config/vitest.coverage.pulk.config.mts'

test('Pulk enforces at least 99% across every coverage metric', () => {
  assert.deepEqual(basePulkAggregateThresholds, {
    branches: 99,
    functions: 99,
    lines: 99,
    statements: 99,
  })
})

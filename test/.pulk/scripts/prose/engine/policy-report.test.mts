import assert from 'node:assert/strict'
import test from 'node:test'

import {
  createProsePolicyReport,
  serializeProsePolicyReport,
} from '../../../../../.pulk/scripts/prose/engine/policy-report.mts'

test('createProsePolicyReport returns frozen policy and validation findings', () => {
  const report = createProsePolicyReport()
  assert.equal(Object.isFrozen(report), true)
  assert.equal(report.policy.id, 'pulk-writing-policy')
  assert.deepEqual(report.findings, [])
})

test('serializeProsePolicyReport returns canonical newline-terminated JSON', () => {
  const report = createProsePolicyReport()
  const serialized = serializeProsePolicyReport(report)
  assert.equal(serialized.endsWith('\n'), true)
  const parsed = JSON.parse(serialized) as {
    findings: unknown[]
    policy: { id: string }
  }
  assert.deepEqual(parsed.findings, [])
  assert.equal(parsed.policy.id, 'pulk-writing-policy')
})

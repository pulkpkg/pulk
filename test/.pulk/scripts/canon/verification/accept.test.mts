import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  canonVerificationContext,
  canonVerificationReportPath,
} from '../../../../../.pulk/scripts/canon/candidate/verify.mts'
import type { CanonCandidatePlan } from '../../../../../.pulk/scripts/canon/candidate/plan.mts'
import type { VersionPinRow } from '../../../../../.pulk/scripts/canon/schema.mts'
import { assertCanonVerification } from '../../../../../.pulk/scripts/canon/verification/accept.mts'
import { hashCanonInputs } from '../../../../../.pulk/scripts/canon/verification/inputs.mts'
import type { CanonVerification } from '../../../../../.pulk/scripts/canon/verification/schema.mts'

const BASELINE_SHA = '1111111111111111111111111111111111111111'
const CANDIDATE_SHA = '2222222222222222222222222222222222222222'

function createTempDir(t: test.TestContext): string {
  const dir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'canon-accept-')),
  )
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

function createFixture(t: test.TestContext) {
  const root = createTempDir(t)
  mkdirSync(path.join(root, 'scripts'), { recursive: true })
  mkdirSync(path.join(root, 'inputs'), { recursive: true })
  writeFileSync(path.join(root, 'scripts', 'adapter.mjs'), 'export {}\n')
  writeFileSync(path.join(root, 'inputs', 'spec.txt'), 'spec v1\n')

  const verification: CanonVerification = {
    inputs: ['inputs/spec.txt'],
    script: 'scripts/adapter.mjs',
  }

  const row: VersionPinRow = {
    id: 'pin-demo',
    kind: 'version-pin',
    upgrade_policy: 'track-latest',
    upstream: 'demo',
    verification,
  }

  const plan: CanonCandidatePlan = {
    baselineSha: BASELINE_SHA,
    candidateSha: CANDIDATE_SHA,
    candidateTag: 'v1.2.3',
    changedFiles: ['index.ts'],
    checkout: path.join(root, 'vendor', 'demo'),
    eligible: true,
    id: row.id,
    messages: [],
    policy: row.upgrade_policy,
    publishedAt: '2026-01-01T00:00:00Z',
    upstream: row.upstream,
  }

  const inputHash = hashCanonInputs(
    root,
    verification,
    canonVerificationContext(plan, verification),
  )

  const report = {
    inputHash,
    plan,
    result: {
      features: [
        { evidence: ['test/demo.test.mts'], id: 'f1', status: 'passed' },
      ],
      status: 'passed',
      unmappedChanges: [],
    },
    status: 'passed',
    version: 1,
  }

  const reportPath = canonVerificationReportPath(root, row.id)
  mkdirSync(path.dirname(reportPath), { recursive: true })
  writeFileSync(reportPath, JSON.stringify(report))

  return { plan, report, reportPath, root, row, verification }
}

test('assertCanonVerification is a no-op when row has no verification', t => {
  const root = createTempDir(t)
  const row: VersionPinRow = {
    id: 'pin-unverified',
    kind: 'version-pin',
    upgrade_policy: 'track-latest',
    upstream: 'demo',
  }
  assert.doesNotThrow(() =>
    assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
  )
})

test('assertCanonVerification accepts a current, passing verification report', t => {
  const { root, row } = createFixture(t)
  assert.doesNotThrow(() =>
    assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
  )
})

test('assertCanonVerification rejects missing, locked, oversized, invalid, or stale reports', t => {
  const { plan, report, reportPath, root, row, verification } = createFixture(t)

  const expectedPrefix = /Cannot accept canon candidate\. Where: pin-demo\./

  const lockPath = `${reportPath}.lock`
  writeFileSync(lockPath, '')
  assert.throws(
    () => assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
    error => {
      assert.match((error as Error).message, expectedPrefix)
      assert.match(
        ((error as Error).cause as Error).message,
        /Verification is still running/,
      )
      return true
    },
  )
  rmSync(lockPath)

  truncateSync(reportPath, 8 * 1024 * 1024 + 1)
  assert.throws(
    () => assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
    error => {
      assert.match((error as Error).message, expectedPrefix)
      assert.match(
        ((error as Error).cause as Error).message,
        /Oversized verification report/,
      )
      return true
    },
  )

  rmSync(reportPath)
  assert.throws(
    () => assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
    expectedPrefix,
  )

  writeFileSync(reportPath, '{invalid-json')
  assert.throws(
    () => assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
    expectedPrefix,
  )

  const stalePayloads: unknown[] = [
    null,
    { ...report, plan: undefined },
    { ...report, plan: { ...plan, id: 'other-pin' } },
    { ...report, plan: { ...plan, baselineSha: '0'.repeat(40) } },
    { ...report, plan: { ...plan, policy: 'major-gate' } },
    { ...report, result: { invalid: true } },
    { ...report, status: 'failed' },
  ]

  for (const payload of stalePayloads) {
    writeFileSync(reportPath, JSON.stringify(payload))
    assert.throws(
      () => assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
      error => {
        assert.match((error as Error).message, expectedPrefix)
        assert.match(
          ((error as Error).cause as Error).message,
          /Stale or unsuccessful verification report/,
        )
        return true
      },
    )
  }

  writeFileSync(reportPath, JSON.stringify(report))
  assert.throws(
    () => assertCanonVerification(root, row, undefined, CANDIDATE_SHA),
    expectedPrefix,
  )

  writeFileSync(path.join(root, 'inputs', 'spec.txt'), 'spec v2\n')
  assert.throws(
    () => assertCanonVerification(root, row, BASELINE_SHA, CANDIDATE_SHA),
    expectedPrefix,
  )

  // Verify with undefined baselineSha when plan matches
  const planWithoutBaseline: CanonCandidatePlan = {
    ...plan,
    baselineSha: undefined,
  }
  const hashWithoutBaseline = hashCanonInputs(
    root,
    verification,
    canonVerificationContext(planWithoutBaseline, verification),
  )
  writeFileSync(
    reportPath,
    JSON.stringify({
      ...report,
      inputHash: hashWithoutBaseline,
      plan: planWithoutBaseline,
    }),
  )
  assert.doesNotThrow(() =>
    assertCanonVerification(root, row, undefined, CANDIDATE_SHA),
  )
})

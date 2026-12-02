import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SCRIPT_META,
  compareSemverTuple,
  resolveSoakedPatchFromTimes,
  runNpmSoakTargetCli,
} from '../../../scripts/sec/npm-soak-target.mts'

test('resolveSoakedPatchFromTimes picks highest soaked in-major version and flags awaiting-soak', () => {
  assert.equal(SCRIPT_META.json, 'native')
  assert.ok(compareSemverTuple('11.1.2', '11.1.1') > 0)

  const nowMs = Date.parse('2026-06-15T00:00:00Z')
  const times = {
    '10.0.0': '2025-01-01T00:00:00Z',
    '11.1.0': '2026-05-01T00:00:00Z',
    '11.1.1': '2026-06-01T00:00:00Z',
    '11.2.0': '2026-06-05T00:00:00Z',
    '11.2.1': '2026-06-14T00:00:00Z',
    '11.3.0-rc.1': '2026-06-01T00:00:00Z',
    '12.0.0': '2026-06-01T00:00:00Z',
  }

  const best = resolveSoakedPatchFromTimes('uuid', '11.1.1', times, {
    soakDays: 7,
    nowMs,
  })
  assert.equal(best.ok, true)
  assert.equal(best.target, '11.2.0')
  assert.equal(best.status, 'soaked')

  const waiting = resolveSoakedPatchFromTimes('uuid', '11.2.1', times, {
    soakDays: 7,
    nowMs,
  })
  assert.equal(waiting.ok, false)
  assert.equal(waiting.status, 'awaiting-soak')

  const none = resolveSoakedPatchFromTimes('uuid', '11.9.0', times, {
    soakDays: 7,
    nowMs,
  })
  assert.equal(none.ok, false)
  assert.equal(none.status, 'none-in-major-soaked')

  assert.equal(
    runNpmSoakTargetCli(
      ['--pkg', 'uuid', '--min', '11.1.1', '--json'],
      () => times,
    ),
    0,
  )
  assert.equal(
    runNpmSoakTargetCli(
      ['--pkg', 'uuid', '--min', '11.1.1', '--soak-days', 'abc', '--json'],
      () => times,
    ),
    1,
  )
  assert.equal(
    runNpmSoakTargetCli(['--pkg', 'uuid', '--min', 'not-semver'], () => times),
    1,
  )
  assert.equal(runNpmSoakTargetCli([]), 1)
})

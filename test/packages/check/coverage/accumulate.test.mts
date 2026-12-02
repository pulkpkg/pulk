import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  coverageBadge,
  coverageFailures,
  evaluateCoverageRatchet,
  floorCoverageRatio,
  hash,
  mergeReceipts,
  relativeSource,
  resolveCoverageThresholds,
  sourceSnapshot,
  validateReceipt,
} from '../../../../packages/check/coverage/accumulate.mts'

import { fixture } from './fixture.mts'

test('unions hits from suites, shards and repeated runs without averaging percentages', () => {
  const first = fixture()
  const second = fixture('second', [0, 1], '/another-checkout')
  second.suite = 'e2e'
  second.shard = '2'
  const result = mergeReceipts(
    [first, second],
    ['first/unit/1', 'second/e2e/2'],
  )
  assert.equal(result.total.lines.pct, 100)
  assert.equal(result.total.lines.total, 2)
  assert.equal(result.total.branches.pct, 100)
  assert.equal(mergeReceipts([first, fixture('second')]).total.lines.pct, 50)
})

test('refuses stale sources, mixed platforms, runtimes, failed runs and duplicate receipts', () => {
  for (const changes of [
    { platform: 'linux' },
    { arch: 'x64' },
    { node: 'v27.0.0' },
    { sources: { 'a.mts': hash('changed') } },
    { passed: false },
  ]) {
    assert.throws(() =>
      mergeReceipts([fixture(), { ...fixture('second'), ...changes }]),
    )
  }
  assert.throws(() => mergeReceipts([fixture(), fixture()]), /Duplicate/)
  assert.throws(() => mergeReceipts([]), /No coverage/)
  assert.throws(
    () => mergeReceipts([fixture()], ['missing/unit/2']),
    /Missing coverage receipt/,
  )
})

test('rejects missing files and corrupt or negative coverage counters', () => {
  const missing = fixture()
  missing.sources['b.mts'] = hash('missing')
  assert.throws(() => mergeReceipts([missing]), /Missing coverage source/)
  const corrupt = fixture()
  corrupt.reportHash = 'wrong'
  assert.throws(() => validateReceipt(corrupt), /corrupt/)
  for (const hit of [
    [-1, 0],
    [Infinity, 1],
    [0.5, 1],
  ]) {
    assert.throws(() => mergeReceipts([fixture('bad', hit)]), /hit count/)
  }
  const outside = fixture()
  const entry = Object.values(outside.report)[0]
  entry.path = '/outside/a.mts'
  outside.reportHash = hash(JSON.stringify(outside.report))
  assert.throws(() => mergeReceipts([outside]), /outside/)
})

test('checks unrounded line and branch ratios at the same threshold', () => {
  assert.deepEqual(
    coverageFailures({
      lines: { covered: 99, total: 100 },
      branches: { covered: 0, total: 0 },
    }),
    [],
  )
  assert.equal(
    coverageFailures({
      lines: { covered: 98_999, total: 100_000 },
      branches: { covered: 98, total: 100 },
    }).length,
    2,
  )
  assert.throws(() => coverageFailures({}, 101), /threshold/)
  assert.throws(
    () => coverageFailures({ lines: { covered: 2, total: 1 } }),
    /totals/,
  )
  assert.ok(
    coverageFailures({
      lines: { covered: 0, total: 0 },
      branches: { covered: 0, total: 0 },
    }).length,
  )
})

test('source fingerprints are stable, detect edits and reject paths outside the root', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-coverage-'))
  try {
    writeFileSync(join(root, 'a.mts'), 'first')
    const first = sourceSnapshot(root, ['a.mts'])
    assert.deepEqual(first, sourceSnapshot(root, [join(root, 'a.mts')]))
    writeFileSync(join(root, 'a.mts'), 'second')
    assert.notDeepEqual(first, sourceSnapshot(root, ['a.mts']))
    assert.throws(() => relativeSource(root, '../outside'), /outside/)
    if (process.platform !== 'win32') {
      symlinkSync('/etc/hosts', join(root, 'escape'))
      assert.throws(() => sourceSnapshot(root, ['escape']), /outside/)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('badges show measured values and reject markup injection or fabricated values', () => {
  assert.match(coverageBadge('macOS lines', 97.5), /97.50%/)
  assert.match(coverageBadge('macOS lines', 99), /238636/)
  assert.throws(() => coverageBadge('<script>', 100))
  assert.throws(() => coverageBadge('lines', NaN))
  assert.throws(() => coverageBadge('lines', 101))
})

test('supports independent minLinePct/minBranchPct thresholds, IEEE-754-safe basis-point flooring, and upward ratchet evaluation', () => {
  assert.deepEqual(resolveCoverageThresholds(), {
    minLinePct: 99,
    minBranchPct: 99,
  })
  assert.deepEqual(resolveCoverageThresholds(95), {
    minLinePct: 95,
    minBranchPct: 95,
  })
  assert.deepEqual(
    resolveCoverageThresholds({ threshold: 90, minLinePct: 94.5 }),
    {
      minLinePct: 94.5,
      minBranchPct: 90,
    },
  )
  assert.deepEqual(
    resolveCoverageThresholds({ minLinePct: 89, minBranchPct: 85 }),
    {
      minLinePct: 89,
      minBranchPct: 85,
    },
  )
  for (const invalid of [
    -1,
    101,
    NaN,
    null as never,
    { threshold: 105 },
    { minLinePct: -0.1 },
    { minBranchPct: 100.1 },
  ]) {
    assert.throws(() => resolveCoverageThresholds(invalid), /threshold/)
  }

  // Exact IEEE-754 cases such as 29/100 and 57/100 must not lose 1 ULP
  assert.deepEqual(floorCoverageRatio(29, 100), { pct: 29, flooredPct: 29 })
  assert.deepEqual(floorCoverageRatio(57, 100), { pct: 57, flooredPct: 57 })
  assert.deepEqual(floorCoverageRatio(0, 0), { pct: 100, flooredPct: 100 })
  const nonExact = floorCoverageRatio(13_242, 14_613)
  assert.equal(nonExact.flooredPct, 90.61)
  assert.ok(nonExact.pct >= nonExact.flooredPct)

  // Separate line/branch floors pass when each metric meets its own floor
  const totals = {
    lines: { covered: 13_242, total: 14_613 },
    branches: { covered: 8633, total: 10_024 },
  }
  assert.deepEqual(
    coverageFailures(totals, { minLinePct: 89, minBranchPct: 85 }),
    [],
  )
  assert.deepEqual(
    coverageFailures(totals, { minLinePct: 91, minBranchPct: 85 }),
    ['lines: 90.62% < 91%'],
  )
  assert.deepEqual(
    coverageFailures(totals, { minLinePct: 89, minBranchPct: 87 }),
    ['branches: 86.12% < 87%'],
  )

  const ratchet = evaluateCoverageRatchet(totals, {
    minLinePct: 89,
    minBranchPct: 85,
  })
  assert.equal(ratchet.canRatchet, true)
  assert.equal(ratchet.nextMinLinePct, 90.61)
  assert.equal(ratchet.nextMinBranchPct, 86.12)

  // Already at floor => canRatchet is false
  const atFloor = evaluateCoverageRatchet(totals, {
    minLinePct: 90.61,
    minBranchPct: 86.12,
  })
  assert.equal(atFloor.canRatchet, false)

  // Below floor on one metric => canRatchet is false even if the other exceeded
  const mixed = evaluateCoverageRatchet(totals, {
    minLinePct: 80,
    minBranchPct: 90,
  })
  assert.equal(mixed.canRatchet, false)

  // Branchless scope (branches.total === 0) passes gate without ratcheting minBranchPct to 100%
  const branchless = evaluateCoverageRatchet(
    {
      lines: { covered: 95, total: 100 },
      branches: { covered: 0, total: 0 },
    },
    { minLinePct: 90, minBranchPct: 85 },
  )
  assert.equal(branchless.canRatchet, true)
  assert.equal(branchless.nextMinLinePct, 95)
  assert.equal(branchless.nextMinBranchPct, 85)

  // Zero executable lines never ratchets upward
  const emptyLines = evaluateCoverageRatchet(
    {
      lines: { covered: 0, total: 0 },
      branches: { covered: 0, total: 0 },
    },
    { minLinePct: 90, minBranchPct: 85 },
  )
  assert.equal(emptyLines.canRatchet, false)
  assert.equal(emptyLines.nextMinLinePct, 90)
  assert.equal(emptyLines.nextMinBranchPct, 85)
})

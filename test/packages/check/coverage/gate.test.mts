import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  evaluateCoverageGate,
  gateCoverage,
  gateMain,
  parseGateArgs,
} from '../../../../packages/check/coverage/gate.mts'
import { fixture } from './fixture.mts'

test('gate merges complete evidence, writes measured badges, and rejects stale sources', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-gate-'))
  try {
    writeFileSync(join(root, 'a.mts'), 'same source')
    for (const [run, hit] of [
      ['first', [1, 0]],
      ['second', [0, 1]],
    ] as const) {
      writeFileSync(
        join(root, `${run}.json`),
        JSON.stringify(fixture(run, [...hit], root)),
      )
    }
    const plan = join(root, 'plan.json')
    writeFileSync(
      plan,
      JSON.stringify({
        receipts: ['first.json', 'second.json'],
        expected: ['first/unit/1', 'second/unit/1'],
      }),
    )
    assert.deepEqual(gateCoverage(root, plan), [])
    assert.match(
      readFileSync(
        join(root, '.cache/coverage/darwin-arm64/combined/lines.svg'),
        'utf8',
      ),
      /100.00%/,
    )
    writeFileSync(join(root, 'a.mts'), 'changed')
    assert.throws(() => gateCoverage(root, plan), /current sources/)
    writeFileSync(plan, '{}')
    assert.throws(() => gateCoverage(root, plan), /plan/)
    assert.throws(() => gateMain([]), /Usage/)
    assert.throws(() => parseGateArgs(['a.json', 'b.json']), /Usage/)
    assert.throws(() => parseGateArgs(['--unknown', 'a.json']), /Usage/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('gate detects upward Floor breaker! hints and ratchets .config/coverage.json minLinePct/minBranchPct upward', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-gate-ratchet-'))
  try {
    writeFileSync(join(root, 'a.mts'), 'same source')
    writeFileSync(
      join(root, 'first.json'),
      JSON.stringify(fixture('first', [1, 1], root)),
    )
    const plan = join(root, 'plan.json')
    writeFileSync(
      plan,
      JSON.stringify({
        receipts: ['first.json'],
        expected: ['first/unit/1'],
      }),
    )
    const cfgDir = join(root, '.config')
    mkdirSync(cfgDir, { recursive: true })
    const configPath = join(cfgDir, 'coverage.json')
    writeFileSync(
      configPath,
      JSON.stringify({ threshold: 90, minLinePct: 90, minBranchPct: 85 }),
    )
    const evaluated = evaluateCoverageGate(root, 'plan.json', {
      threshold: 90,
      minLinePct: 90,
      minBranchPct: 85,
    })
    assert.deepEqual(evaluated.failures, [])
    assert.equal(evaluated.ratchet.canRatchet, true)
    assert.match(evaluated.floorBreakerHint, /^Floor breaker!/)
    assert.match(evaluated.floorBreakerHint, /lines 90% -> 100%/)
    assert.match(evaluated.floorBreakerHint, /branches 85% -> 100%/)

    const logs: string[] = []
    const errors: string[] = []
    const origLog = console.log
    const origErr = console.error
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    }
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }
    try {
      // 1. Check without --ratchet prints Floor breaker! without mutating .config/coverage.json
      assert.equal(gateMain(['plan.json'], root), 0)
      assert.ok(logs.some(l => l.startsWith('Floor breaker!')))
      assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).minLinePct, 90)

      // 2. --ratchet raises minLinePct & minBranchPct to 100%
      logs.length = 0
      assert.equal(gateMain(['plan.json', '--ratchet'], root), 0)
      assert.ok(logs.some(l => l.includes('Ratcheted .config/coverage.json')))
      const ratcheted = JSON.parse(readFileSync(configPath, 'utf8'))
      assert.equal(ratcheted.minLinePct, 100)
      assert.equal(ratcheted.minBranchPct, 100)

      // 3. Re-running --ratchet at 100% reports already locked
      logs.length = 0
      assert.equal(gateMain(['--ratchet', 'plan.json'], root), 0)
      assert.ok(logs.some(l => l.includes('already locked')))

      // 4. Below floor refuses to ratchet and returns exit code 1
      writeFileSync(
        join(root, 'half.json'),
        JSON.stringify(fixture('half', [1, 0], root)),
      )
      writeFileSync(
        plan,
        JSON.stringify({
          receipts: ['half.json'],
          expected: ['half/unit/1'],
        }),
      )
      errors.length = 0
      assert.equal(gateMain(['plan.json', '--ratchet'], root), 1)
      assert.ok(errors.some(e => e.includes('Cannot ratchet')))
      assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).minLinePct, 100)

      // 5. Config with only threshold=100 (no minLinePct/minBranchPct keys) locks keys on first --ratchet, then reports already locked
      writeFileSync(
        plan,
        JSON.stringify({
          receipts: ['first.json'],
          expected: ['first/unit/1'],
        }),
      )
      writeFileSync(configPath, JSON.stringify({ threshold: 100 }))
      logs.length = 0
      assert.equal(gateMain(['plan.json', '--ratchet'], root), 0)
      assert.ok(logs.some(l => l.includes('Ratcheted .config/coverage.json')))
      const lockedFromThreshold = JSON.parse(readFileSync(configPath, 'utf8'))
      assert.equal(lockedFromThreshold.minLinePct, 100)
      assert.equal(lockedFromThreshold.minBranchPct, 100)
      logs.length = 0
      assert.equal(gateMain(['plan.json', '--ratchet'], root), 0)
      assert.ok(logs.some(l => l.includes('already locked')))
    } finally {
      console.log = origLog
      console.error = origErr
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

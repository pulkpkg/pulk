import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildCoverageLaneArgv,
  runNodeCoverageLaneCli,
} from '../../../scripts/cover/node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from '../../../scripts/cover/node-coverage-lane.mts'

test('buildCoverageLaneArgv strips --dry-run/--json, expands globs, and places forwarded flags before test paths', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-node-lane-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path.join(root, 'test/sample'), { recursive: true })
  writeFileSync(path.join(root, 'test/sample/b.test.mts'), '')
  writeFileSync(path.join(root, 'test/sample/a.test.mts'), '')

  const spec: NodeCoverageLaneSpec = {
    name: 'cover:sample',
    lineThreshold: 99,
    includes: ['scripts/sample/**'],
    testPatterns: [
      'test/sample/*.test.mts',
      'test/unmatched/*.test.mts',
      'test/literal.test.mts',
    ],
    conditions: ['source'],
    withTestTools: true,
  }

  const argv = buildCoverageLaneArgv(
    spec,
    [
      '--dry-run',
      '--json',
      '--test-name-pattern=my-case',
      '--test-concurrency=1',
    ],
    root,
  )

  assert.equal(argv[0], 'scripts/testing/with-test-tools.mts')
  assert.ok(argv.includes('--conditions=source'))
  assert.ok(argv.includes('--experimental-test-coverage'))
  assert.ok(argv.includes('--test-coverage-lines=99'))
  assert.ok(argv.includes('--test-coverage-include=scripts/sample/**'))
  assert.ok(!argv.includes('--dry-run'))
  assert.ok(!argv.includes('--json'))

  const testFlagIndex = argv.indexOf('--test')
  const patternIndex = argv.indexOf('--test-name-pattern=my-case')
  const concurrencyIndex = argv.indexOf('--test-concurrency=1')
  const firstFileIndex = argv.indexOf('test/sample/a.test.mts')
  const secondFileIndex = argv.indexOf('test/sample/b.test.mts')
  const unmatchedIndex = argv.indexOf('test/unmatched/*.test.mts')
  const literalIndex = argv.indexOf('test/literal.test.mts')

  assert.ok(testFlagIndex >= 0)
  assert.equal(patternIndex, testFlagIndex + 1)
  assert.equal(concurrencyIndex, testFlagIndex + 2)
  assert.equal(firstFileIndex, testFlagIndex + 3)
  assert.equal(secondFileIndex, testFlagIndex + 4)
  assert.equal(unmatchedIndex, testFlagIndex + 5)
  assert.equal(literalIndex, testFlagIndex + 6)
})

test('runNodeCoverageLaneCli supports dry-run (text and json) and executes passing/failing Node test lanes', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-node-lane-cli-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path.join(root, 'src'), { recursive: true })
  mkdirSync(path.join(root, 'test'), { recursive: true })
  writeFileSync(
    path.join(root, 'src/mod.mts'),
    'export function add(a: number, b: number): number { return a + b }\n',
  )
  writeFileSync(
    path.join(root, 'test/pass.test.mts'),
    [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "import { add } from '../src/mod.mts'",
      "test('adds two numbers', () => { assert.equal(add(1, 2), 3) })",
      "test('other case', () => { assert.equal(add(2, 3), 5) })",
    ].join('\n'),
  )

  const spec: NodeCoverageLaneSpec = {
    name: 'cover:mini',
    lineThreshold: 99,
    includes: ['src/**'],
    testPatterns: ['test/pass.test.mts'],
  }

  const logs: string[] = []
  const origLog = console.log
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  try {
    assert.equal(runNodeCoverageLaneCli(spec, ['--dry-run'], root), 0)
    assert.match(logs[0] ?? '', /^node --experimental-test-coverage /)

    assert.equal(runNodeCoverageLaneCli(spec, ['--dry-run', '--json'], root), 0)
    const dryPayload = JSON.parse(logs[1] ?? '') as {
      ok: boolean
      lane: string
      dryRun: boolean
      command: string
    }
    assert.equal(dryPayload.ok, true)
    assert.equal(dryPayload.lane, 'cover:mini')
    assert.equal(dryPayload.dryRun, true)

    assert.equal(
      runNodeCoverageLaneCli(
        spec,
        ['--json', '--test-name-pattern=adds two numbers'],
        root,
      ),
      0,
    )
    const runPayload = JSON.parse(logs[2] ?? '') as {
      ok: boolean
      lane: string
      exitCode: number
    }
    assert.deepEqual(runPayload, {
      ok: true,
      lane: 'cover:mini',
      exitCode: 0,
    })

    assert.equal(
      runNodeCoverageLaneCli(
        { ...spec, testPatterns: ['test/nonexistent.test.mts'] },
        [],
        root,
      ),
      1,
    )
  } finally {
    console.log = origLog
  }
})

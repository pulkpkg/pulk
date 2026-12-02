import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  checkUpstream,
  maybeRunMain,
  runCheckUpstreamCli,
} from '../../../../packages/check/codify/checks/upstream.mts'

test('checkUpstream passes on empty repo and valid upstream config, backlog, and budget', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-codify-upstream-'))
  try {
    assert.deepEqual(checkUpstream(root), {
      ok: true,
      checkedFiles: 0,
      violations: [],
    })

    mkdirSync(join(root, '.config'), { recursive: true })
    mkdirSync(join(root, 'data/upstream'), { recursive: true })
    writeFileSync(
      join(root, '.config/upstream.json'),
      JSON.stringify({
        schemaVersion: 1,
        cadence: 'weekly',
        defaultWindowDays: 7,
        backlogPath: 'data/upstream/backlog.json',
        budgetPath: 'data/upstream/budget.json',
        sources: [{ key: 'oxc', repo: 'oxc-project/oxc' }],
        routing: [{ pattern: 'lexer' }],
      }),
    )
    writeFileSync(
      join(root, 'data/upstream/backlog.json'),
      JSON.stringify({
        schemaVersion: 1,
        items: [
          {
            id: 'oxc-project/oxc#1',
            repo: 'oxc-project/oxc',
            number: 1,
            rankScore: 85,
            tier: 'P0',
            status: 'untried',
            lenses: ['perf'],
          },
        ],
      }),
    )
    writeFileSync(
      join(root, 'data/upstream/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxUntriedPerfP0: 1,
        maxUntriedPerfP1: 0,
        maxUntriedPerfP2: 0,
        maxUntriedPerfTotal: 1,
      }),
    )
    const okRes = checkUpstream(root)
    assert.equal(okRes.ok, true)
    assert.equal(okRes.checkedFiles, 3)
    assert.equal(runCheckUpstreamCli(['--json'], root), 0)
    assert.equal(runCheckUpstreamCli([], root), 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('checkUpstream validates malformed JSON, schemaVersion, tiers, budgets, misplaced files, and maybeRunMain', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-codify-upstream-edge-'))
  try {
    mkdirSync(join(root, '.config/upstream'), { recursive: true })
    mkdirSync(join(root, 'data/upstream'), { recursive: true })
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' })
    writeFileSync(join(root, '.config/upstream/backlog.json'), '{}')
    execFileSync('git', ['add', '.config/upstream/backlog.json'], {
      cwd: root,
      stdio: 'ignore',
    })
    writeFileSync(join(root, '.config/upstream.json'), '{bad')
    writeFileSync(join(root, 'data/upstream/backlog.json'), '{bad')
    writeFileSync(join(root, 'data/upstream/budget.json'), '{bad')
    const badJson = checkUpstream(root)
    assert.equal(badJson.ok, false)
    assert.ok(badJson.violations.some(v => v.rule === 'misplaced-upstream-data'))

    writeFileSync(
      join(root, '.config/upstream.json'),
      JSON.stringify({ schemaVersion: 2 }),
    )
    writeFileSync(
      join(root, 'data/upstream/backlog.json'),
      JSON.stringify({ schemaVersion: 2 }),
    )
    writeFileSync(
      join(root, 'data/upstream/budget.json'),
      JSON.stringify({ schemaVersion: 2 }),
    )
    assert.equal(checkUpstream(root).ok, false)

    writeFileSync(
      join(root, '.config/upstream.json'),
      JSON.stringify({
        schemaVersion: 1,
        cadence: 'daily',
        defaultWindowDays: 0,
        sources: 'not-array',
        routing: [123, { pattern: '   ' }],
      }),
    )
    writeFileSync(
      join(root, 'data/upstream/backlog.json'),
      JSON.stringify({
        schemaVersion: 1,
        items: [
          'bad-item',
          {
            id: 'oxc-project/oxc#1',
            repo: 'oxc-project/oxc',
            number: 1,
            rankScore: 70,
            tier: 'P1',
            status: 'untried',
            lenses: ['perf'],
          },
          {
            id: 'oxc-project/oxc#2',
            repo: 'oxc-project/oxc',
            number: 2,
            rankScore: 55,
            tier: 'P2',
            status: 'untried',
            lenses: ['perf'],
          },
          {
            id: 'oxc-project/oxc#3',
            repo: 'oxc-project/oxc',
            number: 3,
            rankScore: 40,
            tier: 'P3',
            status: 'bogus',
            lenses: [],
          },
        ],
      }),
    )
    writeFileSync(
      join(root, 'data/upstream/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxUntriedPerfP0: -1,
        maxUntriedPerfP1: 0,
        maxUntriedPerfP2: 0,
        maxUntriedPerfTotal: 0,
      }),
    )
    const edgeRes = checkUpstream(root)
    assert.equal(edgeRes.ok, false)

    assert.equal(maybeRunMain(pathToFileURL(join(root, 'other.mts')).href), false)
    const argv1 = process.argv[1]
    process.argv[1] = new URL(import.meta.url).pathname
    try {
      let ran = false
      assert.equal(
        maybeRunMain(pathToFileURL(process.argv[1]).href, (() => {
          ran = true
        }) as never),
        true,
      )
      assert.equal(ran, true)
    } finally {
      process.argv[1] = argv1
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('checkUpstream flags invalid config regex, unsorted/mismatched backlog, and budget ceiling exceeded', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-codify-upstream-bad-'))
  try {
    mkdirSync(join(root, '.config'), { recursive: true })
    mkdirSync(join(root, 'data/upstream'), { recursive: true })
    writeFileSync(
      join(root, '.config/upstream.json'),
      JSON.stringify({
        schemaVersion: 1,
        sources: [{ key: 'bad', repo: 'invalid' }],
        routing: [{ pattern: '[unclosed' }],
      }),
    )
    writeFileSync(
      join(root, 'data/upstream/backlog.json'),
      JSON.stringify({
        schemaVersion: 1,
        items: [
          {
            id: 'oxc-project/oxc#1',
            repo: 'oxc-project/oxc',
            number: 1,
            rankScore: 55,
            tier: 'P0',
            status: 'untried',
            lenses: ['perf'],
          },
          {
            id: 'oxc-project/oxc#2',
            repo: 'oxc-project/oxc',
            number: 2,
            rankScore: 85,
            tier: 'P0',
            status: 'untried',
            lenses: ['perf'],
          },
        ],
      }),
    )
    writeFileSync(
      join(root, 'data/upstream/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxUntriedPerfP0: 0,
        maxUntriedPerfP1: 0,
        maxUntriedPerfP2: 0,
        maxUntriedPerfTotal: 0,
      }),
    )
    const res = checkUpstream(root)
    assert.equal(res.ok, false)
    const rules = new Set(res.violations.map(v => v.rule))
    assert.ok(rules.has('invalid-upstream-config'))
    assert.ok(rules.has('invalid-upstream-backlog'))
    assert.ok(rules.has('upstream-budget-exceeded'))
    assert.equal(runCheckUpstreamCli([], root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

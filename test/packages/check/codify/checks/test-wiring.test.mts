import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  checkTestWiring,
  runCheckTestWiringCli,
  testGlobToRegExp,
} from '../../../../../packages/check/codify/checks/test-wiring.mts'

test('testGlobToRegExp matches depth 0/1/2+, dot-directories, nested braces, and regex chars', () => {
  const re = testGlobToRegExp('test/**/*.test.mts')
  assert.equal(re.test('test/a.test.mts'), true)
  assert.equal(re.test('test/a/b/c.test.mts'), true)
  assert.equal(re.test('test/.pulk/sub/a.test.mts'), true)
  assert.equal(re.test('src/a.test.mts'), false)
  assert.equal(
    testGlobToRegExp('test/foo]bar}.test.mts').test('test/foo]bar}.test.mts'),
    true,
  )
  assert.equal(
    testGlobToRegExp('test/{a,{b,c}}/*.test.{mts,mjs}').test(
      'test/c/x.test.mjs',
    ),
    true,
  )
})

test('checkTestWiring flags vitest CLI globs and matches vitest directory targets', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-test-wiring-vitest-'))
  try {
    mkdirSync(path.join(root, 'test/skills/sub'), { recursive: true })
    mkdirSync(path.join(root, 'test/empty'), { recursive: true })
    writeFileSync(path.join(root, 'test/skills/sub/a.test.mts'), 'export {}\n')

    // Vitest CLI glob must fail with vitest-cli-glob AND not silently mark file covered
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          'test:vitest': "vitest run 'test/skills/**/*.test.mts'",
        },
      }),
    )
    const bad = checkTestWiring(root)
    assert.equal(bad.ok, false)
    assert.deepEqual(
      bad.violations.map(v => [v.rule, v.path]),
      [
        ['vitest-cli-glob', 'test/skills/**/*.test.mts'],
        ['orphaned-test-file', 'test/skills/sub/a.test.mts'],
      ],
    )

    // Vitest directory target matches nested files and flags empty directories as barren
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          'test:vitest': 'vitest run test/skills test/empty',
        },
      }),
    )
    const partial = checkTestWiring(root)
    assert.equal(partial.ok, false)
    assert.deepEqual(
      partial.violations.map(v => [v.rule, v.path]),
      [['barren-test-glob', 'test/empty']],
    )

    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          'test:vitest': 'vitest run test/skills',
        },
      }),
    )
    assert.equal(checkTestWiring(root).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('checkTestWiring flags orphaned tests and barren globs while honoring exclusions and opt-in markers', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-test-wiring-'))
  try {
    // Repo without package.json -> ok
    assert.equal(checkTestWiring(root).ok, true)

    // Repo whose test script does not enumerate test/... paths -> ok
    mkdirSync(path.join(root, 'test/sub'), { recursive: true })
    writeFileSync(path.join(root, 'test/sub/a.test.mts'), 'export {}\n')
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { test: 'vitest run' } }),
    )
    assert.equal(checkTestWiring(root).ok, true)

    // Repo with explicit globs: catches orphaned test and barren glob
    writeFileSync(path.join(root, 'test/orphan.test.mts'), 'export {}\n')
    writeFileSync(
      path.join(root, 'test/opt-in.test.mts'),
      '// runner-collection: opt-in lane\nexport {}\n',
    )
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          test: "node --test 'test/sub/**/*.test.mts' 'test/missing/*.test.mts'",
        },
      }),
    )
    const bad = checkTestWiring(root)
    assert.equal(bad.ok, false)
    assert.deepEqual(
      bad.violations.map(v => [v.rule, v.path]),
      [
        ['barren-test-glob', 'test/missing/*.test.mts'],
        ['orphaned-test-file', 'test/orphan.test.mts'],
      ],
    )
    assert.equal(runCheckTestWiringCli([], root), 1)
    assert.equal(runCheckTestWiringCli(['--json'], root), 1)

    // Covering all tests passes
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          test: "node --test 'test/**/*.test.mts' '!test/opt-in.test.mts'",
        },
      }),
    )
    const good = checkTestWiring(root)
    assert.equal(good.ok, true)
    assert.equal(good.checkedTests, 3)
    assert.equal(runCheckTestWiringCli([], root), 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('checkTestWiring scans .pulk/scripts/**/*.test.mts for orphans, direct targets, and covered test mirrors', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-test-wiring-dotpulk-'))
  try {
    mkdirSync(path.join(root, '.pulk/scripts/sub'), { recursive: true })
    mkdirSync(path.join(root, 'test/.pulk/scripts/sub'), { recursive: true })
    writeFileSync(
      path.join(root, '.pulk/scripts/sub/orphan.test.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(root, '.pulk/scripts/sub/mirrored.test.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(root, 'test/.pulk/scripts/sub/mirrored.test.test.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          test: "node --test 'test/.pulk/scripts/**/*.test.mts'",
        },
      }),
    )

    const partial = checkTestWiring(root)
    assert.equal(partial.ok, false)
    assert.deepEqual(
      partial.violations.map(v => [v.rule, v.path]),
      [['orphaned-test-file', '.pulk/scripts/sub/orphan.test.mts']],
    )

    // Direct .pulk/scripts/ pattern covers orphan
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          test: "node --test 'test/.pulk/scripts/**/*.test.mts' '.pulk/scripts/sub/orphan.test.mts'",
        },
      }),
    )
    assert.equal(checkTestWiring(root).ok, true)

    // Negation !.pulk/scripts/... uncovers orphan again
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          test: "node --test 'test/.pulk/scripts/**/*.test.mts' '.pulk/scripts/**/*.test.mts' '!.pulk/scripts/sub/orphan.test.mts'",
        },
      }),
    )
    const excluded = checkTestWiring(root)
    assert.equal(excluded.ok, false)
    assert.deepEqual(
      excluded.violations.map(v => [v.rule, v.path]),
      [['orphaned-test-file', '.pulk/scripts/sub/orphan.test.mts']],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('check-test-wiring CLI supports --describe and passes on Pulk', () => {
  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/test-wiring.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.match(desc.stdout, /test/i)

  const live = checkTestWiring()
  assert.equal(live.ok, true, JSON.stringify(live.violations, null, 2))
  assert.ok(live.checkedTests > 0)
})

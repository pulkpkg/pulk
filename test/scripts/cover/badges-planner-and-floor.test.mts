import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  computeSpecLineCoverageFromLcov,
  planCoverageBatches,
  runCommandAsync,
} from '../../../scripts/cover/badges-planner.mts'
import {
  main as runBadgesMain,
  measurePackageCoverage,
  runCoverageBadgesAsync,
  syncBadgeAndReadme,
  updateReadmeBadgeWithMarkdownAst,
} from '../../../scripts/cover/badges.mts'
import type { PackageCoverageSpec } from '../../../scripts/cover/badges.mts'
import { collectTestFiles } from '../../../scripts/cover/hooks.mts'
import { runScriptsFloorCli } from '../../../scripts/cover/scripts-floor.mts'

test('runCommandAsync captures stdout, stderr, exit codes, maxBuffer caps, and spawn errors', async () => {
  const ok = await runCommandAsync(
    process.execPath,
    ['-e', 'process.stdout.write("hello"); process.stderr.write("warn")'],
    { cwd: process.cwd(), maxBuffer: 1024 },
  )
  assert.equal(ok.status, 0)
  assert.equal(ok.stdout, 'hello')
  assert.equal(ok.stderr, 'warn')

  const capped = await runCommandAsync(
    process.execPath,
    [
      '-e',
      'process.stdout.write("1234567890"); process.stdout.write("abcdefghij")',
    ],
    { cwd: process.cwd(), maxBuffer: 5 },
  )
  assert.equal(capped.status, 0)
  assert.ok(capped.stdout.length >= 5)

  const errRes = await runCommandAsync(
    '/nonexistent/binary/for/pulk-test',
    [],
    { cwd: process.cwd() },
  )
  assert.equal(errRes.status, null)
  assert.ok(errRes.error instanceof Error)
})

test('computeSpecLineCoverageFromLcov applies excludeGlobs and planCoverageBatches tracks emptySpecs', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-badges-plan-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const hits = new Map<string, Map<number, number>>([
    [
      'packages/a/src/index.mts',
      new Map([
        [1, 1],
        [2, 1],
      ]),
    ],
    [
      'packages/a/src/ignored.mts',
      new Map([
        [1, 0],
        [2, 0],
      ]),
    ],
  ])
  const res = computeSpecLineCoverageFromLcov(
    hits,
    {
      includeGlobs: ['packages/a/src/**'],
      excludeGlobs: ['**/ignored.mts'],
    },
    99,
  )
  assert.deepEqual(res, { ok: true, pct: 100 })

  const plan = planCoverageBatches(tmp, [
    {
      dirName: 'empty-pkg',
      includeGlobs: ['packages/empty/**'],
      testPaths: ['test/empty/*.test.mts'],
      expandGlobs: true,
    },
  ])
  assert.ok(plan.emptySpecs.has('empty-pkg'))
  assert.deepEqual(plan.batchIdsBySpec.get('empty-pkg'), [])
})

test('updateReadmeBadgeWithMarkdownAst handles markdown image badges, missing H1, and picture wrappers', () => {
  const mdImg = '# Demo\n\n![coverage](assets/badges/coverage.svg)\n'
  const updated = updateReadmeBadgeWithMarkdownAst(
    mdImg,
    '<img alt="coverage" src="https://example.test/coverage.svg">',
  )
  assert.match(updated, /<img alt="coverage"/)

  assert.throws(
    () =>
      updateReadmeBadgeWithMarkdownAst(
        'No heading here\n',
        '<img alt="coverage" src="https://example.test/coverage.svg">',
      ),
    /missing a level-1 heading/,
  )
})

test('measurePackageCoverage, syncBadgeAndReadme, and runCoverageBadgesAsync cover real execution, stale/updated badges, and error branches', async t => {
  const tmp = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'pulk-badges-exec-')),
  )
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const prevNodeTestContext = process.env['NODE_TEST_CONTEXT']
  delete process.env['NODE_TEST_CONTEXT']
  t.after(() => {
    if (prevNodeTestContext === undefined) {
      delete process.env['NODE_TEST_CONTEXT']
    } else {
      process.env['NODE_TEST_CONTEXT'] = prevNodeTestContext
    }
  })
  mkdirSync(path.join(tmp, 'src'), { recursive: true })
  mkdirSync(path.join(tmp, 'test'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      name: 'demo',
      repository: { url: 'https://github.com/pulkpkg/demo.git' },
    }),
  )
  writeFileSync(path.join(tmp, 'README.md'), '# Demo\n\nBody text.\n')
  writeFileSync(
    path.join(tmp, 'src/mod.mts'),
    'export function fn(x: number): number { return x + 1 }\n',
  )
  writeFileSync(
    path.join(tmp, 'test/mod.test.mts'),
    [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "import { fn } from '../src/mod.mts'",
      "test('ok', () => { assert.equal(fn(1), 2) })",
    ].join('\n'),
  )
  writeFileSync(
    path.join(tmp, 'test/fail.test.mts'),
    "import test from 'node:test'\ntest('fail', () => { throw new Error('bad') })\n",
  )

  const baseSpec: PackageCoverageSpec = {
    dirName: 'demo',
    badgeRelPath: 'assets/badges/coverage.svg',
    readmeRelPath: 'README.md',
    includeGlobs: ['src/**'],
    excludeGlobs: ['src/never/**'],
    testPaths: ['test/mod.test.mts'],
    conditionsSource: true,
  }

  // metadataOnly pass & fail
  assert.deepEqual(
    measurePackageCoverage(tmp, { ...baseSpec, metadataOnly: true }),
    { ok: true, pct: 100 },
  )
  const metaFail = measurePackageCoverage(tmp, {
    ...baseSpec,
    metadataOnly: true,
    testPaths: ['test/fail.test.mts'],
  })
  assert.equal(metaFail.ok, false)

  // expandGlobs with no matches
  const noMatches = measurePackageCoverage(tmp, {
    ...baseSpec,
    expandGlobs: true,
    testPaths: ['test/nonexistent-*.test.mts'],
  })
  assert.equal(noMatches.ok, false)
  assert.match(noMatches.detail ?? '', /no matching test files/)

  // real coverage run pass & fail
  const measuredOk = measurePackageCoverage(tmp, {
    ...baseSpec,
    expandGlobs: true,
    testPaths: ['test/mod*.test.mts'],
  })
  assert.equal(measuredOk.ok, true)
  assert.equal(measuredOk.pct, 100)

  const measuredFail = measurePackageCoverage(tmp, {
    ...baseSpec,
    testPaths: ['test/fail.test.mts'],
  })
  assert.equal(measuredFail.ok, false)

  // syncBadgeAndReadme stale -> updated -> current
  const stale = syncBadgeAndReadme({
    repoRoot: tmp,
    slug: 'pulkpkg/demo',
    target: 'demo',
    pct: 100,
    badgeRelPath: 'assets/badges/coverage.svg',
    readmeRelPath: 'README.md',
    check: true,
  })
  assert.equal(stale.status, 'stale')

  const updated = syncBadgeAndReadme({
    repoRoot: tmp,
    slug: 'pulkpkg/demo',
    target: 'demo',
    pct: 100,
    badgeRelPath: 'assets/badges/coverage.svg',
    readmeRelPath: 'README.md',
    check: false,
  })
  assert.equal(updated.status, 'updated')
  assert.match(
    readFileSync(path.join(tmp, 'README.md'), 'utf8'),
    /coverage\.svg/,
  )

  const current = syncBadgeAndReadme({
    repoRoot: tmp,
    slug: 'pulkpkg/demo',
    target: 'demo',
    pct: 100,
    badgeRelPath: 'assets/badges/coverage.svg',
    readmeRelPath: 'README.md',
    check: true,
  })
  assert.equal(current.status, 'current')

  // runCoverageBadgesAsync error paths (metadata fail, lcov fail, empty spec, missing slug)
  const asyncMetaFail = await runCoverageBadgesAsync(tmp, true, {
    specs: [{ ...baseSpec, metadataOnly: true }],
    runner: async () => ({
      status: 1,
      stdout: '',
      stderr: 'meta error',
    }),
  })
  assert.equal(asyncMetaFail.ok, false)
  assert.equal(asyncMetaFail.results[0]?.status, 'failed')

  const asyncEmpty = await runCoverageBadgesAsync(tmp, true, {
    specs: [
      {
        ...baseSpec,
        expandGlobs: true,
        testPaths: ['test/nothing-*.test.mts'],
      },
    ],
    runner: async () => ({ status: 0, stdout: '', stderr: '' }),
  })
  assert.equal(asyncEmpty.ok, false)

  const asyncSharedFail = await runCoverageBadgesAsync(tmp, true, {
    specs: [
      { ...baseSpec, dirName: 'a' },
      { ...baseSpec, dirName: 'b' },
    ],
    runner: async () => ({
      status: 1,
      stdout: '',
      stderr: '',
      error: new Error('lcov crashed'),
    }),
  })
  assert.equal(asyncSharedFail.ok, false)
  assert.match(asyncSharedFail.results[0]?.detail ?? '', /lcov crashed/)

  const asyncLowPct = await runCoverageBadgesAsync(tmp, true, {
    specs: [baseSpec],
    runner: async () => ({
      status: 0,
      stdout: 'ℹ all files |  90.00 | 90.00 | 100.00 |\n',
      stderr: '',
    }),
  })
  assert.equal(asyncLowPct.ok, false)

  const logs: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    const code = await runBadgesMain({
      argv: ['--check', '--json'],
      repoRoot: tmp,
      specs: [baseSpec],
      runner: async () => ({
        status: 0,
        stdout: 'ℹ all files | 100.00 | 100.00 | 100.00 |\n',
        stderr: '',
      }),
    })
    assert.equal(code, 0)
    assert.equal(JSON.parse(logs.at(-1) ?? '').ok, true)
  } finally {
    console.log = origLog
  }

  // Missing GitHub slug throws
  const noSlugDir = mkdtempSync(path.join(os.tmpdir(), 'pulk-no-slug-'))
  t.after(() => rmSync(noSlugDir, { recursive: true, force: true }))
  writeFileSync(
    path.join(noSlugDir, 'package.json'),
    JSON.stringify({ name: 'x' }),
  )
  await assert.rejects(
    () => runCoverageBadgesAsync(noSlugDir, true, { specs: [] }),
    /Could not resolve GitHub slug/,
  )
})

test('runScriptsFloorCli executes a real mini scripts coverage check in text and json modes', t => {
  const tmp = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'pulk-floor-exec-')),
  )
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const prevNodeTestContext = process.env['NODE_TEST_CONTEXT']
  delete process.env['NODE_TEST_CONTEXT']
  t.after(() => {
    if (prevNodeTestContext === undefined) {
      delete process.env['NODE_TEST_CONTEXT']
    } else {
      process.env['NODE_TEST_CONTEXT'] = prevNodeTestContext
    }
  })
  mkdirSync(path.join(tmp, 'scripts/testing'), { recursive: true })
  mkdirSync(path.join(tmp, 'scripts/demo'), { recursive: true })
  mkdirSync(path.join(tmp, 'test/scripts/demo'), { recursive: true })

  // Lightweight shim for scripts/testing/with-test-tools.mts inside temp root
  writeFileSync(
    path.join(tmp, 'scripts/testing/with-test-tools.mts'),
    [
      "import { spawnSync } from 'node:child_process'",
      "import process from 'node:process'",
      'const res = spawnSync(process.execPath, process.argv.slice(2), { stdio: "inherit" })',
      'process.exit(res.status ?? 1)',
    ].join('\n'),
  )
  writeFileSync(
    path.join(tmp, 'scripts/demo/add.mts'),
    'export function add(a: number, b: number): number { return a + b }\n',
  )
  writeFileSync(
    path.join(tmp, 'test/scripts/demo/add.test.mts'),
    [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "import { add } from '../../../scripts/demo/add.mts'",
      "test('adds', () => { assert.equal(add(1, 2), 3) })",
    ].join('\n'),
  )

  const logs: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    assert.equal(runScriptsFloorCli(['--json'], tmp), 0)
    const payload = JSON.parse(logs.at(-1) ?? '') as {
      ok: boolean
      pct: number
    }
    assert.equal(payload.ok, true)
    assert.ok(payload.pct >= 99)

    assert.equal(runScriptsFloorCli([], tmp), 0)
  } finally {
    console.log = origLog
  }

  // Also test collectTestFiles skipping nonexistent root
  assert.deepEqual(collectTestFiles(['test/does-not-exist-anywhere']), [])
})

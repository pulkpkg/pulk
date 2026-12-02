import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  executeSuite,
  runNativeCoverage,
} from '../../../scripts/cover/native.mts'
import { lintAuthoredAsync } from '../../../scripts/quality/dogfood.mts'
import {
  main as runMatrixMain,
  runTestMatrix,
} from '../../../scripts/testing/run-matrix.mts'
import {
  expandTestGlob,
  expandTestGlobArgs,
  globToRegExp,
  sanitizePathForTests,
} from '../../../scripts/testing/with-test-tools.mts'

test('testing/run-matrix covers missing .node-version, defaultExec, and text output for dry-run/pass/fail/dedup', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-matrix-extra-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  const pnpmExe = path.join(bin, 'pnpm')
  writeFileSync(pnpmExe, '#!/bin/sh\nexit 0\n')
  chmodSync(pnpmExe, 0o755)

  const prevPath = process.env['PATH']
  const logs: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  process.env['PATH'] = `${bin}:/usr/bin:/bin`
  try {
    // Missing .node-version + real defaultExec
    const rep = runTestMatrix({ rootDir: tmp, json: true })
    assert.equal(rep.ok, true)
    assert.equal(rep.pinnedNode, null)

    // Text output: dry-run, pass + dedup, fail
    assert.equal(
      runMatrixMain(['--dry-run'], tmp, {
        currentNode: '26.12.1',
        readNodeVersion: () => '26.12.1',
      }),
      0,
    )
    assert.equal(
      runMatrixMain([], tmp, {
        currentNode: '26.12.1',
        readNodeVersion: () => '26.12.0',
        exec: () => 0,
      }),
      0,
    )
    assert.equal(
      runMatrixMain([], tmp, {
        currentNode: '26.12.1',
        readNodeVersion: () => null,
        exec: () => 2,
      }),
      1,
    )
    assert.ok(logs.some(l => l.includes('FAIL (exit 2)')))
    assert.ok(logs.some(l => l.includes('deduplicated')))
  } finally {
    process.env['PATH'] = prevPath
    console.log = origLog
  }
})

test('testing/with-test-tools covers globToRegExp edge cases, symlinks, unclosed brackets/braces, and recursive mise wrapper dir', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-wtt-extra-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // ? wildcard, [...] character class, [!a] negation, unclosed [ and {
  assert.equal(globToRegExp('a?c').test('abc'), true)
  assert.equal(globToRegExp('a[bc]d').test('abd'), true)
  assert.equal(globToRegExp('a[!b]d').test('acd'), true)
  assert.equal(globToRegExp('a[unclosed').test('a[unclosed'), true)
  assert.equal(globToRegExp('a{unclosed').test('a{unclosed'), true)

  // Non-existent base, node_modules skip, broken symlink, dir symlink, duplicate literal arg, no positional files
  mkdirSync(path.join(tmp, 'sub/node_modules'), { recursive: true })
  writeFileSync(path.join(tmp, 'sub/node_modules/skip.test.mts'), '')
  writeFileSync(path.join(tmp, 'sub/real.test.mts'), '')
  symlinkSync(
    path.join(tmp, 'missing-target'),
    path.join(tmp, 'sub/broken-link'),
  )
  symlinkSync(path.join(tmp, 'sub'), path.join(tmp, 'sub/loop-dir'))
  assert.deepEqual(expandTestGlob('nonexistent/*.mts', tmp), [])
  assert.deepEqual(expandTestGlob('sub/**/*.test.mts', tmp), [
    'sub/real.test.mts',
  ])

  assert.deepEqual(
    expandTestGlobArgs(['--test', '--test-concurrency', '2'], tmp),
    ['--test', '--test-concurrency', '2'],
  )
  assert.deepEqual(
    expandTestGlobArgs(
      ['--test', 'sub/real.test.mts', './sub/real.test.mts'],
      tmp,
    ),
    ['--test', 'sub/real.test.mts'],
  )

  // Recursive mise wrapper dir with regular file + non-existent dir
  const miseDir = path.join(tmp, 'mise/command-wrappers/bin')
  mkdirSync(miseDir, { recursive: true })
  writeFileSync(path.join(miseDir, 'regular-file'), 'x')
  assert.equal(sanitizePathForTests(miseDir), miseDir)
  const missingMise = path.join(tmp, 'missing/mise/command-wrappers/bin')
  assert.equal(sanitizePathForTests(missingMise), missingMise)
})

test('cover/native covers invalid scope, empty/invalid testNamePattern, and executeSuite non-string pattern', async () => {
  assert.throws(
    () =>
      executeSuite('.', [], '.', 'lbl', process.env, 123 as unknown as string),
    /Test name pattern must be a string/,
  )
  await assert.rejects(
    () => runNativeCoverage('.', { scope: 'bogus' }),
    /Unsupported native coverage scope/,
  )
  await assert.rejects(
    () => runNativeCoverage('.', { scope: 'scripts', testNamePattern: '' }),
    /requires a non-empty test name pattern/,
  )
  await assert.rejects(
    () => runNativeCoverage('.', { scope: 'scripts', testNamePattern: '[' }),
    /Invalid test name pattern/,
  )
})

test('quality/dogfood lintAuthoredAsync covers fix=true, settings drift error, and non-zero exit', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-dogfood-extra-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, 'packages/lint/settings'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/fmt/settings'), { recursive: true })
  writeFileSync(path.join(tmp, '.oxlintrc.json'), '{"a":1}\n')
  writeFileSync(
    path.join(tmp, 'packages/lint/settings/oxlintrc.json'),
    '{"a":2}\n',
  )
  writeFileSync(path.join(tmp, '.oxfmtrc.json'), '{}\n')
  writeFileSync(path.join(tmp, 'packages/lint/settings/oxfmtrc.json'), '{}\n')

  await assert.rejects(
    () => lintAuthoredAsync({ root: tmp }),
    /quality settings drifted/,
  )

  writeFileSync(
    path.join(tmp, 'packages/lint/settings/oxlintrc.json'),
    '{"a":1}\n',
  )
  const okBin = path.join(tmp, 'ok.sh')
  const failBin = path.join(tmp, 'fail.sh')
  writeFileSync(okBin, '#!/bin/sh\nexit 0\n')
  writeFileSync(failBin, '#!/bin/sh\nexit 3\n')
  chmodSync(okBin, 0o755)
  chmodSync(failBin, 0o755)

  await lintAuthoredAsync({
    fix: true,
    root: tmp,
    oxlint: okBin,
    oxfmt: okBin,
  })
  await assert.rejects(
    () => lintAuthoredAsync({ root: tmp, oxlint: failBin, oxfmt: okBin }),
    /exited with 3/,
  )
})

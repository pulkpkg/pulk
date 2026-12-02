import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  expandTestGlob,
  expandTestGlobArgs,
  globToRegExp,
  sanitizePathForTests,
} from '../../../scripts/testing/with-test-tools.mts'

const script = fileURLToPath(
  new URL('../../../scripts/testing/with-test-tools.mts', import.meta.url),
)

function run(args: string[], environment: NodeJS.ProcessEnv = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...environment },
  })
}

test('test-tool wrapper requires a command and installed pinned tools', () => {
  const missingCommand = run([])
  assert.equal(missingCommand.status, 1)
  assert.match(missingCommand.stderr, /Provide a Node test command/)

  const missingTools = run(['-e', 'process.exit(0)'], {
    PULK_ROLLDOWN_MODULE: '/missing/rolldown.mjs',
    PULK_VITEST_DIR: '/missing/vitest',
  })
  assert.equal(missingTools.status, 1)
  assert.match(missingTools.stderr, /Missing test tool file/)
})

test('test-tool wrapper forwards a command with resolved tool paths', () => {
  const result = run([
    '-e',
    'process.stdout.write(process.env.PULK_ROLLDOWN_MODULE)',
  ])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /rolldown\/dist\/index\.mjs$/)
})

test('test-tool wrapper still preloads node_modules source fallback when NODE_OPTIONS sets --conditions=source', () => {
  const result = run(
    [
      '--input-type=module',
      '-e',
      "import '@modelcontextprotocol/client'; process.stdout.write('ok')",
    ],
    { NODE_OPTIONS: '--conditions=source' },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, 'ok')
})

test('test-tool wrapper reports a child process launch error', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `process.argv = ['node', ${JSON.stringify(script)}, '-e', '']; Object.defineProperty(process, 'execPath', { configurable: true, value: '/missing/node-runtime' }); await import(${JSON.stringify(new URL(`file://${script}`).href)})`,
    ],
    { encoding: 'utf8' },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /ENOENT/u)
})

test('sanitizePathForTests strips recursive mise command-wrappers pointing to pg shims while preserving normal dirs', () => {
  assert.equal(sanitizePathForTests(undefined), undefined)
  assert.equal(sanitizePathForTests(''), '')

  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-test-tools-path-'))
  try {
    const recursiveWrapperDir = path.join(
      base,
      'broken/mise/command-wrappers/bin',
    )
    const cleanWrapperDir = path.join(base, 'clean/mise/command-wrappers/bin')
    const pgShimDir = path.join(base, '.pulk/pg/shims')
    const realBinDir = path.join(base, 'real-bin')
    for (const dir of [
      recursiveWrapperDir,
      cleanWrapperDir,
      pgShimDir,
      realBinDir,
    ]) {
      mkdirSync(dir, { recursive: true })
    }
    const fakePgMise = path.join(pgShimDir, 'mise')
    const fakeRealMise = path.join(realBinDir, 'mise')
    writeFileSync(fakePgMise, '#!/bin/sh\n')
    writeFileSync(fakeRealMise, '#!/bin/sh\n')
    symlinkSync(fakePgMise, path.join(recursiveWrapperDir, 'cargo'))
    symlinkSync(fakeRealMise, path.join(cleanWrapperDir, 'cargo'))

    const inputPath = [
      recursiveWrapperDir,
      cleanWrapperDir,
      pgShimDir,
      realBinDir,
    ].join(path.delimiter)
    assert.equal(
      sanitizePathForTests(inputPath),
      [cleanWrapperDir, pgShimDir, realBinDir].join(path.delimiter),
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('expandTestGlobArgs expands recursive ** globs across depth 0/1/2+, dot-dirs, exclusions, and rejects barren globs', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-test-tools-globs-'))
  try {
    const files = [
      'test/root.test.mts',
      'test/a/one.test.mts',
      'test/a/b/c/deep.test.mts',
      'test/.pulk/sub/dot.test.mts',
      'test/wizard/skip.test.mts',
    ]
    for (const rel of files) {
      mkdirSync(path.dirname(path.join(base, rel)), { recursive: true })
      writeFileSync(path.join(base, rel), '')
    }

    assert.equal(
      globToRegExp('test/**/*.test.mts').test('test/root.test.mts'),
      true,
    )
    assert.equal(
      globToRegExp('test/**/*.test.mts').test('test/.pulk/sub/dot.test.mts'),
      true,
    )
    assert.deepEqual(
      expandTestGlob('test/**/*.test.mts', base),
      files.toSorted(),
    )

    // Leaves non---test commands completely untouched
    assert.deepEqual(
      expandTestGlobArgs(['-e', 'console.log("test/**/*.test.mts")'], base),
      ['-e', 'console.log("test/**/*.test.mts")'],
    )

    // Expands globs, preserves flag values, deduplicates, and honors ! exclusions
    assert.deepEqual(
      expandTestGlobArgs(
        [
          '--test',
          '--test-name-pattern',
          'foo*bar',
          'test/**/*.test.mts',
          'test/root.test.mts',
          '!test/wizard/**',
        ],
        base,
      ),
      [
        '--test',
        '--test-name-pattern',
        'foo*bar',
        'test/.pulk/sub/dot.test.mts',
        'test/a/b/c/deep.test.mts',
        'test/a/one.test.mts',
        'test/root.test.mts',
      ],
    )

    // Rejects barren positive globs and all-excluded results
    assert.throws(
      () => expandTestGlobArgs(['--test', 'test/missing/**/*.test.mts'], base),
      /Test glob matched no files/,
    )
    assert.throws(
      () =>
        expandTestGlobArgs(
          ['--test', 'test/wizard/*.test.mts', '!test/wizard/**'],
          base,
        ),
      /All matched test files were excluded/,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('globToRegExp and expandTestGlobArgs handle nested braces, regex chars, -- passthrough, and symlinks', () => {
  // Literal ] and } must not throw under /u, and wildcards/nested braces inside {} must expand
  assert.equal(
    globToRegExp('test/a]b}c.test.mts').test('test/a]b}c.test.mts'),
    true,
  )
  assert.equal(
    globToRegExp('test/{*.test.mts,{x,y}/*.test.mjs}').test(
      'test/foo.test.mts',
    ),
    true,
  )
  assert.equal(
    globToRegExp('test/{*.test.mts,{x,y}/*.test.mjs}').test(
      'test/y/bar.test.mjs',
    ),
    true,
  )
  assert.equal(
    globToRegExp('test\\a\\**\\*.test.mts').test('test/a/b/c.test.mts'),
    true,
  )

  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-test-tools-edges-'))
  try {
    mkdirSync(path.join(base, 'test/real'), { recursive: true })
    mkdirSync(path.join(base, 'external-dir'), { recursive: true })
    writeFileSync(path.join(base, 'test/real/a.test.mts'), '')
    writeFileSync(path.join(base, 'external-dir/linked.test.mts'), '')
    symlinkSync(
      path.join(base, 'external-dir'),
      path.join(base, 'test/linked-dir'),
    )
    // Create a symlink cycle to verify walkFiles terminates cleanly
    symlinkSync(path.join(base, 'test'), path.join(base, 'test/real/loop'))

    assert.deepEqual(expandTestGlob('test/**/*.test.mts', base), [
      'test/linked-dir/linked.test.mts',
      'test/real/a.test.mts',
    ])

    // Expanded test files must precede `--` passthrough arguments
    assert.deepEqual(
      expandTestGlobArgs(
        ['--test', 'test/real/*.test.mts', '--', '--custom-arg'],
        base,
      ),
      ['--test', 'test/real/a.test.mts', '--', '--custom-arg'],
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

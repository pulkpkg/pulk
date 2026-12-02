import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import nock from 'nock'

import {
  fetchNpmPackument,
  runDepBump,
  runDepBumpCli,
} from '../../../scripts/update/dep/bump.mts'
import { runMigrateWorkspacesCli } from '../../../scripts/update/pnpm/migrate-workspace.mts'
import { runAdoptedCli } from '../../../scripts/pulk/adopted.mts'
import {
  findYamlFlowArraySpan,
  parseWorkspacePackagePatterns,
} from '../../../scripts/pulk/workspace-packages.mts'

test('dep/bump covers fetchNpmPackument, defaultCommandRunner, --base-dir=/--today= CLI args, and text summary', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-bump-extra-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = path.join(tmp, 'root')
  const sibling = path.join(tmp, 'sib-a')
  const skippedSib = path.join(tmp, 'sib-skip')
  mkdirSync(path.join(root, '.config'), { recursive: true })
  mkdirSync(path.join(sibling, '.pulk'), { recursive: true })
  mkdirSync(path.join(skippedSib, '.pulk'), { recursive: true })

  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', devDependencies: { demo: '1.0.0' } }),
  )
  writeFileSync(
    path.join(root, '.config/pnpm-workspace.pulk.yaml'),
    "catalog:\n  demo: '1.0.0'\n",
  )
  writeFileSync(
    path.join(sibling, 'package.json'),
    JSON.stringify({ name: 'sib-a', devDependencies: { demo: '1.0.0' } }),
  )
  writeFileSync(
    path.join(skippedSib, 'package.json'),
    JSON.stringify({ name: 'sib-skip', devDependencies: { demo: '2.0.0' } }),
  )

  const packument = {
    name: 'demo',
    'dist-tags': { latest: '1.1.0' },
    versions: {
      '0.9.0': { version: '0.9.0' },
      '1.1.0': { version: '1.1.0' },
    },
    time: {
      '0.9.0': '2025-12-01T00:00:00.000Z',
      '1.1.0': '2026-01-01T00:00:00.000Z',
    },
  }

  // Test fetchNpmPackument + runDepBumpCli via nock
  const scope = nock('https://registry.npmjs.org')
    .persist()
    .get(/^\/.+/)
    .reply(200, packument)
  try {
    const fetched = await fetchNpmPackument('@scope/demo')
    assert.equal(fetched.name, 'demo')

    // Run bump CLI in text mode with --base-dir=, --today=, --adopted, --skip-install, --skip-verify
    const logs: string[] = []
    const errs: string[] = []
    const origLog = console.log
    const origErr = console.error
    console.log = (...a: unknown[]) => logs.push(a.join(' '))
    console.error = (...a: unknown[]) => errs.push(a.join(' '))
    try {
      assert.equal(
        await runDepBumpCli(
          [
            'demo',
            '1.1.0',
            `--base-dir=${tmp}`,
            '--today=2026-02-01',
            '--adopted',
            '--skip-install',
            '--skip-verify',
          ],
          root,
        ),
        0,
      )
      assert.ok(logs.some(l => l.includes('Planned demo@1.1.0')))
      assert.ok(logs.some(l => l.includes('[adopted:sib-a]')))
      assert.ok(logs.some(l => l.includes('[skipped:sib-skip]')))

      // JSON mode + error summary (held/downgrade)
      assert.equal(
        await runDepBumpCli(
          [
            'demo',
            '1.1.0',
            '--base-dir',
            tmp,
            '--today',
            '2026-02-01',
            '--json',
          ],
          root,
        ),
        0,
      )
      assert.equal(
        await runDepBumpCli(['demo', '0.9.0', '--today=2026-02-01'], root),
        1,
      )
      assert.ok(errs.some(e => e.includes('downgrade')))

      // Missing canonical file branch + defaultCommandRunner
      const noCanon = path.join(tmp, 'no-canon')
      mkdirSync(noCanon, { recursive: true })
      writeFileSync(
        path.join(noCanon, 'package.json'),
        JSON.stringify({ name: 'nc', devDependencies: { demo: '1.0.0' } }),
      )
      const res = await runDepBump({
        pkg: 'demo',
        version: '1.1.0',
        rootDir: noCanon,
        today: '2026-02-01',
        skipInstall: true,
        skipVerify: true,
      })
      assert.equal(res.canonicalChanged, false)
    } finally {
      console.log = origLog
      console.error = origErr
    }
  } finally {
    scope.persist(false)
    nock.cleanAll()
  }
})

test('pnpm/migrate-workspace CLI covers missing ws, text changed/clean/stale-pins output, and --check --apply error', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-mig-ws-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = path.join(tmp, 'root')
  const cleanSib = path.join(tmp, 'sib-clean')
  const noWsSib = path.join(tmp, 'sib-nows')
  mkdirSync(path.join(root, '.github/workflows'), { recursive: true })
  mkdirSync(path.join(cleanSib, '.pulk'), { recursive: true })
  mkdirSync(path.join(noWsSib, '.pulk'), { recursive: true })

  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'root', packageManager: 'pnpm@10.0.0' }),
  )
  writeFileSync(
    path.join(root, 'pnpm-workspace.yaml'),
    "packages:\n  - 'packages/*'\n",
  )
  writeFileSync(
    path.join(root, '.github/workflows/ci.yml'),
    'run: pnpm@10.0.0\n',
  )
  writeFileSync(
    path.join(cleanSib, 'package.json'),
    JSON.stringify({ name: 'sib-clean', packageManager: 'pnpm@12.30.1' }),
  )
  writeFileSync(
    path.join(cleanSib, 'pnpm-workspace.yaml'),
    "packages:\n  - 'packages/*'\n",
  )
  writeFileSync(
    path.join(noWsSib, 'package.json'),
    JSON.stringify({ name: 'sib-nows' }),
  )

  const logs: string[] = []
  const errs: string[] = []
  const warns: string[] = []
  const origLog = console.log
  const origErr = console.error
  const origWarn = console.warn
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  console.warn = (...a: unknown[]) => warns.push(a.join(' '))
  try {
    assert.equal(runMigrateWorkspacesCli(['--check', '--apply'], root), 1)
    assert.ok(errs.some(e => e.includes('Cannot pass both')))

    assert.equal(
      runMigrateWorkspacesCli(['--adopted', `--base-dir=${tmp}`], root),
      0,
    )
    assert.ok(logs.some(l => l.includes('Would migrate')))
    assert.equal(
      runMigrateWorkspacesCli(
        ['--adopted', `--base-dir=${tmp}`, '--apply', '--no-defaults'],
        cleanSib,
      ),
      0,
    )
    assert.ok(logs.some(l => l.includes('Clean sib-clean')))
  } finally {
    console.log = origLog
    console.error = origErr
    console.warn = origWarn
  }
})

test('pulk/adopted CLI covers text outputs for empty/populated list, hooks check/fix, and audit', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-cli-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const emptyBase = path.join(tmp, 'empty')
  const popBase = path.join(tmp, 'pop')
  const repoA = path.join(popBase, 'repo-a')
  const repoB = path.join(popBase, 'repo-b')
  mkdirSync(emptyBase, { recursive: true })
  mkdirSync(path.join(repoA, '.pulk'), { recursive: true })
  mkdirSync(path.join(repoA, '.githooks'), { recursive: true })
  mkdirSync(path.join(repoB, '.pulk'), { recursive: true })
  mkdirSync(path.join(repoB, '.githooks'), { recursive: true })

  writeFileSync(
    path.join(repoA, 'package.json'),
    JSON.stringify({ name: 'repo-a' }),
  )
  writeFileSync(
    path.join(repoA, '.githooks/pre-commit'),
    '#!/bin/sh\necho bad\n',
  )
  writeFileSync(
    path.join(repoB, 'package.json'),
    JSON.stringify({ name: 'repo-b' }),
  )
  writeFileSync(
    path.join(repoB, '.githooks/pre-commit'),
    '#!/bin/sh\nexec node .pulk/scripts/git-hooks/pre-commit.mts "$@"\n',
  )

  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  try {
    assert.equal(runAdoptedCli(['--list', `--base-dir=${emptyBase}`]), 0)
    assert.ok(
      logs.some(l => l.includes('No Pulk-adopted sibling repos found')),
    )

    assert.equal(runAdoptedCli(['--fix-hooks', `--base-dir=${emptyBase}`]), 0)
    assert.equal(runAdoptedCli([`--base-dir=${emptyBase}`]), 0)

    assert.equal(runAdoptedCli(['--list', `--base-dir=${popBase}`]), 0)
    assert.ok(logs.some(l => l.includes('repo-a')))

    runAdoptedCli(['--fix-hooks', `--base-dir=${popBase}`])
    runAdoptedCli([`--base-dir=${popBase}`])
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

test('pulk/workspace-packages handles multiline flow arrays, comments, nested brackets/braces, and path normalization', () => {
  const yaml = [
    'packages: [',
    "  './packages/*/', # inline comment",
    '  "apps/{web,api}",',
    "  '![ignored]/*',",
    "  './',",
    ']',
  ].join('\n')
  const parsed = parseWorkspacePackagePatterns(yaml)
  assert.ok(parsed.includes('packages/*'))
  assert.ok(parsed.includes('apps/{web,api}'))

  const unclosed = findYamlFlowArraySpan(
    ['packages: [a, b'],
    0,
    /^packages:\s*\[(.*)$/u,
  )
  assert.equal(unclosed, undefined)
  const nested = findYamlFlowArraySpan(
    ['packages: [a[0], "b]c", # comment', '  d]'],
    0,
    /^packages:\s*\[(.*)$/u,
  )
  assert.ok(nested)
  assert.equal(nested.endIdx, 1)
})

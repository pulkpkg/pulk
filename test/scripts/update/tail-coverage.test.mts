import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { main as runCheckSocketApisMain } from '../../../scripts/sec/check-socket-apis.mts'
import {
  ensureAllowedVersionIncludesMajor,
  updatePackageJsonPins,
} from '../../../scripts/update/dep/bump-package-json.mts'
import {
  updateWorkspacePeerAllowedVersions,
  updateWorkspacePeerOverrides,
} from '../../../scripts/update/dep/bump-peer-overrides.mts'
import { selectVerifyCommand } from '../../../scripts/update/dep/bump-verify.mts'
import { inspectAdoptedPreCommitHook } from '../../../scripts/pulk/adopted-hooks.mts'
import {
  collectPatchedPackages,
  extractBaseSemver,
  findBlockingLocalPatch,
  isVersionAheadOrAtFloor,
  parsePatchedSpec,
} from '../../../scripts/pulk/pin-policy.mts'

test('pulk/pin-policy covers invalid specs, empty patched spec, unversioned patch, and missing targetVersion', () => {
  assert.equal(extractBaseSemver('not-semver'), undefined)
  assert.equal(isVersionAheadOrAtFloor('not-semver', '1.0.0'), false)
  assert.equal(isVersionAheadOrAtFloor('1.0.0', 'not-semver'), false)
  assert.deepEqual(parsePatchedSpec('   '), { pkg: '' })
  assert.deepEqual(parsePatchedSpec('lodash'), { pkg: 'lodash' })
  assert.deepEqual(parsePatchedSpec('@scope/pkg'), { pkg: '@scope/pkg' })

  const patched = collectPatchedPackages(undefined, {
    pnpm: {
      patchedDependencies: { '  ': 'bad.patch', 'foo@1.0.0': 'a.patch' },
    },
  })
  assert.deepEqual(patched, { foo: ['foo@1.0.0'] })
  assert.equal(findBlockingLocalPatch(patched, 'foo'), 'foo@1.0.0')
  assert.equal(findBlockingLocalPatch(patched, 'foo', '1.0.0'), undefined)
})

test('update/dep/bump-package-json and bump-peer-overrides cover edge cases and section transitions', () => {
  assert.equal(ensureAllowedVersionIncludesMajor('1 || 2', 'bad'), '1 || 2')
  assert.equal(
    ensureAllowedVersionIncludesMajor('not-valid-semver', '3.0.0'),
    'not-valid-semver || 3',
  )
  assert.equal(ensureAllowedVersionIncludesMajor('2 || 3', '3.1.0'), '2 || 3')

  // devEngines single object + skippedAhead + non-object item + non-peer override key
  const pkg = JSON.stringify({
    name: 'demo',
    devEngines: { packageManager: { name: 'pnpm', version: '>=13.0.0' } },
    pnpm: { overrides: { regular: '1.0.0' } },
  })
  const res = updatePackageJsonPins(pkg, 'pnpm', '12.30.1')
  assert.equal(res.changed, false)
  assert.equal(res.skippedAhead, true)

  const pkgArr = JSON.stringify({
    name: 'demo',
    devEngines: {
      packageManager: [null, { name: 'pnpm', version: '>=11.0.0' }],
    },
  })
  const res2 = updatePackageJsonPins(pkgArr, 'pnpm', '12.30.1')
  assert.equal(res2.changed, true)

  // updateWorkspacePeerAllowedVersions leaving section + exiting allowedVersions
  const wsPeer = [
    'peerDependencyRules:',
    '  allowedVersions:',
    "    react: '18'",
    '  ignoreMissing:',
    '    - foo',
    'catalog:',
    '  react: 19.0.0',
  ].join('\n')
  const updatedPeer = updateWorkspacePeerAllowedVersions(
    wsPeer,
    'react',
    '19.0.0',
  )
  assert.match(updatedPeer, /react: '18 \|\| 19'/)

  // updateWorkspacePeerOverrides leaving overrides section
  const wsOv = [
    'overrides:',
    "  'react:peer': '18'",
    'catalog:',
    '  react: 19.0.0',
  ].join('\n')
  const updatedOv = updateWorkspacePeerOverrides(wsOv, 'react', '19.0.0')
  assert.match(updatedOv, /'react:peer': '18 \|\| 19'/)
})

test('update/dep/bump-verify covers malformed JSON, dot test pattern, code-is-law fallback, and unreadable ws', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-bump-verify-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Malformed package.json + .config/repository-commands.json
  mkdirSync(path.join(tmp, '.config'), { recursive: true })
  writeFileSync(path.join(tmp, 'package.json'), '{bad-json')
  writeFileSync(path.join(tmp, '.config/repository-commands.json'), '{bad')
  assert.equal(selectVerifyCommand(tmp), undefined)

  // test script referencing repository/commands.mts test with '.' pattern
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      scripts: { test: 'node .pulk/scripts/repository/commands.mts test' },
    }),
  )
  writeFileSync(
    path.join(tmp, '.config/repository-commands.json'),
    JSON.stringify({ testPatterns: ['./*.test.mts'] }),
  )
  assert.deepEqual(selectVerifyCommand(tmp), ['pnpm', ['test']])

  // Non-runnable root test + check:code-is-law fallback + workspace dir unreadable as file
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      scripts: {
        test: 'echo "Error: no test specified"',
        'check:code-is-law': 'node check.mts',
      },
    }),
  )
  mkdirSync(path.join(tmp, 'pnpm-workspace.yaml'), { recursive: true })
  assert.deepEqual(selectVerifyCommand(tmp), [
    'pnpm',
    ['run', 'check:code-is-law'],
  ])

  // Empty scripts + empty tasks returns undefined
  rmSync(path.join(tmp, 'pnpm-workspace.yaml'), {
    recursive: true,
    force: true,
  })
  writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ scripts: {} }))
  writeFileSync(
    path.join(tmp, '.config/repository-commands.json'),
    JSON.stringify({ tasks: {} }),
  )
  assert.equal(selectVerifyCommand(tmp), undefined)
})

test('sec/check-socket-apis main covers text output for healthy and degraded endpoints with --timeout', async () => {
  const logs: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    const okCode = await runCheckSocketApisMain(
      ['--timeout', '500', '--base-url', 'https://example.test'],
      async () => new Response('ok', { status: 200 }),
    )
    assert.equal(okCode, 0)
    assert.ok(logs.some(l => l.includes('[check-socket-apis] healthy')))

    const failCode = await runCheckSocketApisMain(
      ['--timeout', '500'],
      async () => new Response('err', { status: 500 }),
    )
    assert.equal(failCode, 1)
    assert.ok(logs.some(l => l.includes('FAIL ')))
  } finally {
    console.log = origLog
  }
})

test('pulk/adopted-hooks covers .git/config missing [core], absolute hooksPath, and .git-hooks fallback', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-hooks-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, '.git'), { recursive: true })
  mkdirSync(path.join(tmp, '.git-hooks'), { recursive: true })
  writeFileSync(path.join(tmp, '.git/config'), '[remote "origin"]\n  url = x\n')
  writeFileSync(path.join(tmp, '.git-hooks/pre-commit'), '#!/bin/sh\nexit 0\n')

  const res = inspectAdoptedPreCommitHook({
    name: 'demo',
    dirName: 'demo',
    dir: tmp,
  })
  assert.equal(res.inspection.hookPath, '.git-hooks/pre-commit')

  writeFileSync(
    path.join(tmp, '.git/config'),
    '[core]\n  hooksPath = /abs/hooks\n',
  )
  const res2 = inspectAdoptedPreCommitHook({
    name: 'demo',
    dirName: 'demo',
    dir: tmp,
  })
  assert.equal(res2.inspection.hookPath, '.git-hooks/pre-commit')
})

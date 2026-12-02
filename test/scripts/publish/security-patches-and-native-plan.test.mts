import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import { assertUnpackedSecurityPatches } from '../../../scripts/publish/check-security-patches-artifact.mts'
import {
  buildPublishPlan,
  main as runNativePackagesMain,
} from '../../../scripts/publish/native-packages.mts'

test('assertUnpackedSecurityPatches validates every rejection branch and passes valid patch packs', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-sec-patches-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Missing package record returns early
  assert.doesNotThrow(() => assertUnpackedSecurityPatches(tmp, []))

  const baseEntries = ['package/package.json', 'package/patches/config.yaml']
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        {
          name: '@pulk/security-patches',
          entries: ['package/pnpm-workspace.yaml', ...baseEntries],
        },
      ]),
    /must not ship pnpm-workspace\.yaml/,
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        { name: '@pulk/security-patches', entries: ['package/package.json'] },
      ]),
    /missing patches\/config\.yaml/,
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        {
          name: '@pulk/security-patches',
          entries: [...baseEntries, 'package/install.mjs'],
        },
      ]),
    /must be static-only/,
  )

  const pkgDir = path.join(tmp, '@pulk/security-patches')
  mkdirSync(path.join(pkgDir, 'patches'), { recursive: true })
  writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/security-patches',
      pnpm: { config: './bad.yaml' },
    }),
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        { name: '@pulk/security-patches', entries: baseEntries },
      ]),
    /must declare pnpm\.config/,
  )

  writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/security-patches',
      pnpm: { config: './patches/config.yaml' },
    }),
  )

  // Invalid pnpm-workspace YAML rule (top-level patchedDependencies map without rules)
  writeFileSync(
    path.join(pkgDir, 'patches/config.yaml'),
    'patchedDependencies:\n  foo@1.0.0: foo.patch\n',
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        { name: '@pulk/security-patches', entries: baseEntries },
      ]),
    /failed validation/,
  )

  // Missing unused: ignore
  writeFileSync(
    path.join(pkgDir, 'patches/config.yaml'),
    "patchedDependencies:\n  rules:\n    'foo@1.0.0':\n      path: ./foo.patch\n",
  )
  writeFileSync(
    path.join(pkgDir, 'patches/foo.patch'),
    'diff --git a/index.js b/index.js\n--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n-old\n+new\n',
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        {
          name: '@pulk/security-patches',
          entries: [...baseEntries, 'package/patches/foo.patch'],
        },
      ]),
    /unused: ignore/,
  )

  // Zero rules entries
  writeFileSync(
    path.join(pkgDir, 'patches/config.yaml'),
    'patchedDependencies:\n  unused: ignore\n  rules: {}\n',
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        { name: '@pulk/security-patches', entries: baseEntries },
      ]),
    /zero patchedDependencies\.rules/,
  )

  // Missing declared patch in tarball entries
  writeFileSync(
    path.join(pkgDir, 'patches/config.yaml'),
    "patchedDependencies:\n  unused: ignore\n  rules:\n    'foo@1.0.0':\n      path: ./foo.patch\n",
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        { name: '@pulk/security-patches', entries: baseEntries },
      ]),
    /missing declared patch/,
  )

  // Missing patch file on disk triggers declViolations
  rmSync(path.join(pkgDir, 'patches/foo.patch'))
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        {
          name: '@pulk/security-patches',
          entries: [...baseEntries, 'package/patches/foo.patch'],
        },
      ]),
    /patch declarations failed validation/,
  )

  // Patch hygiene failure (e.g. unresolved merge conflict marker in diff)
  writeFileSync(
    path.join(pkgDir, 'patches/foo.patch'),
    'diff --git a/index.js b/index.js\n--- a/index.js\n+++ b/index.js\n@@ -1 +1 @@\n<<<<<<< HEAD\n-old\n+new\n',
  )
  assert.throws(
    () =>
      assertUnpackedSecurityPatches(tmp, [
        {
          name: '@pulk/security-patches',
          entries: [...baseEntries, 'package/patches/foo.patch'],
        },
      ]),
    /failed hygiene check/,
  )
})

test('native-packages buildPublishPlan detects cycles and main supports --plan and custom --input/--out', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-native-plan-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, 'packages/a'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/b'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/guard'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/check'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/empty-dir'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({ name: '@pulk/cli', version: '0.1.0' }),
  )
  writeFileSync(
    path.join(tmp, 'packages/guard/package.json'),
    JSON.stringify({ name: '@pulk/guard', version: '0.1.0' }),
  )
  writeFileSync(
    path.join(tmp, 'packages/check/package.json'),
    JSON.stringify({ name: '@pulk/check', version: '0.1.0' }),
  )
  writeFileSync(
    path.join(tmp, 'packages/a/package.json'),
    JSON.stringify({
      name: '@pulk/a',
      version: '0.1.0',
      dependencies: { '@pulk/b': 'workspace:*' },
    }),
  )
  writeFileSync(
    path.join(tmp, 'packages/b/package.json'),
    JSON.stringify({
      name: '@pulk/b',
      version: '0.1.0',
      dependencies: { '@pulk/a': 'workspace:*' },
    }),
  )
  assert.throws(
    () => buildPublishPlan(tmp),
    /Cyclic workspace dependency detected/,
  )

  const origArgv = process.argv
  const origLog = console.log
  console.log = () => {}
  try {
    process.argv = ['node', 'scripts/publish/native-packages.mts', '--plan']
    assert.equal(runNativePackagesMain(), 0)

    const inDir = path.join(tmp, 'in')
    const outDir = path.join(tmp, 'out')
    mkdirSync(inDir, { recursive: true })
    process.argv = [
      'node',
      'scripts/publish/native-packages.mts',
      `--input=${inDir}`,
      `--out=${outDir}`,
    ]
    assert.equal(runNativePackagesMain(), 0)
  } finally {
    process.argv = origArgv
    console.log = origLog
  }
})

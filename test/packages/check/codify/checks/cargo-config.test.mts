import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  checkCargoConfig,
  checkCargoTomlText,
  runCheckCargoConfigCli,
} from '../../../../../packages/check/codify/checks/cargo-config.mts'

test('checkCargoTomlText catches wildcard versions, plaintext HTTP, and unpinned git deps', () => {
  const clean = [
    '[package]',
    'name = "demo"',
    '[dependencies]',
    'serde = "1.0.210"',
    'pinned = { git = "https://github.com/example/crate.git", rev = "abc1234" }',
    '[profile.dev]',
    'trim-paths = "none"',
    '[profile.release]',
    'opt-level = 3',
    'trim-paths = "object" # scrub binaries while keeping diagnostics clickable',
  ].join('\n')
  assert.deepEqual(checkCargoTomlText('Cargo.toml', clean), [])

  const bad = [
    '[dependencies]',
    'wild = "*"',
    'plain = { git = "http://example.com/crate.git" }',
  ].join('\n')
  assert.deepEqual(
    checkCargoTomlText('Cargo.toml', bad).map(v => v.rule),
    ['cargo-wildcard-version', 'cargo-plaintext-url', 'cargo-unpinned-git-dep'],
  )
})

test('checkCargoTomlText enforces Rust 1.101+ trim-paths = "object" on release profiles and exempts fuzz manifests', () => {
  const allTrim = [
    '[profile.release]',
    'opt-level = 3',
    'trim-paths = "all"',
  ].join('\n')
  assert.deepEqual(
    checkCargoTomlText('Cargo.toml', allTrim).map(v => v.rule),
    ['cargo-trim-paths-all'],
  )

  const missingReleaseTrim = ['[profile.release]', 'opt-level = 3'].join('\n')
  assert.deepEqual(
    checkCargoTomlText('Cargo.toml', missingReleaseTrim).map(v => v.rule),
    ['cargo-missing-release-trim-paths'],
  )

  const devObjectAndInvalid = [
    '[profile.dev]',
    'trim-paths = "object"',
    '[profile.bench]',
    'trim-paths = "bogus"',
  ].join('\n')
  assert.deepEqual(
    checkCargoTomlText('Cargo.toml', devObjectAndInvalid).map(v => v.rule),
    ['cargo-invalid-trim-paths', 'cargo-invalid-trim-paths'],
  )

  assert.deepEqual(
    checkCargoTomlText('fuzz/Cargo.toml', missingReleaseTrim),
    [],
  )
  assert.deepEqual(
    checkCargoTomlText(
      'crates/my-fuzz/Cargo.toml',
      '[package.metadata]\ncargo-fuzz = true\n[profile.release]\ndebug = 1\n',
    ),
    [],
  )
})

test('checkCargoConfig discovers nested Cargo.toml manifests and verifies live Pulk repo', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-cargo-'))
  try {
    assert.equal(checkCargoConfig(root).checkedFiles, 0)
    assert.equal(runCheckCargoConfigCli([], root), 0)
    assert.equal(runCheckCargoConfigCli(['--json'], root), 0)

    mkdirSync(path.join(root, 'packages/demo'), { recursive: true })
    writeFileSync(
      path.join(root, 'packages/demo/Cargo.toml'),
      '[dependencies]\nfoo = "*"\n',
    )
    assert.equal(runCheckCargoConfigCli([], root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/cargo-config.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  const live = checkCargoConfig()
  assert.equal(live.ok, true)
  assert.ok(live.checkedFiles >= 5)
})

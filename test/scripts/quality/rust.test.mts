import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  DEFAULT_RUST_MANIFESTS,
  discoverRustManifests,
  planRustSteps,
  runRustQuality,
  scriptMeta,
} from '../../../scripts/quality/rust.mts'

test('scripts/quality/rust.mts exports complete ScriptMeta with replaces and recipes', () => {
  assert.ok(scriptMeta.describe)
  assert.ok(scriptMeta.help)
  assert.equal(scriptMeta.json, 'native')
  assert.equal(scriptMeta.mutates, false)
  assert.ok(scriptMeta.replaces?.includes('cargo fmt*'))
  assert.ok(scriptMeta.replaces?.includes('cargo clippy*'))
  assert.ok(scriptMeta.replaces?.includes('cargo test*'))
  assert.ok((scriptMeta.recipes?.length ?? 0) >= 4)
})

test('discoverRustManifests finds existing manifests and respects explicit --manifest', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-rust-q-'))
  try {
    assert.deepEqual(discoverRustManifests(root), [])
    assert.deepEqual(discoverRustManifests(root, 'custom/Cargo.toml'), [
      'custom/Cargo.toml',
    ])
    const first = DEFAULT_RUST_MANIFESTS[0]
    mkdirSync(path.dirname(path.join(root, first)), { recursive: true })
    writeFileSync(path.join(root, first), '[package]\nname = "a"\n')
    assert.deepEqual(discoverRustManifests(root), [first])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('planRustSteps plans default check, individual modes, and release build', () => {
  const defaultSteps = planRustSteps({
    manifests: ['packages/guard/Cargo.toml'],
    fmt: false,
    clippy: false,
    test: false,
    build: false,
    check: false,
    release: false,
  })
  assert.deepEqual(
    defaultSteps.map(s => s.kind),
    ['fmt-check', 'clippy', 'test'],
  )

  const fmtBuildSteps = planRustSteps({
    manifests: ['packages/guard/Cargo.toml'],
    fmt: true,
    clippy: false,
    test: false,
    build: true,
    check: false,
    release: true,
  })
  assert.deepEqual(
    fmtBuildSteps.map(s => s.kind),
    ['fmt', 'build'],
  )
  assert.ok(fmtBuildSteps[1]!.args.includes('--release'))
})

test('runRustQuality covers dry-run, empty manifests, execution success, and failure propagation', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-rust-run-'))
  const origLog = console.log
  const origErr = console.error
  const logs: string[] = []
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '))
  console.error = () => {}
  try {
    assert.equal(runRustQuality([], root), 1)
    assert.equal(runRustQuality(['--json'], root), 1)

    mkdirSync(path.join(root, 'packages/guard'), { recursive: true })
    writeFileSync(path.join(root, 'packages/guard/Cargo.toml'), '[package]\n')

    logs.length = 0
    assert.equal(runRustQuality(['--check', '--dry-run', '--json'], root), 0)
    const dryJson = JSON.parse(logs.join('\n')) as {
      ok: boolean
      dryRun: boolean
      steps: unknown[]
    }
    assert.equal(dryJson.ok, true)
    assert.equal(dryJson.dryRun, true)
    assert.equal(dryJson.steps.length, 3)

    assert.equal(runRustQuality(['--fmt', '--dry-run'], root), 0)

    const invoked: string[][] = []
    const okSpawn = ((_cmd: string, args: readonly string[]) => {
      invoked.push([...args])
      return { status: 0, stdout: '', stderr: '' }
    }) as unknown as Parameters<typeof runRustQuality>[2]

    logs.length = 0
    assert.equal(
      runRustQuality(
        [
          '--clippy',
          '--test',
          '--build',
          '--manifest',
          'packages/guard/Cargo.toml',
          '--json',
        ],
        root,
        okSpawn,
      ),
      0,
    )
    assert.equal(invoked.length, 3)
    assert.equal(JSON.parse(logs.join('\n')).ok, true)

    assert.equal(runRustQuality(['--fmt'], root, okSpawn), 0)

    const failSpawn = (() => ({
      status: 101,
      stdout: '',
      stderr: 'clippy error',
    })) as unknown as Parameters<typeof runRustQuality>[2]
    logs.length = 0
    assert.equal(runRustQuality(['--clippy', '--json'], root, failSpawn), 101)
    const failJson = JSON.parse(logs.join('\n')) as {
      ok: boolean
      results: Array<{ stderr?: string }>
    }
    assert.equal(failJson.ok, false)
    assert.equal(failJson.results[0]?.stderr, 'clippy error')
    assert.equal(runRustQuality(['--clippy'], root, failSpawn), 101)

    const missingCargoSpawn = (() => ({
      status: null,
      error: new Error('ENOENT cargo'),
      stdout: '',
      stderr: '',
    })) as unknown as Parameters<typeof runRustQuality>[2]
    logs.length = 0
    assert.equal(
      runRustQuality(['--test', '--json'], root, missingCargoSpawn),
      1,
    )
    const errJson = JSON.parse(logs.join('\n')) as {
      ok: boolean
      results: Array<{ error?: string }>
    }
    assert.equal(errJson.results[0]?.error, 'ENOENT cargo')
    assert.equal(runRustQuality(['--test'], root, missingCargoSpawn), 1)
  } finally {
    console.log = origLog
    console.error = origErr
    rmSync(root, { recursive: true, force: true })
  }
})

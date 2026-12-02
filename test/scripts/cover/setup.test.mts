import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import test from 'node:test'
import {
  buildSetupCoverageArgv,
  runSetupCoverage,
  SCRIPT_META,
} from '../../../scripts/cover/setup.mts'

test('buildSetupCoverageArgv includes ffi, 99% line floor, setup/wizard includes, strips --dry-run/--json, and places forwarded flags before test files', () => {
  const argv = buildSetupCoverageArgv(99, [
    '--dry-run',
    '--json',
    '--test-name-pattern=wizard',
  ])
  assert.ok(argv.includes('--experimental-ffi'))
  assert.ok(argv.includes('--experimental-test-coverage'))
  assert.ok(argv.includes('--test-coverage-lines=99'))
  assert.ok(argv.includes('--test-coverage-include=scripts/setup/**'))
  assert.ok(argv.includes('--test-coverage-include=.pulk/scripts/setup/**'))
  assert.ok(argv.includes('--test-coverage-include=src/pulk/wizard/**'))
  assert.ok(argv.includes('--test-name-pattern=wizard'))
  assert.ok(!argv.includes('--dry-run'))
  assert.ok(!argv.includes('--json'))
  const testFlagIndex = argv.indexOf('--test')
  const patternIndex = argv.indexOf('--test-name-pattern=wizard')
  const firstTestFileIndex = argv.findIndex(arg => arg.endsWith('.test.mts'))
  assert.ok(testFlagIndex >= 0)
  assert.ok(patternIndex > testFlagIndex)
  assert.ok(firstTestFileIndex > patternIndex)
  assert.equal(SCRIPT_META.mutates, false)
  assert.equal(SCRIPT_META.json, 'native')
  assert.match(SCRIPT_META.help, /--dry-run/)
})

test('runSetupCoverage supports --dry-run (text and json) without spawning node-pty tests', () => {
  let spawnCalls = 0
  const fakeSpawn = (() => {
    spawnCalls += 1
    return { status: 0 }
  }) as unknown as typeof spawnSync
  const logs: string[] = []
  const origLog = console.log
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  try {
    assert.equal(
      runSetupCoverage(99, { args: ['--dry-run'], spawn: fakeSpawn }),
      0,
    )
    assert.match(logs[0] ?? '', /^node --experimental-ffi /)

    assert.equal(
      runSetupCoverage(99, { args: ['--dry-run', '--json'], spawn: fakeSpawn }),
      0,
    )
    const parsed = JSON.parse(logs[1] ?? '') as {
      ok: boolean
      lane: string
      dryRun: boolean
      command: string
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.lane, 'cover:setup')
    assert.equal(parsed.dryRun, true)
    assert.match(parsed.command, /^node --experimental-ffi /)

    assert.equal(runSetupCoverage(99, { dryRun: true, spawn: fakeSpawn }), 0)
    assert.equal(spawnCalls, 0)
  } finally {
    console.log = origLog
  }
})

test('runSetupCoverage forwards spawn exit code, routes stdout to stderr in --json mode, and emits structured JSON', () => {
  const calls: Array<{
    cmd: string
    args: readonly string[]
    stdio: unknown
  }> = []
  const fakeSpawn = ((
    cmd: string,
    args: readonly string[],
    opts: { stdio?: unknown },
  ) => {
    calls.push({ cmd, args, stdio: opts.stdio })
    return { status: calls.length === 1 ? 0 : null }
  }) as unknown as typeof spawnSync
  const logs: string[] = []
  const origLog = console.log
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  try {
    assert.equal(runSetupCoverage(99, { spawn: fakeSpawn }), 0)
    assert.equal(calls[0]?.stdio, 'inherit')
    assert.equal(logs.length, 0)

    assert.equal(
      runSetupCoverage(99, { args: ['--json'], spawn: fakeSpawn }),
      1,
    )
    assert.deepEqual(calls[1]?.stdio, ['inherit', 2, 2])
    assert.deepEqual(JSON.parse(logs[0] ?? ''), {
      ok: false,
      lane: 'cover:setup',
      exitCode: 1,
    })
  } finally {
    console.log = origLog
  }
})

test('node scripts/cover/setup.mts --dry-run --json exits 0 without running wizard suite', () => {
  const res = spawnSync(
    process.execPath,
    ['scripts/cover/setup.mts', '--dry-run', '--json'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr)
  const payload = JSON.parse(res.stdout) as {
    ok: boolean
    lane: string
    dryRun: boolean
    command: string
  }
  assert.equal(payload.ok, true)
  assert.equal(payload.lane, 'cover:setup')
  assert.equal(payload.dryRun, true)
  assert.match(payload.command, /^node --experimental-ffi /)

  const textRes = spawnSync(
    process.execPath,
    ['scripts/cover/setup.mts', '--dry-run'],
    { encoding: 'utf8' },
  )
  assert.equal(textRes.status, 0, textRes.stderr)
  assert.match(textRes.stdout, /^node --experimental-ffi /)
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import { MIN_COVERAGE_PCT } from '../../../scripts/cover/badges.mts'
import {
  COVER_GATE_LANES,
  main as runGateMain,
  runCoverGate,
  runCoverGateAsync,
  SCRIPT_META,
} from '../../../scripts/cover/gate.mts'

function fakeSpawnResult(
  status: number | null,
  stdout: string,
  error?: Error,
): ReturnType<typeof spawnSync> {
  return {
    pid: 1,
    output: [null, stdout, ''],
    stdout,
    stderr: '',
    status,
    signal: null,
    ...(error ? { error } : {}),
  } as unknown as ReturnType<typeof spawnSync>
}

test('COVER_GATE_LANES covers all 11 Node coverage lanes and badges check', () => {
  assert.deepEqual(
    COVER_GATE_LANES.map(lane => lane.name),
    [
      'audit',
      'bin',
      'domains',
      'hooks',
      'inlinables',
      'oxlint-plugins',
      'prim',
      'rolldown-plugins',
      'scanners',
      'scripts-floor',
      'setup',
      'badges',
    ],
  )
  assert.deepEqual(COVER_GATE_LANES.at(-1)?.args, ['--check'])
  assert.equal(SCRIPT_META.mutates, false)
  assert.equal(SCRIPT_META.json, 'native')
  assert.equal(MIN_COVERAGE_PCT, 99)
})

test('runCoverGate supports dryRun without spawning subprocesses', () => {
  let called = 0
  const report = runCoverGate({
    dryRun: true,
    spawn: (() => {
      called += 1
      return fakeSpawnResult(0, '')
    }) as unknown as typeof spawnSync,
  })
  assert.equal(called, 0)
  assert.equal(report.ok, true)
  assert.equal(report.minCoveragePct, 99)
  assert.equal(report.results.length, COVER_GATE_LANES.length)
  assert.ok(report.results.every(r => r.planned === true && r.ok))
})

test('runCoverGate passes when all lanes exit 0 and report >= 99% line coverage', () => {
  const report = runCoverGate({
    repoRoot: process.cwd(),
    spawn: (() =>
      fakeSpawnResult(
        0,
        'ℹ all files | 100.00 | 98.00 | 100.00 |\n',
      )) as unknown as typeof spawnSync,
  })
  assert.equal(report.ok, true)
  assert.ok(report.results.every(r => r.ok && r.pct === 100))
})

test('runCoverGate flags lanes below 99% or with non-zero exit status', () => {
  const report = runCoverGate({
    repoRoot: process.cwd(),
    spawn: ((_cmd: string, args: readonly string[]) => {
      const script = args[0] ?? ''
      if (script.endsWith('domains.mts')) {
        return fakeSpawnResult(0, 'ℹ all files |  98.50 | 95.00 | 100.00 |\n')
      }
      if (script.endsWith('hooks.mts')) {
        return fakeSpawnResult(1, 'ℹ all files |  97.10 | 95.00 | 100.00 |\n')
      }
      if (script.endsWith('badges.mts')) {
        return fakeSpawnResult(null, '', new Error('spawn badges ENOENT'))
      }
      return fakeSpawnResult(0, 'ℹ all files |  99.90 | 98.00 | 100.00 |\n')
    }) as unknown as typeof spawnSync,
  })
  assert.equal(report.ok, false)
  const domains = report.results.find(r => r.name === 'domains')
  assert.equal(domains?.ok, false)
  assert.equal(domains?.pct, 98.5)
  assert.match(domains?.detail ?? '', /below 99%/)

  const hooks = report.results.find(r => r.name === 'hooks')
  assert.equal(hooks?.ok, false)
  assert.equal(hooks?.status, 1)
  assert.match(hooks?.output ?? '', /97\.10/)

  const badges = report.results.find(r => r.name === 'badges')
  assert.equal(badges?.ok, false)
  assert.match(badges?.detail ?? '', /spawn badges ENOENT/)
})

test('runCoverGateAsync runs focused lanes in phase 1 with bounded concurrency, exclusive lanes sequentially in phase 2, and preserves lane order', async () => {
  let inFlight = 0
  let maxInFlightFocused = 0
  let completedFocused = 0
  const exclusiveNames = new Set(['scripts-floor', 'badges'])
  const exclusiveInFlightOnStart = new Map<string, number>()
  const exclusiveCompletedFocusedOnStart = new Map<string, number>()
  const focusedCount = COVER_GATE_LANES.filter(
    l => !exclusiveNames.has(l.name),
  ).length
  const started: string[] = []
  const report = await runCoverGateAsync({
    repoRoot: process.cwd(),
    concurrency: 3,
    runner: async (_cmd, args) => {
      const script = args[0] ?? ''
      const isBadges = script.endsWith('badges.mts')
      const isScriptsFloor = script.endsWith('scripts-floor.mts')
      const isExclusive = isBadges || isScriptsFloor
      inFlight += 1
      if (isExclusive) {
        exclusiveInFlightOnStart.set(script, inFlight)
        exclusiveCompletedFocusedOnStart.set(script, completedFocused)
      } else {
        maxInFlightFocused = Math.max(maxInFlightFocused, inFlight)
      }
      started.push(script)
      await new Promise(resolve => setTimeout(resolve, 10))
      inFlight -= 1
      if (!isExclusive) {
        completedFocused += 1
      }
      return {
        status: 0,
        stdout: isBadges
          ? '@pulk/cli: current (100.00%)\n'
          : 'ℹ all files | 100.00 | 98.00 | 100.00 |\n',
        stderr: '',
      }
    },
  })
  assert.equal(report.ok, true)
  assert.ok(maxInFlightFocused >= 2 && maxInFlightFocused <= 3)
  assert.equal(
    exclusiveInFlightOnStart.get('scripts/cover/scripts-floor.mts'),
    1,
  )
  assert.equal(exclusiveInFlightOnStart.get('scripts/cover/badges.mts'), 1)
  assert.equal(
    exclusiveCompletedFocusedOnStart.get('scripts/cover/scripts-floor.mts'),
    focusedCount,
  )
  assert.equal(
    exclusiveCompletedFocusedOnStart.get('scripts/cover/badges.mts'),
    focusedCount,
  )
  // Heavy focused lanes start first in phase 1 (eliminating a late `setup` tail)
  // while `scripts-floor` and `badges` run sequentially in phase 2, preserving
  // COVER_GATE_LANES order.
  assert.deepEqual(started.slice(0, 4), [
    'scripts/cover/setup.mts',
    'scripts/cover/hooks.mts',
    'scripts/cover/oxlint-plugins.mts',
    'scripts/cover/audit.mts',
  ])
  assert.deepEqual(started.slice(-2), [
    'scripts/cover/scripts-floor.mts',
    'scripts/cover/badges.mts',
  ])
  assert.deepEqual(
    report.results.map(r => r.name),
    COVER_GATE_LANES.map(l => l.name),
  )

  const dryReport = await runCoverGateAsync({ dryRun: true })
  assert.equal(dryReport.ok, true)
  assert.ok(dryReport.results.every(r => r.planned === true))
})

test('runCoverGateAsync still runs badges in phase 2 and reports failure when a phase 1 lane fails', async () => {
  const ran: string[] = []
  const report = await runCoverGateAsync({
    repoRoot: process.cwd(),
    concurrency: 2,
    runner: async (_cmd, args) => {
      const script = args[0] ?? ''
      ran.push(script)
      if (script.endsWith('hooks.mts')) {
        return {
          status: 1,
          stdout: 'ℹ all files |  95.00 | 95.00 | 100.00 |\n',
          stderr: '',
        }
      }
      return {
        status: 0,
        stdout: script.endsWith('badges.mts')
          ? '@pulk/cli: current (100.00%)\n'
          : 'ℹ all files | 100.00 | 98.00 | 100.00 |\n',
        stderr: '',
      }
    },
  })
  assert.equal(report.ok, false)
  assert.equal(ran.at(-1), 'scripts/cover/badges.mts')
  assert.equal(report.results.find(r => r.name === 'hooks')?.ok, false)
  assert.equal(report.results.find(r => r.name === 'badges')?.ok, true)
})

test('node scripts/cover/gate.mts --dry-run supports both JSON and text output', () => {
  const res = spawnSync(
    process.execPath,
    ['scripts/cover/gate.mts', '--dry-run', '--json'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr)
  const report = JSON.parse(res.stdout) as {
    ok: boolean
    minCoveragePct: number
    results: Array<{ name: string; planned?: boolean }>
  }
  assert.equal(report.ok, true)
  assert.equal(report.minCoveragePct, 99)
  assert.deepEqual(
    report.results.map(r => r.name),
    COVER_GATE_LANES.map(l => l.name),
  )
  assert.ok(report.results.every(r => r.planned === true))

  const textRes = spawnSync(
    process.execPath,
    ['scripts/cover/gate.mts', '--dry-run'],
    { encoding: 'utf8' },
  )
  assert.equal(textRes.status, 0, textRes.stderr)
  assert.match(textRes.stdout, /^audit: PASS \[planned\]/m)
  assert.match(textRes.stdout, /^badges: PASS \[planned\]$/m)
})

test('main renders text summary, prints failing lane output to stderr, and returns exit code 1', async () => {
  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origError = console.error
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  console.error = (...args: unknown[]) => {
    errs.push(args.map(String).join(' '))
  }
  try {
    const code = await runGateMain({
      argv: [],
      repoRoot: process.cwd(),
      concurrency: 2,
      runner: async (_cmd, args) => {
        const script = args[0] ?? ''
        if (script.endsWith('domains.mts')) {
          return {
            status: 1,
            stdout: 'ℹ all files |  95.00 | 90.00 | 100.00 |\n',
            stderr: 'domains lane failed\n',
          }
        }
        return {
          status: 0,
          stdout: script.endsWith('badges.mts')
            ? '@pulk/cli: current (100.00%)\n'
            : 'ℹ all files | 100.00 | 98.00 | 100.00 |\n',
          stderr: '',
        }
      },
    })
    assert.equal(code, 1)
    assert.ok(
      logs.some(line =>
        line.startsWith('domains: FAIL (95.00%) — line coverage'),
      ),
    )
    assert.ok(logs.some(line => line === 'badges: PASS'))
    assert.ok(errs.some(line => line.includes('domains lane failed')))
  } finally {
    console.log = origLog
    console.error = origError
  }
})

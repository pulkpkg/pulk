import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildRefreshGuardPlan,
  refreshLocalGuard,
  scriptMeta,
} from '../../../scripts/setup/refresh-local-guard.mts'

test('scripts/setup/refresh-local-guard.mts exports valid ScriptMeta', () => {
  assert.ok(scriptMeta.describe)
  assert.ok(scriptMeta.help)
  assert.equal(scriptMeta.json, 'native')
  assert.equal(scriptMeta.mutates, true)
  assert.ok(scriptMeta.replaces?.includes('pg reshim'))
  assert.ok((scriptMeta.recipes?.length ?? 0) >= 2)
})

test('buildRefreshGuardPlan resolves unix, win32, and CARGO_TARGET_DIR paths cleanly', () => {
  const unixPlan = buildRefreshGuardPlan({
    rootDir: '/repo',
    homeDir: '/home/u',
    platform: 'darwin',
    env: {},
  })
  assert.equal(unixPlan.binDir, '/home/u/.pulk/pg/bin')
  assert.equal(unixPlan.shimsDir, '/home/u/.pulk/pg/shims')
  assert.equal(unixPlan.guardHomeDir, '/home/u/.pulk/guard')
  assert.equal(unixPlan.guardDest, '/home/u/.pulk/pg/bin/pulk-guard')
  assert.equal(unixPlan.pgDest, '/home/u/.pulk/pg/bin/pg')
  assert.equal(unixPlan.legacyFiles.length, 2)

  const winPlan = buildRefreshGuardPlan({
    rootDir: '/repo',
    prefixDir: '/custom',
    platform: 'win32',
    skipBuild: true,
    env: { CARGO_TARGET_DIR: '/shared/target' },
  })
  assert.ok(winPlan.guardDest.endsWith('pulk-guard.exe'))
  assert.ok(winPlan.pgDest.endsWith('pg.exe'))
  assert.equal(winPlan.guardSource, '/shared/target/release/pulk-guard.exe')
  assert.equal(winPlan.pgSource, '/shared/target/release/pg.exe')
  assert.equal(winPlan.skipBuild, true)
})

test('refreshLocalGuard covers dry-run, build+install+legacy cleanup+reshim, stop-before-install, PULK_GUARD_HOME, and failure modes', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-refresh-guard-'))
  const repo = path.join(tmp, 'repo')
  const home = path.join(tmp, 'home')
  const origLog = console.log
  const origErr = console.error
  const logs: string[] = []
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '))
  console.error = () => {}
  try {
    // Dry run JSON + text
    assert.equal(
      refreshLocalGuard(['--dry-run', '--json'], {
        rootDir: repo,
        homeDir: home,
        env: {},
      }),
      0,
    )
    assert.equal(JSON.parse(logs.join('\n')).dryRun, true)
    assert.equal(
      refreshLocalGuard(['--dry-run', '--skip-build'], {
        rootDir: repo,
        homeDir: home,
        env: {},
      }),
      0,
    )

    // Missing built binaries with --skip-build
    assert.equal(
      refreshLocalGuard(['--skip-build', '--json'], {
        rootDir: repo,
        homeDir: home,
        env: {},
      }),
      1,
    )
    assert.equal(
      refreshLocalGuard(['--skip-build'], {
        rootDir: repo,
        homeDir: home,
        env: {},
      }),
      1,
    )

    // Build failure
    const failBuild = (() => ({
      status: 2,
      stdout: '',
      stderr: 'compile failed',
    })) as unknown as NonNullable<
      Parameters<typeof refreshLocalGuard>[1]
    >['spawnFn']
    assert.equal(
      refreshLocalGuard(['--json'], {
        rootDir: repo,
        homeDir: home,
        env: {},
        spawnFn: failBuild,
      }),
      2,
    )
    assert.equal(
      refreshLocalGuard([], {
        rootDir: repo,
        homeDir: home,
        env: {},
        spawnFn: failBuild,
      }),
      2,
    )

    // Create fake release binaries, pre-existing installed pg, and legacy remnants
    const plan = buildRefreshGuardPlan({
      rootDir: repo,
      homeDir: home,
      env: {},
    })
    mkdirSync(path.dirname(plan.guardSource), { recursive: true })
    mkdirSync(path.dirname(plan.pgSource), { recursive: true })
    mkdirSync(path.dirname(plan.pgDest), { recursive: true })
    mkdirSync(path.dirname(plan.legacyFiles[0]!), { recursive: true })
    writeFileSync(plan.guardSource, 'guard-bin-v2')
    writeFileSync(plan.pgSource, 'pg-bin-v2')
    writeFileSync(plan.pgDest, 'pg-bin-v1')
    writeFileSync(plan.legacyFiles[0]!, 'old-guard')

    const events: string[] = []
    const cargoCwds: string[] = []
    let capturedGuardHome: string | undefined
    const okSpawn = ((
      cmd: string,
      args: readonly string[],
      opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
    ) => {
      if (cmd === 'cargo' && opts?.cwd) {
        cargoCwds.push(opts.cwd)
      }
      if (args[0] === 'stop') {
        // Verify stop runs BEFORE atomic overwrite of pgDest
        assert.equal(readFileSync(plan.pgDest, 'utf8'), 'pg-bin-v1')
        capturedGuardHome = opts?.env?.['PULK_GUARD_HOME']
      }
      if (args[0] === 'reshim') {
        // Verify reshim runs AFTER atomic install of v2
        assert.equal(readFileSync(plan.pgDest, 'utf8'), 'pg-bin-v2')
        assert.equal(opts?.env?.['PULK_GUARD_HOME'], plan.guardHomeDir)
      }
      events.push(`${path.basename(cmd)} ${args.join(' ')}`)
      return { status: 0, stdout: '', stderr: '' }
    }) as unknown as NonNullable<
      Parameters<typeof refreshLocalGuard>[1]
    >['spawnFn']

    logs.length = 0
    assert.equal(
      refreshLocalGuard(['--json'], {
        rootDir: repo,
        homeDir: home,
        env: {},
        spawnFn: okSpawn,
      }),
      0,
    )
    const out = JSON.parse(logs.join('\n')) as {
      ok: boolean
      installed: string[]
      removedLegacy: string[]
    }
    assert.equal(out.ok, true)
    assert.deepEqual(cargoCwds, [
      path.dirname(plan.guardManifest),
      path.dirname(plan.pgManifest),
    ])
    assert.equal(readFileSync(plan.guardDest, 'utf8'), 'guard-bin-v2')
    assert.equal(readFileSync(plan.pgDest, 'utf8'), 'pg-bin-v2')
    assert.equal(existsSync(`${plan.pgDest}.tmp.${process.pid}`), false)
    assert.equal(existsSync(plan.legacyFiles[0]!), false)
    assert.equal(out.removedLegacy.length, 1)
    assert.equal(capturedGuardHome, plan.guardHomeDir)
    assert.ok(events.some(c => c.includes('pg stop --quiet')))
    assert.ok(events.some(c => c.includes('pg reshim')))

    // Text mode with --skip-build (now pgDest already has pg-bin-v2)
    const simpleOkSpawn = (() => ({
      status: 0,
      stdout: '',
      stderr: '',
    })) as unknown as NonNullable<
      Parameters<typeof refreshLocalGuard>[1]
    >['spawnFn']
    assert.equal(
      refreshLocalGuard(['--skip-build'], {
        rootDir: repo,
        homeDir: home,
        env: {},
        spawnFn: simpleOkSpawn,
      }),
      0,
    )

    // Reshim failure
    const failReshim = ((_cmd: string, args: readonly string[]) => {
      if (args[0] === 'reshim') {
        return { status: 3, stdout: '', stderr: 'reshim boom' }
      }
      return { status: 0, stdout: '', stderr: '' }
    }) as unknown as NonNullable<
      Parameters<typeof refreshLocalGuard>[1]
    >['spawnFn']
    assert.equal(
      refreshLocalGuard(['--skip-build', '--json'], {
        rootDir: repo,
        homeDir: home,
        env: {},
        spawnFn: failReshim,
      }),
      3,
    )
    assert.equal(
      refreshLocalGuard(['--skip-build'], {
        rootDir: repo,
        homeDir: home,
        env: {},
        spawnFn: failReshim,
      }),
      3,
    )
  } finally {
    console.log = origLog
    console.error = origErr
    rmSync(tmp, { recursive: true, force: true })
  }
})

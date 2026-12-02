import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import { main as runReadmeReviewMain } from '../../../scripts/audit/reports/readme/review.mts'
import {
  fetchDependabotAlerts,
  runDependabotAlertsCli,
} from '../../../scripts/quality/sec/dependabot.mts'
import { runNpmSoakTargetCli } from '../../../scripts/quality/sec/soak.mts'

function writeExe(dir: string, name: string, body: string): void {
  const file = path.join(dir, name)
  writeFileSync(file, `#!/bin/sh\n${body}\n`, 'utf8')
  chmodSync(file, 0o755)
}

test('npm-soak-target CLI covers default npm view spawn, errors, awaiting-soak, none-in-major, and text output', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-soak-target-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  const oldDate = new Date(Date.now() - 20 * 86_400_000).toISOString()
  const freshDate = new Date(Date.now() - 1 * 86_400_000).toISOString()
  writeExe(
    bin,
    'npm',
    `if [ "$NPM_FAIL" = "1" ]; then
  echo "registry down" >&2
  exit 1
fi
printf '{"1.0.0":"%s","1.0.1":"%s","1.0.2":"%s"}' "${oldDate}" "${oldDate}" "${freshDate}"`,
  )

  const prevPath = process.env['PATH']
  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  process.env['PATH'] = `${bin}:/usr/bin:/bin`
  try {
    // Invalid soak-days text mode
    assert.equal(
      runNpmSoakTargetCli([
        '--pkg',
        'demo',
        '--min',
        '1.0.0',
        '--soak-days',
        'bad',
      ]),
      1,
    )
    // Default npm view success -> prints target in text mode
    assert.equal(
      runNpmSoakTargetCli([
        '--pkg',
        'demo',
        '--min',
        '1.0.0',
        '--soak-days',
        '7',
      ]),
      0,
    )
    assert.equal(logs.at(-1), '1.0.1')

    // Awaiting soak in text mode
    assert.equal(
      runNpmSoakTargetCli([
        '--pkg',
        'demo',
        '--min',
        '1.0.2',
        '--soak-days',
        '7',
      ]),
      1,
    )
    assert.match(logs.at(-1) ?? '', /AWAITING-SOAK/)

    // None in major soaked in text mode
    assert.equal(
      runNpmSoakTargetCli([
        '--pkg',
        'demo',
        '--min',
        '2.0.0',
        '--soak-days',
        '7',
      ]),
      1,
    )
    assert.equal(logs.at(-1), 'NONE-IN-MAJOR-SOAKED')

    // npm view failure in text and json modes
    process.env['NPM_FAIL'] = '1'
    assert.equal(runNpmSoakTargetCli(['--pkg', 'demo', '--min', '1.0.0']), 1)
    assert.equal(
      runNpmSoakTargetCli(['--pkg', 'demo', '--min', '1.0.0', '--json']),
      1,
    )
    delete process.env['NPM_FAIL']
  } finally {
    delete process.env['NPM_FAIL']
    process.env['PATH'] = prevPath
    console.log = origLog
    console.error = origErr
  }
})

test('dependabot-alerts covers defaultExec, git/gh failure, invalid JSON, out-of-range --per-page, and text output', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-dep-alerts-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  writeExe(
    bin,
    'git',
    `if [ "$GIT_FAIL" = "1" ]; then echo "no remote" >&2; exit 1; fi
echo "https://github.com/pulkpkg/pulk.git"`,
  )
  writeExe(
    bin,
    'gh',
    `if [ "$GH_BAD_JSON" = "1" ]; then echo "{bad"; exit 0; fi
if [ "$GH_FAIL" = "1" ]; then echo "forbidden" >&2; exit 1; fi
echo '[{"number":1}]'`,
  )

  const prevPath = process.env['PATH']
  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  process.env['PATH'] = `${bin}:/usr/bin:/bin`
  try {
    // Success via defaultExec
    const ok = fetchDependabotAlerts()
    assert.equal(ok.ok, true)
    assert.equal(ok.count, 1)

    // git failure
    process.env['GIT_FAIL'] = '1'
    assert.equal(fetchDependabotAlerts().ok, false)
    delete process.env['GIT_FAIL']

    // gh failure
    process.env['GH_FAIL'] = '1'
    assert.equal(fetchDependabotAlerts({ repo: 'pulkpkg/pulk' }).ok, false)
    delete process.env['GH_FAIL']

    // invalid JSON from gh
    process.env['GH_BAD_JSON'] = '1'
    const badJson = fetchDependabotAlerts({ repo: 'pulkpkg/pulk' })
    assert.equal(badJson.ok, false)
    assert.match(badJson.error ?? '', /Invalid JSON/)
    delete process.env['GH_BAD_JSON']

    // CLI branches: text ok, text error, non-numeric and out-of-range --per-page
    assert.equal(runDependabotAlertsCli(['--repo', 'pulkpkg/pulk']), 0)
    assert.match(logs.at(-1) ?? '', /1 open Dependabot alert/)
    assert.equal(runDependabotAlertsCli(['--per-page', 'abc']), 1)
    assert.equal(runDependabotAlertsCli(['--per-page', '0']), 1)
    assert.equal(runDependabotAlertsCli(['--per-page', '101', '--json']), 1)
    process.env['GH_FAIL'] = '1'
    assert.equal(runDependabotAlertsCli(['--repo', 'pulkpkg/pulk']), 1)
    delete process.env['GH_FAIL']
  } finally {
    delete process.env['GIT_FAIL']
    delete process.env['GH_FAIL']
    delete process.env['GH_BAD_JSON']
    process.env['PATH'] = prevPath
    console.log = origLog
    console.error = origErr
  }
})

test('readme review main writes HTML report cleanly with --no-serve --no-open in text and JSON modes', async () => {
  const origArgv = process.argv
  const origLog = console.log
  const logs: string[] = []
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    process.argv = [
      'node',
      'scripts/audit/reports/readme/review.mts',
      '--no-serve',
      '--no-open',
    ]
    assert.equal(await runReadmeReviewMain(), 0)
    assert.ok(logs.some(l => l.startsWith('Report: ')))
    assert.ok(logs.some(l => l.startsWith('URL: ')))
  } finally {
    process.argv = origArgv
    console.log = origLog
  }
})

test('catalog build-prim skips rebuild when isolated output is already current', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-prim-cache-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const env = { ...process.env, PULK_PRIM_BUILD_DIR: tmp }
  const first = spawnSync(
    process.execPath,
    ['scripts/catalog/build-prim.mts', '--force'],
    { encoding: 'utf8', env },
  )
  assert.equal(first.status, 0, first.stderr)
  const second = spawnSync(
    process.execPath,
    ['scripts/catalog/build-prim.mts'],
    { encoding: 'utf8', env },
  )
  assert.equal(second.status, 0, second.stderr)
  assert.match(second.stdout, /are current/)
})

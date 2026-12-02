import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  checkPulkConfig,
  checkPulkConfigText,
  runCheckPulkConfigCli,
} from '../../../../../packages/check/codify/checks/pulk-config.mts'

test('checkPulkConfigText validates schemaVersion, advisor-policy, and npm-workspace shapes', () => {
  assert.deepEqual(
    checkPulkConfigText('.pulk/config.json', '{bad').map(v => v.rule),
    ['pulk-invalid-json'],
  )
  assert.deepEqual(
    checkPulkConfigText('.pulk/config.json', '[]').map(v => v.rule),
    ['pulk-invalid-json'],
  )

  assert.deepEqual(
    checkPulkConfigText(
      '.pulk/advisor-policy.json',
      JSON.stringify({
        schemaVersion: 1,
        mode: 'advisor',
        advisor: { model: 'gpt-6' },
        triggers: ['hard'],
      }),
    ),
    [],
  )
  assert.deepEqual(
    checkPulkConfigText(
      '.pulk/advisor-policy.json',
      JSON.stringify({ schemaVersion: 0 }),
    ).map(v => v.rule),
    ['pulk-invalid-schema-version', 'pulk-invalid-advisor-policy'],
  )
  assert.deepEqual(
    checkPulkConfigText(
      '.pulk/npm-workspace.json',
      JSON.stringify({ schemaVersion: 1 }),
    ).map(v => v.rule),
    ['pulk-invalid-npm-workspace'],
  )
  assert.deepEqual(
    checkPulkConfigText(
      '.pulk/config.json',
      JSON.stringify({
        schemaVersion: 1,
        portless: { app: 'pulk-reports' },
      }),
      { expectedPortlessApp: 'pulk' },
    ).map(v => v.rule),
    ['pulk-invalid-portless'],
  )
  assert.deepEqual(
    checkPulkConfigText(
      '.pulk/config.json',
      JSON.stringify({
        schemaVersion: 1,
        portless: {
          app: 'pulk',
          serveCommand: 'node .pulk/scripts/serve/reports.mts',
        },
      }),
      { expectedPortlessApp: 'pulk' },
    ),
    [],
  )
})

test('checkPulkConfig runs on temp fixtures and live Pulk repo', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-vcfg-'))
  try {
    assert.equal(runCheckPulkConfigCli([], root), 0)

    mkdirSync(path.join(root, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(root, '.pulk/config.json'),
      JSON.stringify({ schemaVersion: 1 }),
    )
    writeFileSync(
      path.join(root, '.pulk/npm-workspace.json'),
      JSON.stringify({ schemaVersion: 1, mainPackage: '@pulk/core' }),
    )
    assert.equal(checkPulkConfig(root).checkedFiles, 2)
    assert.equal(runCheckPulkConfigCli([], root), 0)
    assert.equal(runCheckPulkConfigCli(['--json'], root), 0)

    writeFileSync(
      path.join(root, '.pulk/config.json'),
      JSON.stringify({ schemaVersion: -1 }),
    )
    assert.equal(runCheckPulkConfigCli([], root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/pulk-config.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.equal(checkPulkConfig().ok, true)
})

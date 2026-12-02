import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  checkPulkCheckFileText,
  checkPulkChecks,
  runCheckPulkChecksCli,
} from '../../../../../packages/check/codify/checks/pulk-checks.mts'

test('checkPulkCheckFileText validates JSON artifacts and JS/TS helpers', () => {
  assert.deepEqual(
    checkPulkCheckFileText('.pulk/checks/a.json', '{"ok":true}\n'),
    [],
  )
  assert.deepEqual(
    checkPulkCheckFileText('.pulk/checks/a.json', '{bad').map(v => v.rule),
    ['pulk-check-invalid-json'],
  )
  assert.deepEqual(
    checkPulkCheckFileText('.pulk/checks/a.mjs', 'export const x = 1\n'),
    [],
  )
  assert.deepEqual(
    checkPulkCheckFileText('.pulk/checks/bad.mjs', 'eval("1")\r\n').map(
      v => v.rule,
    ),
    ['pulk-check-crlf', 'pulk-check-unsafe-code'],
  )
})

test('checkPulkChecks runs on temp fixtures and live Pulk repo', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-vchecks-'))
  try {
    assert.equal(runCheckPulkChecksCli([], root), 0)

    mkdirSync(path.join(root, '.pulk/checks/sub.json'), { recursive: true })
    writeFileSync(path.join(root, '.pulk/checks/notes.txt'), 'ignored\n')
    writeFileSync(path.join(root, '.pulk/checks/ok.json'), '{}\n')
    assert.equal(checkPulkChecks(root).checkedFiles, 1)
    assert.equal(runCheckPulkChecksCli([], root), 0)
    assert.equal(runCheckPulkChecksCli(['--json'], root), 0)

    writeFileSync(path.join(root, '.pulk/checks/bad.json'), '{oops')
    assert.equal(runCheckPulkChecksCli([], root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/pulk-checks.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.equal(checkPulkChecks().ok, true)
})

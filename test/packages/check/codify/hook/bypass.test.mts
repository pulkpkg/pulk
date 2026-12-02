import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { PULK_GUARD_BIN } from '../../../../../.pulk/scripts/constants/product-names.mts'
import {
  checkGuardBypass,
  checkGuardBypassText,
  runCheckGuardBypassCli,
} from '../../../../../packages/check/codify/hook/bypass.mts'

test('checkGuardBypassText validates bypass:<hostname> format and rejects duplicates/wildcards', () => {
  const clean = [
    '# bypass list',
    'bypass:gitlab.com',
    'bypass:crates.io',
  ].join('\n')
  assert.deepEqual(checkGuardBypassText(clean), {
    checkedEntries: 2,
    violations: [],
  })

  const bad = [
    'bypass:gitlab.com',
    'bypass:gitlab.com',
    'bypass:*',
    'http://gitlab.com',
  ].join('\n')
  assert.deepEqual(
    checkGuardBypassText(bad).violations.map(v => v.rule),
    ['guard-duplicate-entry', 'guard-invalid-entry', 'guard-invalid-entry'],
  )
})

test('checkGuardBypass runs on temp fixtures and live Pulk repo', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), `${PULK_GUARD_BIN}-`))
  try {
    assert.equal(checkGuardBypass(root).present, false)
    assert.equal(runCheckGuardBypassCli([], root), 0)

    mkdirSync(path.join(root, '.config'), { recursive: true })
    writeFileSync(
      path.join(root, '.config/guard-bypass-list.txt'),
      'bypass:crates.io\n',
    )
    assert.equal(runCheckGuardBypassCli([], root), 0)
    assert.equal(runCheckGuardBypassCli(['--json'], root), 0)

    writeFileSync(
      path.join(root, '.config/guard-bypass-list.txt'),
      'bypass:*.com\n',
    )
    assert.equal(runCheckGuardBypassCli([], root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/hook/bypass.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.equal(checkGuardBypass().ok, true)
})

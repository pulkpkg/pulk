import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  checkCanon,
  runCheckCanonCli,
  validateCanonText,
} from '../../../../../packages/check/codify/checks/canon.mts'

test('validateCanonText enforces valid JSON, valid statuses, and rejected opt-out invariants', () => {
  const ok = validateCanonText(
    '.pulk/canon.json',
    JSON.stringify({
      entries: [
        { id: 'feat-1', status: 'implemented' },
        { id: 'feat-2', category: 'rejected', status: 'opt-out' },
      ],
    }),
  )
  assert.equal(ok.checkedRows, 2)
  assert.deepEqual(ok.violations, [])

  const badJson = validateCanonText('.pulk/canon.json', '{oops')
  assert.equal(badJson.violations[0]?.rule, 'invalid-canon-json')

  const badRoot = validateCanonText('.pulk/canon.json', '42')
  assert.equal(badRoot.violations[0]?.rule, 'invalid-canon-json')

  assert.equal(
    validateCanonText('.pulk/canon.json', '{}').checkedRows,
    0,
  )
  assert.equal(
    validateCanonText('.pulk/canon.json', '[123]').checkedRows,
    0,
  )

  const badRows = validateCanonText(
    '.pulk/canon/api.json',
    JSON.stringify([
      { name: 'weird', status: 'maybe-someday' },
      { status: 'nope' },
      { id: 'nostatus' },
      { id: 'reintroduced', category: 'rejected', status: 'implemented' },
    ]),
  )
  assert.deepEqual(
    badRows.violations.map(v => v.rule),
    [
      'invalid-canon-status',
      'invalid-canon-status',
      'rejected-row-reintroduced',
    ],
  )
})

test('checkCanon scans .pulk/canon.json and .pulk/canon/*.json', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-canon-check-'))
  try {
    assert.equal(checkCanon(root).checkedFiles, 0)
    assert.equal(runCheckCanonCli([], root), 0)
    assert.equal(runCheckCanonCli(['--json'], root), 0)

    mkdirSync(path.join(root, '.pulk/canon'), { recursive: true })
    writeFileSync(
      path.join(root, '.pulk/canon.json'),
      JSON.stringify({ rows: [{ id: 'a', status: 'implemented' }] }),
    )
    writeFileSync(
      path.join(root, '.pulk/canon/cli.json'),
      JSON.stringify({
        entries: [{ id: 'b', category: 'rejected', status: 'implemented' }],
      }),
    )
    const bad = checkCanon(root)
    assert.equal(bad.ok, false)
    assert.equal(bad.checkedFiles, 2)
    assert.equal(bad.violations[0]?.rule, 'rejected-row-reintroduced')
    assert.equal(runCheckCanonCli([], root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/canon.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.equal(checkCanon().ok, true)
})

test('checkCanon flags drift between mirrored node-security-bot workflows', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-canon-mirror-'))
  try {
    mkdirSync(path.join(root, '.github/workflows'), { recursive: true })
    mkdirSync(path.join(root, 'packages/ship/github/workflows'), {
      recursive: true,
    })
    writeFileSync(
      path.join(root, '.github/workflows/node-security-bot.yml'),
      'name: Node Security Bot\n',
    )
    writeFileSync(
      path.join(root, 'packages/ship/github/workflows/node-security-bot.yml'),
      'name: Node Security Bot\n',
    )
    assert.equal(checkCanon(root).ok, true)

    writeFileSync(
      path.join(root, 'packages/ship/github/workflows/node-security-bot.yml'),
      'name: Drifted Workflow\n',
    )
    const drifted = checkCanon(root)
    assert.equal(drifted.ok, false)
    assert.equal(drifted.violations[0]?.rule, 'canon-mirror-drift')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

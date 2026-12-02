import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  buildConfigSchema,
  CONFIG_SCHEMA_REL,
  CONFIG_VALIDATOR_DMTS_REL,
  CONFIG_VALIDATOR_DTS_REL,
  CONFIG_VALIDATOR_REL,
  runConfigSchemaCli,
  verifyConfigSchema,
} from '../../../scripts/build/schema.mts'

test('verifyConfigSchema validates the committed Pulk config schema validator', async () => {
  const result = await verifyConfigSchema()
  assert.equal(result.ok, true, result.report)
  assert.equal(result.mode, 'verify')
  assert.equal(result.schemaFile, CONFIG_SCHEMA_REL)
  assert.equal(result.moduleFile, CONFIG_VALIDATOR_REL)
})

test('buildConfigSchema and runConfigSchemaCli cover success, ata failure, oxfmt failure, and text/json output', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-config-schema-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const binDir = path.join(tmp, 'node_modules/.bin')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(path.join(tmp, 'src/pulk'), { recursive: true })

  const ataBin = path.join(binDir, 'ata')
  const oxfmtBin = path.join(binDir, 'oxfmt')

  // Failure path: ata exits non-zero
  writeFileSync(ataBin, '#!/bin/sh\necho "ata broken" >&2\nexit 1\n')
  chmodSync(ataBin, 0o755)
  writeFileSync(oxfmtBin, '#!/bin/sh\nexit 0\n')
  chmodSync(oxfmtBin, 0o755)
  const ataFail = buildConfigSchema(tmp)
  assert.equal(ataFail.ok, false)
  assert.match(ataFail.error ?? '', /ata broken/)

  // Failure path: oxfmt exits non-zero
  writeFileSync(
    ataBin,
    `#!/bin/sh
echo "export const ok = true" > "${CONFIG_VALIDATOR_REL}"
echo "export declare const ok: boolean" > "${CONFIG_VALIDATOR_DTS_REL}"
exit 0\n`,
  )
  chmodSync(ataBin, 0o755)
  writeFileSync(oxfmtBin, '#!/bin/sh\necho "fmt broken" >&2\nexit 2\n')
  chmodSync(oxfmtBin, 0o755)
  const fmtFail = buildConfigSchema(tmp)
  assert.equal(fmtFail.ok, false)
  assert.match(fmtFail.error ?? '', /fmt broken/)

  // Success path
  writeFileSync(oxfmtBin, '#!/bin/sh\nexit 0\n')
  chmodSync(oxfmtBin, 0o755)
  const built = buildConfigSchema(tmp)
  assert.equal(built.ok, true)
  assert.doesNotMatch(
    readFileSync(path.join(tmp, CONFIG_VALIDATOR_REL), 'utf8'),
    /^\/\/ @ts-nocheck\n/u,
  )
  assert.match(
    readFileSync(path.join(tmp, CONFIG_VALIDATOR_DMTS_REL), 'utf8'),
    /export declare const ok/,
  )

  // CLI modes
  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  try {
    assert.equal(await runConfigSchemaCli([], tmp), 0)
    assert.match(logs.at(-1) ?? '', /Built config schema validator/)
    assert.equal(await runConfigSchemaCli(['--json'], tmp), 0)
    assert.equal(JSON.parse(logs.at(-1) ?? '').ok, true)
    assert.equal(await runConfigSchemaCli(['--verify']), 0)

    writeFileSync(ataBin, '#!/bin/sh\nexit 1\n')
    chmodSync(ataBin, 0o755)
    assert.equal(await runConfigSchemaCli([], tmp), 1)
    assert.match(errs.at(-1) ?? '', /ata compile failed/)
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

test('config-schema CLI supports --describe', () => {
  const desc = spawnSync(
    process.execPath,
    ['scripts/build/schema.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.match(desc.stdout, /config\.validator\.mjs/u)
})

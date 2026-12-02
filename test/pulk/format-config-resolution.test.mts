import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { pickConfig } from '../../.pulk/scripts/lint/format-scope.mts'

test('Pulk source checkout resolves its canonical root config', () => {
  assert.equal(pickConfig('oxfmtrc.json'), '.config/oxfmtrc.json')
})

test('consumer repo config overrides the Pulk config', t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'pulk-format-config-'))
  t.after(() => rmSync(cwd, { force: true, recursive: true }))
  const pulkDir = path.join(cwd, '.config', 'pulk')
  const repoDir = path.join(cwd, '.config', 'repo')
  mkdirSync(pulkDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(path.join(pulkDir, 'oxfmtrc.json'), '{}\n')
  writeFileSync(path.join(repoDir, 'oxfmtrc.json'), '{}\n')
  assert.equal(
    pickConfig('oxfmtrc.json', { cwd }),
    path.join(repoDir, 'oxfmtrc.json'),
  )
})

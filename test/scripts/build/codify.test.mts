import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import test from 'node:test'

import { runBuildCodifyCli } from '../../../scripts/build/codify.mts'

test('codify build CLI supports --describe', () => {
  const desc = spawnSync(
    process.execPath,
    ['scripts/build/codify.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.match(desc.stdout, /codify ESM bundles/u)
})

test('runBuildCodifyCli --check succeeds when bundles are current', () => {
  assert.equal(runBuildCodifyCli(['--check', '--json']), 0)
})

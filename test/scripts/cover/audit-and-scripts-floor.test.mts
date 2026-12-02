import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  COVER_AUDIT_SPEC,
  runCoverAuditCli,
  SCRIPT_META as AUDIT_SCRIPT_META,
} from '../../../scripts/cover/audit.mts'
import {
  collectScriptsNodeTests,
  runScriptsFloorCli,
  SCRIPT_META as FLOOR_SCRIPT_META,
} from '../../../scripts/cover/scripts-floor.mts'

test('cover:audit enforces 99% line threshold for scripts/audit and scripts/process', () => {
  assert.equal(COVER_AUDIT_SPEC.lineThreshold, 99)
  assert.deepEqual(COVER_AUDIT_SPEC.includes, [
    'scripts/audit/**',
    'scripts/process/**',
  ])
  assert.equal(AUDIT_SCRIPT_META.mutates, false)
  assert.equal(runCoverAuditCli(['--dry-run', '--json']), 0)
})

test('collectScriptsNodeTests excludes Vitest tests and runScriptsFloorCli supports --dry-run', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-scripts-floor-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path.join(root, 'test/scripts/sample'), { recursive: true })
  writeFileSync(
    path.join(root, 'test/scripts/sample/node-only.test.mts'),
    "import test from 'node:test'\ntest('ok', () => {})\n",
  )
  writeFileSync(
    path.join(root, 'test/scripts/sample/vitest-only.test.mts'),
    "import { test } from 'vitest'\ntest('ok', () => {})\n",
  )

  const tests = collectScriptsNodeTests(root)
  assert.deepEqual(tests, ['test/scripts/sample/node-only.test.mts'])
  assert.equal(FLOOR_SCRIPT_META.mutates, false)
  assert.equal(runScriptsFloorCli(['--dry-run', '--json'], root), 0)
  assert.equal(runScriptsFloorCli(['--dry-run'], root), 0)
})

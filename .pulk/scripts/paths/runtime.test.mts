import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  clearPath,
  getPulkAppStateDir,
  getPulkDir,
  getPulkHomePath,
  getPulkRepoClonesDir,
  getPulkStateDbPath,
  repoRootFromDirectory,
  setPath,
} from './runtime.mts'

test('resolves a standalone distribution root from its catalog manifest', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-runtime-root-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  mkdirSync(path.join(root, 'catalog'))
  mkdirSync(path.join(root, 'chunks'))
  writeFileSync(path.join(root, 'src/pulk/catalog/manifest.json'), '{}\n')
  assert.equal(repoRootFromDirectory(path.join(root, 'chunks')), root)
})

const originalEnv = {
  HOME: process.env['HOME'],
  PULK_HOME: process.env['PULK_HOME'],
  PULK_STATE_DIR: process.env['PULK_STATE_DIR'],
}

after(() => {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  for (const key of [
    'socket-user-dir',
    'socket-state-dir',
    'socket-tool-cache-dir',
  ]) {
    clearPath(key)
  }
})

test('resolves Pulk home, Pulk directories, and state overrides', () => {
  process.env['HOME'] = '/users/pulk-test'
  delete process.env['PULK_HOME']
  delete process.env['PULK_STATE_DIR']

  assert.equal(getPulkHomePath(), '/users/pulk-test/.pulk')
  assert.equal(getPulkDir(), '/users/pulk-test/.pulk/_pulk')
  assert.equal(
    getPulkRepoClonesDir(),
    '/users/pulk-test/.pulk/_pulk/repo-clones',
  )

  process.env['PULK_HOME'] = '/legacy/pulk'
  assert.equal(getPulkHomePath(), '/legacy/pulk')

  process.env['PULK_HOME'] = '/custom/pulk'
  assert.equal(getPulkHomePath(), '/custom/pulk')
  process.env['PULK_STATE_DIR'] = '/custom/state'
  assert.equal(getPulkAppStateDir('credentials'), '/custom/state/credentials')
  assert.equal(getPulkStateDbPath('pulk'), '/custom/state/pulk.sqlite')

  setPath('socket-user-dir', '/override/pulk')
  setPath('socket-state-dir', '/override/state')
  setPath('socket-tool-cache-dir', '/override/pulk')
  assert.equal(getPulkHomePath(), '/override/pulk')
  assert.equal(getPulkDir(), '/override/pulk')
  assert.equal(getPulkRepoClonesDir(), '/override/pulk/repo-clones')
  assert.equal(
    getPulkAppStateDir('credentials'),
    '/override/state/credentials',
  )
  assert.equal(getPulkStateDbPath('pulk'), '/override/state/pulk.sqlite')
})

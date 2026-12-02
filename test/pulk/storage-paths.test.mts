import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { storagePaths } from '../../packages/pasta/src/storage-paths.mts'
import { apply, plan } from '../../src/pulk/plan.mts'

test('storage paths belong to independent callers and support POSIX, Windows and UNC roots', () => {
  assert.deepEqual(storagePaths({ root: '/project/pulk', platform: 'posix' }), {
    root: '/project/pulk',
    cache: '/project/pulk/cache',
    state: '/project/pulk/state',
    dlx: '/project/pulk/dlx',
  })
  const first = storagePaths({
    root: 'C:\\project\\pulk',
    cache: 'D:\\cache',
    platform: 'win32',
  })
  assert.deepEqual(first, {
    root: 'C:\\project\\pulk',
    cache: 'D:\\cache',
    state: 'C:\\project\\pulk\\state',
    dlx: 'C:\\project\\pulk\\dlx',
  })
  assert.equal(
    storagePaths({ root: '\\\\server\\share\\pulk', platform: 'win32' }).cache,
    '\\\\server\\share\\pulk\\cache',
  )
  assert.equal(
    storagePaths({
      root: '/second',
      state: '/private/state',
      dlx: '/tools',
      platform: 'posix',
    }).state,
    '/private/state',
  )
  assert.equal(first.cache, 'D:\\cache')
  assert.throws(() => {
    first.cache = 'changed'
  }, TypeError)
})

test('storage paths reject implicit and malformed locations without filesystem effects', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-storage-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  assert.equal(storagePaths({ root }).root, root)
  assert.deepEqual(readdirSync(root), [])
  for (const options of [
    undefined,
    {},
    { root: 'relative' },
    { root: '\\current-drive', platform: 'win32' },
    { root, cache: null },
    { root, dlx: 'relative' },
    { root, state: '\0' },
    { root, platform: 'other' },
  ]) {
    assert.throws(() => storagePaths(options), TypeError)
  }
  assert.deepEqual(readdirSync(root), [])
})

test('copied storage helper accepts project-specific roots without shared state', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-storage-copy-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  apply(plan(root, ['utility/storage-paths']))
  const copied = await import(
    pathToFileURL(path.join(root, '.pulk/scripts/lib/storage-paths.mts')).href
  )
  assert.deepEqual(
    copied.storagePaths({ root, cache: path.join(root, 'requests') }),
    {
      root,
      cache: path.join(root, 'requests'),
      state: path.join(root, 'state'),
      dlx: path.join(root, 'dlx'),
    },
  )
})

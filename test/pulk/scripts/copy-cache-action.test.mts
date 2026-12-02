import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  cacheActionCopyPlan,
  collectCacheRuntimeFiles,
  copyCacheAction,
} from '../../../.pulk/scripts/copy-cache-action.mts'

function write(root: string, file: string, source: string): void {
  const target = path.join(root, file)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, source)
}

test('cache runtime copy plan follows relative imports from restore and save', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-cache-plan-'))
  try {
    write(root, '.pulk/scripts/cache/restore.mts', "import './shared.mts'\n")
    write(root, '.pulk/scripts/cache/save.mts', "import './shared.mts'\n")
    write(
      root,
      '.pulk/scripts/cache/shared.mts',
      "export async function lazy() { return import('./deferred.mts') }\n",
    )
    write(
      root,
      '.pulk/scripts/cache/deferred.mts',
      'export const loaded = true\n',
    )
    write(
      root,
      'template/base/universal/.github/actions/pulk/cache-pnpm-store/action.yml',
      'name: Cache pnpm store\n',
    )
    write(
      root,
      'template/base/universal/.github/actions/pulk/expose-actions-runtime/action.yml',
      'name: Expose runtime\n',
    )
    write(
      root,
      'test/.pulk/scripts/cache/client.test.mts',
      'import test from "node:test"\n',
    )

    assert.deepEqual(collectCacheRuntimeFiles(root), [
      'scripts/cache/restore.mts',
      'scripts/cache/save.mts',
      'scripts/cache/shared.mts',
    ])
    assert.deepEqual(cacheActionCopyPlan(root), [
      '.github/actions/pulk/cache-pnpm-store/action.yml',
      '.github/actions/pulk/expose-actions-runtime/action.yml',
      '.pulk/scripts/cache/restore.mts',
      '.pulk/scripts/cache/save.mts',
      '.pulk/scripts/cache/shared.mts',
      'test/.pulk/scripts/cache/client.test.mts',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('cache action copier writes the exact generated files to a repository', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-cache-copy-'))
  const target = mkdtempSync(path.join(os.tmpdir(), 'pulk-cache-target-'))
  try {
    write(root, '.pulk/scripts/cache/restore.mts', "import './shared.mts'\n")
    write(root, '.pulk/scripts/cache/save.mts', "import './shared.mts'\n")
    write(root, '.pulk/scripts/cache/shared.mts', 'export const ready = true\n')
    write(
      root,
      'template/base/universal/.github/actions/pulk/cache-pnpm-store/action.yml',
      'name: Cache pnpm store\n',
    )
    write(
      root,
      'template/base/universal/.github/actions/pulk/expose-actions-runtime/index.cjs',
      'module.exports = {}\n',
    )
    write(
      root,
      'test/.pulk/scripts/cache/client.test.mts',
      'import test from "node:test"\n',
    )

    const files = copyCacheAction(root, target)
    assert.equal(files.length, 6)
    assert.equal(
      readFileSync(path.join(target, '.pulk/scripts/cache/shared.mts'), 'utf8'),
      'export const ready = true\n',
    )
    assert.equal(
      readFileSync(
        path.join(target, 'test/.pulk/scripts/cache/client.test.mts'),
        'utf8',
      ),
      'import test from "node:test"\n',
    )
    assert.equal(
      readFileSync(
        path.join(
          target,
          '.github/actions/pulk/expose-actions-runtime/index.cjs',
        ),
        'utf8',
      ),
      'module.exports = {}\n',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  }
})

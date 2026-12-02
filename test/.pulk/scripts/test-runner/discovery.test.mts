import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  isAuthoredBuildTestPath,
  isGeneratedTestPath,
  resolveGeneratedTestExcludes,
} from '../../../../.pulk/scripts/test-runner/discovery.mts'

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-discovery-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function touchFile(root: string, relPath: string, content = ''): string {
  const abs = path.join(root, relPath)
  mkdirSync(path.dirname(abs), { recursive: true })
  writeFileSync(abs, content)
  return abs
}

test('isAuthoredBuildTestPath matches exact, template, repo, and unique shard build sources', t => {
  const root = makeTempDir(t)
  touchFile(root, 'scripts/pulk/build/compile.mts')
  touchFile(root, 'template/base/universal/scripts/repo/build/package.mts')
  touchFile(root, 'packages/app/scripts/pulk/build/bundle.mts')

  assert.equal(
    isAuthoredBuildTestPath('test/pulk/unit/build/compile.test.mts', root),
    true,
  )
  assert.equal(
    isAuthoredBuildTestPath(
      path.join(root, 'test/pulk/unit/build/compile.test.mts'),
      root,
    ),
    true,
  )
  assert.equal(
    isAuthoredBuildTestPath(
      'test/repo/integration/build/package.test.mts',
      root,
    ),
    true,
  )
  assert.equal(
    isAuthoredBuildTestPath(
      'packages/app/test/pulk/e2e/build/bundle-assets.test.mts',
      root,
    ),
    true,
  )
  assert.equal(
    isAuthoredBuildTestPath(
      'test/pulk/unit/build/compile-fast-mode.test.mts',
      root,
    ),
    true,
  )
})

test('isAuthoredBuildTestPath rejects non-matching paths, symlinks, directories, generated sources, and ambiguous shards', t => {
  const root = makeTempDir(t)
  touchFile(root, 'scripts/pulk/build/alpha.mts')
  touchFile(root, 'scripts/pulk/build/alpha-beta.mts')
  touchFile(root, 'scripts/pulk/build/notdir')
  mkdirSync(path.join(root, 'scripts/pulk/build/dirsource.mts'), {
    recursive: true,
  })
  touchFile(root, 'scripts/pulk/build/real-target.mts')
  symlinkSync(
    path.join(root, 'scripts/pulk/build/real-target.mts'),
    path.join(root, 'scripts/pulk/build/linked.mts'),
  )
  touchFile(root, 'scripts/pulk/build/dist/sub.mts')

  // Unrelated path, traversal, and invalid prefix without trailing slash.
  assert.equal(
    isAuthoredBuildTestPath('test/pulk/unit/other.test.mts', root),
    false,
  )
  assert.equal(
    isAuthoredBuildTestPath(
      path.join(
        path.dirname(root),
        'outside/test/pulk/unit/build/alpha.test.mts',
      ),
      root,
    ),
    false,
  )
  assert.equal(
    isAuthoredBuildTestPath('pkg-test/pulk/unit/build/alpha.test.mts', root),
    false,
  )

  // Missing source.
  assert.equal(
    isAuthoredBuildTestPath('test/pulk/unit/build/nonexistent.test.mts', root),
    false,
  )

  // Generated source segment (`dist/`).
  assert.equal(
    isAuthoredBuildTestPath('test/pulk/unit/build/dist/sub.test.mts', root),
    false,
  )

  // Symlink target, directory target, and file-as-directory intermediate segment.
  assert.equal(
    isAuthoredBuildTestPath('test/pulk/unit/build/linked.test.mts', root),
    false,
  )
  assert.equal(
    isAuthoredBuildTestPath('test/pulk/unit/build/dirsource.test.mts', root),
    false,
  )
  assert.equal(
    isAuthoredBuildTestPath(
      'test/pulk/unit/build/notdir/child.test.mts',
      root,
    ),
    false,
  )

  // Ambiguous shard (`alpha-beta-extra` matches both `alpha-beta` and `alpha`).
  assert.equal(
    isAuthoredBuildTestPath(
      'test/pulk/unit/build/alpha-beta-extra.test.mts',
      root,
    ),
    false,
  )

  // Invalid candidate breaks shard fallback loop (`linked-extra` hits symlink `linked`).
  assert.equal(
    isAuthoredBuildTestPath(
      'test/pulk/unit/build/linked-extra.test.mts',
      root,
    ),
    false,
  )
})

test('isGeneratedTestPath distinguishes authored build tests from generated build artifacts', t => {
  const root = makeTempDir(t)
  touchFile(root, 'scripts/pulk/build/emit.mts')

  assert.equal(
    isGeneratedTestPath('test/pulk/unit/build/emit.test.mts', root),
    false,
  )
  assert.equal(isGeneratedTestPath('build/test/emit.test.mts', root), true)
  assert.equal(
    isGeneratedTestPath('test/pulk/unit/other.test.mts', root),
    false,
  )
})

test('resolveGeneratedTestExcludes preserves excludes without **/build/** or without authored build tests', t => {
  const root = makeTempDir(t)
  touchFile(root, 'build/output.test.mts')

  assert.deepEqual(
    resolveGeneratedTestExcludes({
      repoRoot: root,
      include: ['**/*.test.mts'],
      exclude: ['**/dist/**'],
    }),
    ['**/dist/**'],
  )

  assert.deepEqual(
    resolveGeneratedTestExcludes({
      repoRoot: root,
      include: ['**/*.test.mts'],
      exclude: ['**/build/**', '**/dist/**'],
    }),
    ['**/build/**', '**/dist/**'],
  )
})

test('resolveGeneratedTestExcludes expands **/build/** into escaped generated test paths when authored build tests exist', t => {
  const root = makeTempDir(t)
  touchFile(root, 'scripts/pulk/build/emit.mts')
  touchFile(root, 'test/pulk/unit/build/emit.test.mts')
  touchFile(root, 'build/gen-[1].test.mts')
  touchFile(root, 'dist/ignored.test.mts')

  const excludes = resolveGeneratedTestExcludes({
    repoRoot: root,
    include: ['**/*.test.mts'],
    exclude: ['**/build/**', '**/dist/**'],
  })

  assert.deepEqual(excludes, ['**/dist/**', 'build/gen-[[]1[]].test.mts'])
})

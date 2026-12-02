import assert from 'node:assert/strict'
import test from 'node:test'

import {
  OWNERSHIP_TIERS,
  PULK_FILES_MANIFEST_REL,
  isLooseInSegmentedDir,
  looseTrackedPaths,
  ownerOfPath,
  readFileOwnershipMap,
  segmentedDirs,
  type FileOwnershipMap,
} from '../../../../.pulk/scripts/fs/file-ownership.mts'

test('constants expose expected manifest path and ownership tiers', () => {
  assert.equal(
    PULK_FILES_MANIFEST_REL,
    'scripts/repo/commit-sync/manifest/pulk-files.json',
  )
  assert.deepEqual(OWNERSHIP_TIERS, ['pulk', 'repo'])
})

test('readFileOwnershipMap reads files map and handles missing or invalid manifests', () => {
  const calls: Array<{ path: string; enc: string }> = []
  const map = readFileOwnershipMap('/repo', (p, enc) => {
    calls.push({ enc, path: p })
    return JSON.stringify({
      files: {
        '.git-hooks/pulk': { owner: 'pulk', tracked: true },
      },
    })
  })
  assert.equal(calls.length, 1)
  assert.ok(calls[0]!.path.endsWith(PULK_FILES_MANIFEST_REL))
  assert.equal(calls[0]!.enc, 'utf8')
  assert.deepEqual(map, {
    '.git-hooks/pulk': { owner: 'pulk', tracked: true },
  })

  const withoutFiles = readFileOwnershipMap('/repo', () => JSON.stringify({}))
  assert.equal(withoutFiles, undefined)

  const onReadThrow = readFileOwnershipMap('/repo', () => {
    throw new Error('ENOENT')
  })
  assert.equal(onReadThrow, undefined)

  const onBadJson = readFileOwnershipMap('/repo', () => '{not-json')
  assert.equal(onBadJson, undefined)
})

test('ownerOfPath resolves exact, ancestor, normalized, and missing paths', () => {
  const map: FileOwnershipMap = {
    '.git-hooks/pulk': { owner: 'pulk', tracked: true },
    'README.md': { owner: 'repo', tracked: true },
    scripts: { owner: 'pulk', tracked: true },
  }

  assert.deepEqual(ownerOfPath(map, 'README.md'), {
    owner: 'repo',
    tracked: true,
  })
  assert.deepEqual(ownerOfPath(map, './.git-hooks/pulk/pre-commit'), {
    owner: 'pulk',
    tracked: true,
  })
  assert.deepEqual(ownerOfPath(map, '.git-hooks\\pulk\\nested\\hook.sh'), {
    owner: 'pulk',
    tracked: true,
  })
  assert.equal(ownerOfPath(map, 'scripts-extra/tool.mts'), undefined)
  assert.equal(ownerOfPath(map, 'unowned.txt'), undefined)
})

test('segmentedDirs finds unique sorted parent directories containing tiers', () => {
  const map: FileOwnershipMap = {
    '.git-hooks/pulk/pre-commit': { owner: 'pulk', tracked: true },
    '.git-hooks/repo/custom': { owner: 'repo', tracked: true },
    '.github/actions/pulk/install': { owner: 'pulk', tracked: true },
    'pulk/root-tier.txt': { owner: 'pulk', tracked: true },
    'plain/file.txt': { owner: 'repo', tracked: true },
  }

  assert.deepEqual(segmentedDirs(map), ['.', '.git-hooks', '.github/actions'])
  assert.deepEqual(segmentedDirs({}), [])
})

test('isLooseInSegmentedDir detects loose files in root or nested segmented dirs', () => {
  const segmented = ['.', '.git-hooks', '/server']

  assert.equal(isLooseInSegmentedDir('loose.txt', segmented), true)
  assert.equal(isLooseInSegmentedDir('pulk', segmented), false)
  assert.equal(isLooseInSegmentedDir('repo', segmented), false)

  assert.equal(isLooseInSegmentedDir('.git-hooks/loose.sh', segmented), true)
  assert.equal(isLooseInSegmentedDir('.git-hooks/pulk', segmented), false)
  assert.equal(isLooseInSegmentedDir('.git-hooks/repo', segmented), false)
  assert.equal(
    isLooseInSegmentedDir('.git-hooks/pulk/pre-commit', segmented),
    false,
  )
  assert.equal(isLooseInSegmentedDir('other/file.txt', segmented), false)
  assert.equal(isLooseInSegmentedDir('//server/share', segmented), false)
})

test('looseTrackedPaths returns sorted tracked paths sitting loose in segmented dirs', () => {
  const map: FileOwnershipMap = {
    '.git-hooks/pulk/pre-commit': { owner: 'pulk', tracked: true },
    '.git-hooks/zeta.sh': { owner: 'repo', tracked: true },
    '.git-hooks/alpha.sh': { owner: 'repo', tracked: true },
    '.git-hooks/untracked.sh': { owner: 'repo', tracked: false },
    '.git-hooks/no-flag.sh': { owner: 'repo' },
    'other/file.txt': { owner: 'repo', tracked: true },
  }

  assert.deepEqual(looseTrackedPaths(map), [
    '.git-hooks/alpha.sh',
    '.git-hooks/zeta.sh',
  ])
})

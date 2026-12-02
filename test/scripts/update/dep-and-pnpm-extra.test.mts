import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  findAheadCanonicalPin,
  findAheadRepoWorkspacePin,
  resolveReleaseFromPackument,
  spliceNamedBlockEntry,
  spliceNamedCatalogsEntry,
  updateCanonicalWorkspaceYaml,
} from '../../../scripts/update/dep/bump-helpers.mts'
import {
  pruneFamilyFromCanonicalSoak,
  pruneFamilyFromRepoSoak,
  syncCanonicalSoakBlock,
} from '../../../scripts/update/dep/bump-soak.mts'
import {
  detectUnpublishedWorkspaceOptionalDeps,
  injectOptionalDepOverrides,
} from '../../../scripts/update/pnpm/migrate-workspace-optional.mts'

test('dep/bump-helpers covers error throws, named block/catalog splicing, catalogOptional, and overrides ahead detection', () => {
  assert.throws(
    () =>
      resolveReleaseFromPackument({
        pkg: 'demo',
        packument: { name: 'demo', versions: {} },
      }),
    /Could not resolve a version/,
  )
  assert.throws(
    () =>
      resolveReleaseFromPackument({
        pkg: 'demo',
        requestedVersion: '9.9.9',
        packument: {
          name: 'demo',
          versions: { '1.0.0': { version: '1.0.0' } },
        },
      }),
    /was not found on npm registry/,
  )

  // spliceNamedBlockEntry edge cases: missing header, unchanged, empty scalar, non-catalog missing entry, top-level break
  assert.equal(
    spliceNamedBlockEntry(
      'other:\n  a: 1\n',
      'catalogOptional',
      'demo',
      '2.0.0',
    ),
    'other:\n  a: 1\n',
  )
  assert.equal(
    spliceNamedBlockEntry(
      'catalog:\n  demo: 2.0.0\nother: 1\n',
      'catalog',
      'demo',
      '2.0.0',
    ),
    'catalog:\n  demo: 2.0.0\nother: 1\n',
  )
  assert.match(
    spliceNamedBlockEntry(
      'catalog:\n  demo: \nother: 1\n',
      'catalog',
      'demo',
      '2.0.0',
    ),
    /demo: 2\.0\.0/,
  )
  assert.equal(
    spliceNamedBlockEntry(
      'catalogOptional:\n  other: 1.0.0\nnext: 1\n',
      'catalogOptional',
      'demo',
      '2.0.0',
    ),
    'catalogOptional:\n  other: 1.0.0\nnext: 1\n',
  )

  // spliceNamedCatalogsEntry: no catalogs header, ahead skip, top-level break
  assert.equal(
    spliceNamedCatalogsEntry('catalog:\n  a: 1\n', 'demo', '1.0.0'),
    'catalog:\n  a: 1\n',
  )
  const namedYaml =
    'catalogs:\n  tooling:\n    demo: 3.0.0\n    other: 1.0.0\nnextKey: true\n'
  assert.equal(spliceNamedCatalogsEntry(namedYaml, 'demo', '2.0.0'), namedYaml)
  assert.match(
    spliceNamedCatalogsEntry(namedYaml, 'demo', '2.0.0', {
      allowDowngrade: true,
    }),
    /demo: 2\.0\.0/,
  )

  // catalogOptional in findAheadCanonicalPin & updateCanonicalWorkspaceYaml
  const optYaml = "catalog:\n  a: '1.0.0'\ncatalogOptional:\n  demo: '2.0.0'\n"
  assert.equal(findAheadCanonicalPin(optYaml, 'demo', '1.0.0'), '2.0.0')
  const release = {
    pkg: 'demo',
    version: '1.5.0',
    publishedDate: '2026-01-01',
    removableDate: '2026-01-08',
    needsSoakExclude: false,
    nativeOptionalDeps: [],
    soakEntries: ['demo@1.5.0'],
  }
  assert.equal(updateCanonicalWorkspaceYaml(optYaml, release), optYaml)
  assert.match(
    updateCanonicalWorkspaceYaml(optYaml, release, { allowDowngrade: true }),
    /demo: '1\.5\.0'/,
  )
  assert.equal(
    updateCanonicalWorkspaceYaml("catalog:\n  demo: '2.0.0'\n", release),
    "catalog:\n  demo: '2.0.0'\n",
  )

  // findAheadRepoWorkspacePin for named catalogs & overrides
  assert.equal(
    findAheadRepoWorkspacePin(
      'catalogs:\n  dev:\n    demo: 2.0.0\n',
      'demo',
      '1.0.0',
    ),
    'catalogs.dev:2.0.0',
  )
  assert.equal(
    findAheadRepoWorkspacePin('overrides:\n  demo: 2.0.0\n', 'demo', '1.0.0'),
    'overrides:2.0.0',
  )
})

test('dep/bump-soak covers pruneFamilyFromCanonicalSoak, pruneFamilyFromRepoSoak, comment lines, and publishedDate updates', () => {
  const canonYaml = [
    'minimumReleaseAgeExclude:',
    '  # keep this comment',
    "  'demo@1.0.0': 2026-01-01",
    "  'other@1.0.0': 2026-01-01",
  ].join('\n')
  const prunedCanon = pruneFamilyFromCanonicalSoak(canonYaml, new Set(['demo']))
  assert.ok(!prunedCanon.includes('demo@1.0.0'))
  assert.ok(prunedCanon.includes('other@1.0.0'))

  // Update publishedDate on existing canonical soak line
  const updatedDate = syncCanonicalSoakBlock(
    canonYaml,
    new Set(['demo']),
    {
      needsSoakExclude: true,
      soakEntries: ['demo@1.0.0'],
      publishedDate: '2026-02-02',
      removableDate: '2026-02-09',
    },
    { inCanonical: true },
  )
  assert.match(updatedDate, /'demo@1\.0\.0': 2026-02-02/)

  const repoYaml = [
    'minimumReleaseAgeExclude:',
    '  # published: 2026-01-01 | removable: 2026-01-08',
    "  - 'demo@1.0.0'",
    "  - 'other@1.0.0'",
  ].join('\n')
  const prunedRepo = pruneFamilyFromRepoSoak(repoYaml, new Set(['demo']))
  assert.ok(!prunedRepo.includes('demo@1.0.0'))
  assert.ok(prunedRepo.includes('other@1.0.0'))

  const flowRepo =
    "minimumReleaseAgeExclude: ['demo@1.0.0 || 1.0.1', 'other@1.0.0']\n"
  const prunedFlow = pruneFamilyFromRepoSoak(flowRepo, new Set(['demo']))
  assert.ok(!prunedFlow.includes('demo@'))
  assert.ok(prunedFlow.includes('other@1.0.0'))
})

test('pnpm/migrate-workspace-optional covers flow-map overrides, empty {}, block overrides, and malformed JSON', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-mig-opt-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, 'packages/broken'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({ name: 'root' }),
  )
  writeFileSync(path.join(tmp, 'packages/broken/package.json'), '{not-json')
  assert.deepEqual(
    detectUnpublishedWorkspaceOptionalDeps(
      tmp,
      "packages:\n  - 'packages/*'\n",
    ),
    [],
  )

  // Empty overrides: {}
  const emptyObj = injectOptionalDepOverrides('overrides: {} # keep\n', [
    '@pulk/foo',
  ])
  assert.deepEqual(emptyObj.added, ['@pulk/foo'])
  assert.match(emptyObj.updated, /'@pulk\/foo:optional': '-'/)

  // Non-empty flow-map overrides with special chars & quotes
  const flowMap = injectOptionalDepOverrides(
    "overrides: { bar: '1.0.0', '@scope/baz': >=2.0.0 }\n",
    ['@pulk/foo'],
  )
  assert.deepEqual(flowMap.added, ['@pulk/foo'])
  assert.match(flowMap.updated, /'@scope\/baz': '>=2\.0\.0'/)

  // Block overrides with existing comment
  const blockMap = injectOptionalDepOverrides(
    'overrides:\n  # comment\n  existing: 1.0.0\n\nother: true\n',
    ['@pulk/foo'],
  )
  assert.deepEqual(blockMap.added, ['@pulk/foo'])
  assert.match(blockMap.updated, /  '@pulk\/foo:optional': '-'/)

  // Scalar/unparseable overrides returns unchanged
  const weird = injectOptionalDepOverrides('overrides: invalid-scalar\n', [
    '@pulk/foo',
  ])
  assert.deepEqual(weird.added, [])
})

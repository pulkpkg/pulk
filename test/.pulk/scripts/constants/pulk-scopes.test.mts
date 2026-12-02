import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ADMIN_UPDATE_TOOLCHAIN_PACKAGES,
  assertNoUnscopedWildcard,
  isPulkCargoPackage,
  isPulkSourcedPackage,
  isPulkSourcedRepository,
  npmrcPulkSoakExcludeLines,
  UPDATE_PINNED_TOOLCHAIN,
  PULK_CARGO_PACKAGES,
  PULK_GITHUB_ORGS,
  PULK_PACKAGE_PATTERNS,
  PULK_SCOPE_TOKENS,
} from '../../../../.pulk/scripts/constants/pulk-scopes.mts'

test('PULK_SCOPE_TOKENS and npmrcPulkSoakExcludeLines derive from PULK_PACKAGE_PATTERNS', () => {
  const expectedScopes = PULK_PACKAGE_PATTERNS.filter(
    p => p.startsWith('@') && p.endsWith('/*'),
  ).map(p => p.slice(0, -2))

  assert.deepEqual([...PULK_SCOPE_TOKENS], expectedScopes)
  assert.ok(PULK_SCOPE_TOKENS.has('@pulk'))
  assert.ok(!PULK_SCOPE_TOKENS.has('pulk'))

  assert.deepEqual(
    npmrcPulkSoakExcludeLines(),
    PULK_PACKAGE_PATTERNS.map(p => `min-release-age-exclude[]=${p}`),
  )

  assert.ok(UPDATE_PINNED_TOOLCHAIN.includes('oxlint'))
  assert.ok(ADMIN_UPDATE_TOOLCHAIN_PACKAGES.includes('vitest'))
  assert.ok(PULK_GITHUB_ORGS.includes('pulkpkg'))
})

test('assertNoUnscopedWildcard accepts valid patterns and rejects unscoped wildcards', () => {
  assert.doesNotThrow(() =>
    assertNoUnscopedWildcard('valid-list', ['@scope/*', 'exact-pkg']),
  )

  assert.throws(
    () => assertNoUnscopedWildcard('test-list', ['@scope/*', 'pulk-*']),
    /\[pulk-scopes\] test-list entry "pulk-\*" is an unscoped wildcard/,
  )
})

test('isPulkSourcedRepository matches prefixed and bare GitHub org slugs case-insensitively', () => {
  assert.equal(isPulkSourcedRepository('github:pulkpkg/pulk'), true)
  assert.equal(isPulkSourcedRepository('github:Pulkpkg/pulk'), true)
  assert.equal(isPulkSourcedRepository('pulkpkg/pulk'), true)
  assert.equal(isPulkSourcedRepository('PULKPKG/pulk'), true)

  assert.equal(isPulkSourcedRepository('github:other-org/pulk'), false)
  assert.equal(isPulkSourcedRepository('other-org/pulk'), false)
  assert.equal(isPulkSourcedRepository('no-slash-at-all'), false)
  assert.equal(isPulkSourcedRepository(''), false)
})

test('isPulkSourcedPackage matches scoped globs, exact unscoped names, and npm purls', () => {
  assert.equal(isPulkSourcedPackage('@pulk/check'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/@pulk/check@1.2.3'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/@pulk/check'), true)
  assert.equal(isPulkSourcedPackage('@pulk/cli'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/@pulk/cli@1.0.0'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/@pulk/cli'), true)

  assert.equal(isPulkSourcedPackage('pulk-evil'), false)
  assert.equal(isPulkSourcedPackage('@pulk'), false)
  assert.equal(isPulkSourcedPackage('@other/pkg'), false)
  assert.equal(isPulkSourcedPackage('pkg:npm/lodash@4.17.21'), false)
})

test('isPulkCargoPackage performs exact crate name matching', () => {
  for (const crate of PULK_CARGO_PACKAGES) {
    assert.equal(isPulkCargoPackage(crate), true)
  }

  assert.equal(isPulkCargoPackage('pulk-addon-extra'), false)
  assert.equal(isPulkCargoPackage('serde'), false)
  assert.equal(isPulkCargoPackage(''), false)
})

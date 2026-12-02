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
  assert.ok(PULK_SCOPE_TOKENS.has('@stuie'))
  assert.ok(!PULK_SCOPE_TOKENS.has('socket'))

  assert.deepEqual(
    npmrcPulkSoakExcludeLines(),
    PULK_PACKAGE_PATTERNS.map(p => `min-release-age-exclude[]=${p}`),
  )

  assert.ok(UPDATE_PINNED_TOOLCHAIN.includes('oxlint'))
  assert.ok(ADMIN_UPDATE_TOOLCHAIN_PACKAGES.includes('vitest'))
  assert.ok(PULK_GITHUB_ORGS.includes('example-org'))
})

test('assertNoUnscopedWildcard accepts valid patterns and rejects unscoped wildcards', () => {
  assert.doesNotThrow(() =>
    assertNoUnscopedWildcard('valid-list', ['@scope/*', 'exact-pkg']),
  )

  assert.throws(
    () => assertNoUnscopedWildcard('test-list', ['@scope/*', 'socket-*']),
    /\[pulk-scopes\] test-list entry "socket-\*" is an unscoped wildcard/,
  )
})

test('isPulkSourcedRepository matches prefixed and bare GitHub org slugs case-insensitively', () => {
  assert.equal(isPulkSourcedRepository('github:example-org/pulk'), true)
  assert.equal(isPulkSourcedRepository('github:Example-Org/pulk'), true)
  assert.equal(isPulkSourcedRepository('example-org/pulk'), true)
  assert.equal(isPulkSourcedRepository('EXAMPLE-ORG/pulk'), true)

  assert.equal(isPulkSourcedRepository('github:other-org/pulk'), false)
  assert.equal(isPulkSourcedRepository('other-org/pulk'), false)
  assert.equal(isPulkSourcedRepository('no-slash-at-all'), false)
  assert.equal(isPulkSourcedRepository(''), false)
})

test('isPulkSourcedPackage matches scoped globs, exact unscoped names, and npm purls', () => {
  assert.equal(isPulkSourcedPackage('@stuie/pulk-bin'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/@stuie/pulk-bin@1.2.3'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/@stuie/pulk-bin'), true)
  assert.equal(isPulkSourcedPackage('socket'), true)
  assert.equal(isPulkSourcedPackage('sdxgen'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/socket@1.0.0'), true)
  assert.equal(isPulkSourcedPackage('pkg:npm/socket'), true)

  assert.equal(isPulkSourcedPackage('socket-evil'), false)
  assert.equal(isPulkSourcedPackage('@stuie'), false)
  assert.equal(isPulkSourcedPackage('@other/pkg'), false)
  assert.equal(isPulkSourcedPackage('pkg:npm/lodash@4.17.21'), false)
})

test('isPulkCargoPackage performs exact crate name matching', () => {
  for (const crate of PULK_CARGO_PACKAGES) {
    assert.equal(isPulkCargoPackage(crate), true)
  }

  assert.equal(isPulkCargoPackage('abitious-extra'), false)
  assert.equal(isPulkCargoPackage('serde'), false)
  assert.equal(isPulkCargoPackage(''), false)
})

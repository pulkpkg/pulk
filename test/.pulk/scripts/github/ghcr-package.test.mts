import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GHCR_VERSIONS_PER_PAGE,
  ghcrContainerPackagePath,
  ghcrContainerPackageUrl,
  ghcrContainerSettingsUrl,
  ghcrContainerVersionsPath,
  ghcrOrgPackagesSettingsUrl,
} from '../../../../.pulk/scripts/github/ghcr-package.mts'

test('ghcrContainerPackagePath percent-encodes every slash in nested package names', () => {
  assert.equal(
    ghcrContainerPackagePath('pulk/public/pulk-pack'),
    'pulk%2Fpublic%2Fpulk-pack',
  )
  assert.equal(ghcrContainerPackagePath('simple'), 'simple')
})

test('ghcrContainerVersionsPath builds GitHub Packages versions path with default and custom perPage', () => {
  assert.equal(GHCR_VERSIONS_PER_PAGE, 100)
  assert.equal(
    ghcrContainerVersionsPath('example-org', 'pulk/public/pulk-pack'),
    '/orgs/example-org/packages/container/pulk%2Fpublic%2Fpulk-pack/versions?per_page=100',
  )
  assert.equal(
    ghcrContainerVersionsPath('example-org', 'pulk/public/pulk-pack', 25),
    '/orgs/example-org/packages/container/pulk%2Fpublic%2Fpulk-pack/versions?per_page=25',
  )
})

test('ghcrContainerPackageUrl and ghcrContainerSettingsUrl build canonical package and settings URLs', () => {
  assert.equal(
    ghcrContainerPackageUrl('example-org', 'pulk/public/pulk-pack'),
    'https://github.com/orgs/example-org/packages/container/package/pulk%2Fpublic%2Fpulk-pack',
  )
  assert.equal(
    ghcrContainerPackageUrl('octocat', 'pulk/guard', 'user'),
    'https://github.com/users/octocat/packages/container/package/pulk%2Fguard',
  )
  assert.equal(
    ghcrContainerSettingsUrl('example-org', 'pulk/public/pulk-pack'),
    'https://github.com/orgs/example-org/packages/container/pulk%2Fpublic%2Fpulk-pack/settings',
  )
  assert.equal(
    ghcrContainerSettingsUrl('octocat', 'pulk/guard', 'user'),
    'https://github.com/users/octocat/packages/container/pulk%2Fguard/settings',
  )
  assert.equal(
    ghcrOrgPackagesSettingsUrl('pulkpkg'),
    'https://github.com/organizations/pulkpkg/settings/packages',
  )
})

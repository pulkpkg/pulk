import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

import {
  buildGhcrPackageUrl,
  main,
  parseGhcrImageRef,
  scriptMeta,
  verifyAnonymousGhcrPull,
} from '../../../scripts/github/ghcr-audit.mts'

test('ghcr-audit scriptMeta has describe, help, json, and intents', () => {
  assert.ok(scriptMeta.describe)
  assert.ok(scriptMeta.help)
  assert.equal(scriptMeta.json, 'native')
  assert.ok(Array.isArray(scriptMeta.intents) && scriptMeta.intents.length > 0)
})

test('buildGhcrPackageUrl percent-encodes nested package names', () => {
  const url = buildGhcrPackageUrl('pulkpkg', 'pulk/check')
  assert.equal(
    url,
    'https://github.com/orgs/pulkpkg/packages/container/package/pulk%2Fcheck',
  )
})

test('ghcr-audit --dry-run --json outputs org and orgSettingsUrl without hitting network', () => {
  const res = spawnSync(
    'node',
    [
      'scripts/github/ghcr-audit.mts',
      '--org',
      'pulkpkg',
      '--dry-run',
      '--json',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr)
  const parsed = JSON.parse(res.stdout.trim()) as {
    ok: boolean
    dryRun: boolean
    org: string
    orgSettingsUrl: string
    packages: unknown[]
  }
  assert.equal(parsed.ok, true)
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.org, 'pulkpkg')
  assert.ok(parsed.orgSettingsUrl.includes('pulkpkg'))
  assert.deepEqual(parsed.packages, [])
})

test('ghcr-audit main() returns 0 in --dry-run mode', () => {
  assert.equal(main(['--dry-run']), 0)
  assert.equal(
    main([
      '--verify-pull',
      'ghcr.io/pulkpkg/pulk/security-tools:latest',
      '--dry-run',
    ]),
    0,
  )
  assert.equal(
    main([
      '--verify-pull',
      'pulkpkg/pulk/security-tools:latest',
      '--dry-run',
      '--json',
    ]),
    0,
  )
})

test('parseGhcrImageRef parses ghcr.io prefix, nested packages, digests, and default owner', () => {
  const full = parseGhcrImageRef('ghcr.io/pulkpkg/pulk/security-tools:v1')
  assert.deepEqual(full, {
    owner: 'pulkpkg',
    packageName: 'pulk/security-tools',
    reference: 'v1',
    image: 'ghcr.io/pulkpkg/pulk/security-tools:v1',
  })
  const digest = parseGhcrImageRef('pulkpkg/guard@sha256:abc123')
  assert.equal(digest.reference, 'sha256:abc123')
  assert.equal(digest.image, 'ghcr.io/pulkpkg/guard@sha256:abc123')
  const tagAndDigest = parseGhcrImageRef(
    'ghcr.io/pulkpkg/pulk/security-tools:latest@sha256:deadbeef',
  )
  assert.equal(tagAndDigest.packageName, 'pulk/security-tools')
  assert.equal(tagAndDigest.reference, 'sha256:deadbeef')
  assert.equal(
    tagAndDigest.image,
    'ghcr.io/pulkpkg/pulk/security-tools@sha256:deadbeef',
  )
  const short = parseGhcrImageRef('my-pkg', 'pulkpkg')
  assert.equal(short.owner, 'pulkpkg')
  assert.equal(short.packageName, 'my-pkg')
  assert.equal(short.reference, 'latest')
})

test('verifyAnonymousGhcrPull handles success, 401 token error, 403 manifest error, and users ownerType', async () => {
  const okFetch = (async (url: string) => {
    if (url.includes('/token?')) {
      return new Response(JSON.stringify({ token: 'anon-tok' }), {
        status: 200,
      })
    }
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch

  const okRes = await verifyAnonymousGhcrPull(
    'ghcr.io/pulkpkg/pulk/security-tools:latest',
    { fetchFn: okFetch },
  )
  assert.equal(okRes.ok, true)
  assert.equal(okRes.tokenStatus, 200)
  assert.equal(okRes.manifestStatus, 200)
  assert.equal(
    okRes.url,
    'https://github.com/orgs/pulkpkg/packages/container/package/pulk%2Fsecurity-tools',
  )
  assert.equal(
    okRes.settingsUrl,
    'https://github.com/orgs/pulkpkg/packages/container/pulk%2Fsecurity-tools/settings',
  )

  const failManifest = (async (url: string) => {
    if (url.includes('/token?')) {
      return new Response(JSON.stringify({ token: 'anon-tok' }), {
        status: 200,
      })
    }
    return new Response(null, { status: 403 })
  }) as unknown as typeof fetch

  const denied = await verifyAnonymousGhcrPull('alice/demo:v1', {
    ownerType: 'user',
    fetchFn: failManifest,
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.manifestStatus, 403)
  assert.match(
    denied.settingsUrl,
    /\/users\/alice\/packages\/container\/demo\/settings$/,
  )

  const failToken = (async () =>
    new Response('denied', { status: 401 })) as unknown as typeof fetch
  const tokenDenied = await verifyAnonymousGhcrPull('pulkpkg/demo:v1', {
    fetchFn: failToken,
  })
  assert.equal(tokenDenied.ok, false)
  assert.equal(tokenDenied.tokenStatus, 401)

  const emptyPkg = await verifyAnonymousGhcrPull('ghcr.io/', {
    fetchFn: okFetch,
  })
  assert.equal(emptyPkg.ok, false)
  assert.match(emptyPkg.error ?? '', /Missing GHCR package name/)

  const missingBearer = (async () =>
    new Response(JSON.stringify({}), {
      status: 200,
    })) as unknown as typeof fetch
  const noBearerRes = await verifyAnonymousGhcrPull('pulkpkg/demo:v1', {
    fetchFn: missingBearer,
  })
  assert.equal(noBearerRes.ok, false)
  assert.match(noBearerRes.error ?? '', /bearer token/)

  const seenUrls: string[] = []
  const digestFetch = (async (url: string) => {
    seenUrls.push(url)
    if (url.includes('/token?')) {
      return new Response(JSON.stringify({ token: 'anon-tok' }), {
        status: 200,
      })
    }
    return new Response(null, { status: 200 })
  }) as unknown as typeof fetch
  const digestRes = await verifyAnonymousGhcrPull(
    'ghcr.io/pulkpkg/pulk/security-tools@sha256:deadbeef',
    { fetchFn: digestFetch },
  )
  assert.equal(digestRes.ok, true)
  assert.ok(
    seenUrls.some(u => u.endsWith('/manifests/sha256:deadbeef')),
    `expected unencoded digest manifest URL, got ${seenUrls.join(', ')}`,
  )

  const throwTokenFetch = (async () => {
    throw new Error('dns failure')
  }) as unknown as typeof fetch
  const netErr = await verifyAnonymousGhcrPull('pulkpkg/demo:v1', {
    fetchFn: throwTokenFetch,
  })
  assert.equal(netErr.ok, false)
  assert.match(netErr.error ?? '', /dns failure/)

  const badJsonFetch = (async () =>
    new Response('not-json', { status: 200 })) as unknown as typeof fetch
  const badJsonRes = await verifyAnonymousGhcrPull('pulkpkg/demo:v1', {
    fetchFn: badJsonFetch,
  })
  assert.equal(badJsonRes.ok, false)
  assert.match(badJsonRes.error ?? '', /Invalid JSON/)

  const throwManifestFetch = (async (url: string) => {
    if (url.includes('/token?')) {
      return new Response(JSON.stringify({ token: 'anon-tok' }), {
        status: 200,
      })
    }
    throw new Error('connection reset')
  }) as unknown as typeof fetch
  const manifestNetErr = await verifyAnonymousGhcrPull('pulkpkg/demo:v1', {
    fetchFn: throwManifestFetch,
  })
  assert.equal(manifestNetErr.ok, false)
  assert.match(manifestNetErr.error ?? '', /connection reset/)

  const origLog = console.log
  const origErr = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    assert.equal(
      await main(
        ['--verify-pull', 'pulkpkg/pulk/security-tools:latest', '--json'],
        okFetch,
      ),
      0,
    )
    assert.equal(
      await main(
        ['--verify-pull', 'pulkpkg/pulk/security-tools:latest'],
        okFetch,
      ),
      0,
    )
    assert.equal(
      await main(
        ['--verify-pull', 'pulkpkg/pulk/security-tools:latest'],
        failManifest,
      ),
      1,
    )
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

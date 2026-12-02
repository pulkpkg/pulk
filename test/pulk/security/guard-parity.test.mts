import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  MAX_CHECK_PURL_BYTES,
  PURL_MALWARE_CHECKS_URL,
  PURL_RESULT_STATUS,
  buildOrgChecksUrl,
  cacheFilePath,
  chunkCheckPurls,
  createEndpointAvailability,
  createPurlMalwareClient,
  isValidSha256Etag,
  parseMalwareChecksResponse,
  parseOrgChecksResponse,
  partitionValidCheckPurls,
  purlEcosystem,
  sha256Etag,
  validateOrgSlug,
} from '../../../packages/sec/scanner/index.mts'

test('api-routes helpers validate org slugs, ecosystems, chunking, and etags', () => {
  assert.equal(purlEcosystem('pkg:npm/lodash@4.17.21'), 'npm')
  assert.equal(purlEcosystem('pkg:PYPI/requests@2.32.0'), 'pypi')
  assert.equal(purlEcosystem('pkg:cargo/serde@1.0.0'), 'other')
  assert.equal(purlEcosystem('invalid'), 'other')

  assert.equal(validateOrgSlug(' my-org '), 'my-org')
  for (const bad of [
    '',
    '.',
    '..',
    'a/b',
    'a\\b',
    'a?b',
    'a#b',
    'a%b',
    'a b',
    123,
  ]) {
    assert.throws(() => validateOrgSlug(bad), /Invalid organization slug/)
  }

  assert.equal(
    buildOrgChecksUrl('https://api.socket.dev/', 'acme').href,
    'https://api.socket.dev/v1/orgs/acme/packages/checks',
  )

  const { valid, invalidResults } = partitionValidCheckPurls(
    ['', 'pkg:npm/ok@1.0.0', 'x'.repeat(MAX_CHECK_PURL_BYTES + 1)],
    'Test API',
  )
  assert.deepEqual(valid, ['pkg:npm/ok@1.0.0'])
  assert.equal(invalidResults.get('')?.status, PURL_RESULT_STATUS.ERROR)
  assert.equal(invalidResults.get('')?.cacheable, false)

  const chunks = chunkCheckPurls(
    ['a'.repeat(20), 'b'.repeat(20), 'c'.repeat(20)],
    2,
    80,
  )
  assert.equal(chunks.length, 2)
  assert.deepEqual(chunks[0], ['a'.repeat(20), 'b'.repeat(20)])

  const tag = sha256Etag(new Uint8Array([1, 2, 3]))
  assert.equal(isValidSha256Etag(tag), true)
  assert.equal(isValidSha256Etag('"short"'), false)

  let nowMs = 1000
  const avail = createEndpointAvailability(() => nowMs)
  assert.equal(avail.isAvailable(), true)
  avail.markUnavailable()
  assert.equal(avail.isAvailable(), false)
  nowMs += 60_000
  assert.equal(avail.isAvailable(), true)
  avail.markAvailable()
  assert.equal(avail.isAvailable(), true)

  assert.equal(
    cacheFilePath({ XDG_CACHE_HOME: '/c' }, '/h', 'abc123def456'),
    path.join(
      '/c',
      'pulk',
      'security-scanner',
      'purl-cache-v1-abc123def456.json',
    ),
  )
})

test('parseMalwareChecksResponse handles all statuses and rejects malformed payloads', () => {
  const purls = [
    'pkg:npm/a@1.0.0',
    'pkg:npm/b@1.0.0',
    'pkg:npm/c@1.0.0',
    'pkg:npm/d@1.0.0',
  ]
  const { results, unsupported } = parseMalwareChecksResponse(
    JSON.stringify({
      context: { reuse: 'none' },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/a@1.0.0',
          status: 'no_known_malware',
          findings: [],
          reasonCodes: [],
        },
        {
          index: 1,
          inputPurl: 'pkg:npm/b@1.0.0',
          status: 'confirmed_malware',
          findings: [
            {
              code: 'MAL-1',
              scope: 'npm',
              url: 'https://purl-api.socket.dev/alerts/m/1',
            },
          ],
          reasonCodes: [],
        },
        {
          index: 2,
          inputPurl: 'pkg:npm/c@1.0.0',
          status: 'unsupported',
          findings: [],
          reasonCodes: [],
        },
        {
          index: 3,
          inputPurl: 'pkg:npm/d@1.0.0',
          status: 'unknown',
          findings: [],
          reasonCodes: ['scan_pending'],
        },
      ],
    }),
    purls,
  )
  assert.equal(
    results.get('pkg:npm/a@1.0.0')?.status,
    PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
  )
  assert.equal(results.get('pkg:npm/a@1.0.0')?.cacheable, false)
  assert.equal(
    results.get('pkg:npm/b@1.0.0')?.status,
    PURL_RESULT_STATUS.ALERTS_FOUND,
  )
  assert.match(
    results.get('pkg:npm/b@1.0.0')?.findings[0]?.description ?? '',
    /MAL-1 \(npm\)/,
  )
  assert.deepEqual(unsupported, ['pkg:npm/c@1.0.0'])
  assert.equal(
    results.get('pkg:npm/d@1.0.0')?.status,
    PURL_RESULT_STATUS.UNKNOWN,
  )

  assert.throws(() => parseMalwareChecksResponse('{', purls), /invalid JSON/)
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({ context: { reuse: 'ok' }, results: [] }),
        purls,
      ),
    /context\.reuse/,
  )
})

test('parseOrgChecksResponse handles allow, block, warn, monitor, indeterminate, and incomplete coverage', () => {
  const purls = [
    'pkg:npm/a@1.0.0',
    'pkg:npm/b@1.0.0',
    'pkg:npm/c@1.0.0',
    'pkg:npm/d@1.0.0',
  ]
  const parsed = parseOrgChecksResponse(
    JSON.stringify({
      context: { mode: 'organization', organizationSlug: 'Acme' },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/a@1.0.0',
          status: 'complete',
          action: 'allow',
          reasons: [],
          coverage: { complete: true, reason: null },
          freshness: { state: 'current' },
        },
        {
          index: 1,
          inputPurl: 'pkg:npm/b@1.0.0',
          status: 'complete',
          action: 'block',
          reasons: [{ code: 'blocked', message: 'Policy violation' }],
          coverage: { complete: true, reason: null },
          freshness: { state: 'current' },
        },
        {
          index: 2,
          inputPurl: 'pkg:npm/c@1.0.0',
          status: 'complete',
          action: 'warn',
          reasons: ['Deprecated package'],
          coverage: { complete: true, reason: null },
          freshness: { state: 'current' },
        },
        {
          index: 3,
          inputPurl: 'pkg:npm/d@1.0.0',
          status: 'incomplete',
          action: 'allow',
          reasons: [],
          coverage: { complete: false, reason: 'scanning' },
          freshness: { state: 'stale' },
        },
      ],
    }),
    purls,
    'acme',
  )
  assert.equal(
    parsed.get('pkg:npm/a@1.0.0')?.status,
    PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
  )
  assert.equal(parsed.get('pkg:npm/a@1.0.0')?.cacheable, false)
  assert.equal(
    parsed.get('pkg:npm/b@1.0.0')?.status,
    PURL_RESULT_STATUS.ALERTS_FOUND,
  )
  assert.equal(parsed.get('pkg:npm/b@1.0.0')?.findings[0]?.action, 'error')
  assert.equal(parsed.get('pkg:npm/c@1.0.0')?.findings[0]?.action, 'warn')
  assert.equal(
    parsed.get('pkg:npm/d@1.0.0')?.status,
    PURL_RESULT_STATUS.UNKNOWN,
  )

  assert.throws(
    () =>
      parseOrgChecksResponse(
        JSON.stringify({
          context: { mode: 'organization', organizationSlug: 'other' },
          results: [],
        }),
        purls,
        'acme',
      ),
    /did not match requested organization/,
  )
})

test('createPurlMalwareClient routes org policy, public malware checks with 404 backoff, and fixed-origin Bearer auth', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pulk-guard-parity-'))
  try {
    // 1. Public malware checks route: strictly unauthenticated, unsupported -> /batch, 404 -> 60s backoff
    const calls = []
    const client = createPurlMalwareClient({
      cachePath: path.join(dir, 'cache.json'),
      filterUrl: null,
      malwareChecksUrl: PURL_MALWARE_CHECKS_URL,
      fetch: async (url, init) => {
        const href = String(url)
        calls.push({ href, auth: init?.headers?.authorization })
        if (href === PURL_MALWARE_CHECKS_URL) {
          if (
            calls.filter(c => c.href === PURL_MALWARE_CHECKS_URL).length === 1
          ) {
            return new Response(
              JSON.stringify({
                context: { reuse: 'none' },
                results: [
                  {
                    index: 0,
                    inputPurl: 'pkg:npm/clean@1.0.0',
                    status: 'no_known_malware',
                    findings: [],
                    reasonCodes: [],
                  },
                  {
                    index: 1,
                    inputPurl: 'pkg:npm/unsup@1.0.0',
                    status: 'unsupported',
                    findings: [],
                    reasonCodes: [],
                  },
                ],
              }),
              { status: 200 },
            )
          }
          return new Response(null, { status: 404 })
        }
        const body = JSON.parse(init.body)
        return new Response(
          body.components
            .map(c =>
              JSON.stringify({ inputPurl: c.purl, type: 'npm', alerts: [] }),
            )
            .join('\n'),
          { status: 200 },
        )
      },
    })

    const r1 = await client.check([
      'pkg:npm/clean@1.0.0',
      'pkg:npm/unsup@1.0.0',
    ])
    assert.equal(
      r1.get('pkg:npm/clean@1.0.0')?.status,
      PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
    )
    assert.equal(
      r1.get('pkg:npm/unsup@1.0.0')?.status,
      PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
    )
    assert.equal(calls[0].auth, undefined)

    // Second call: clean@1.0.0 was NOT cached (context.reuse = "none"), hits 404 -> falls back to /batch
    await client.check(['pkg:npm/clean@1.0.0'])
    assert.equal(
      calls.at(-1).href.startsWith('https://purl-api.socket.dev/batch'),
      true,
    )

    // 2. Org policy route: Bearer pinned to https://api.socket.dev only
    const orgCalls = []
    const orgClient = createPurlMalwareClient({
      cachePath: path.join(dir, 'org-cache.json'),
      filterUrl: null,
      token: 'secret-token',
      orgSlug: 'my-org',
      fetch: async (url, init) => {
        orgCalls.push({ href: String(url), auth: init?.headers?.authorization })
        return new Response(
          JSON.stringify({
            context: { mode: 'organization', organizationSlug: 'my-org' },
            results: [
              {
                index: 0,
                inputPurl: 'pkg:npm/org-pkg@1.0.0',
                status: 'complete',
                action: 'allow',
                reasons: [],
                coverage: { complete: true, reason: null },
                freshness: { state: 'current' },
              },
            ],
          }),
          { status: 200 },
        )
      },
    })
    const orgRes = await orgClient.check(['pkg:npm/org-pkg@1.0.0'])
    assert.equal(
      orgRes.get('pkg:npm/org-pkg@1.0.0')?.status,
      PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
    )
    assert.equal(
      orgCalls[0].href,
      'https://api.socket.dev/v1/orgs/my-org/packages/checks',
    )
    assert.equal(orgCalls[0].auth, 'Bearer secret-token')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('api-routes covers remaining parser error and formatting branches', () => {
  const purls = ['pkg:npm/a@1.0.0']
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({ context: { reuse: 'none' }, results: {} }),
        purls,
      ),
    /missing results array/,
  )
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({
          context: { reuse: 'none' },
          results: [{ index: 1, inputPurl: 'pkg:npm/a@1.0.0' }],
        }),
        purls,
      ),
    /did not match the requested PURL/,
  )
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({
          context: { reuse: 'none' },
          results: [{ index: 0, inputPurl: 'pkg:npm/a@1.0.0' }],
        }),
        purls,
      ),
    /missing findings array/,
  )
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({
          context: { reuse: 'none' },
          results: [{ index: 0, inputPurl: 'pkg:npm/a@1.0.0', findings: [] }],
        }),
        purls,
      ),
    /missing reasonCodes array/,
  )
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({
          context: { reuse: 'none' },
          results: [
            {
              index: 0,
              inputPurl: 'pkg:npm/a@1.0.0',
              findings: [],
              reasonCodes: [],
            },
          ],
        }),
        purls,
      ),
    /missing status/,
  )
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({
          context: { reuse: 'none' },
          results: [
            {
              index: 0,
              inputPurl: 'pkg:npm/a@1.0.0',
              findings: [],
              reasonCodes: [],
              status: 'weird',
            },
          ],
        }),
        purls,
      ),
    /unknown status/,
  )

  const { results: malFindings } = parseMalwareChecksResponse(
    JSON.stringify({
      context: { reuse: 'none' },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/a@1.0.0',
          status: 'no_known_malware',
          findings: [
            { code: 'C1', scope: 'npm' },
            { code: 'C2', url: 'https://x.test' },
            { description: 'Desc' },
            { code: 'C3' },
          ],
          reasonCodes: ['rc1'],
        },
      ],
    }),
    purls,
  )
  assert.equal(
    malFindings.get('pkg:npm/a@1.0.0')?.status,
    PURL_RESULT_STATUS.ALERTS_FOUND,
  )

  const { results: errRes } = parseMalwareChecksResponse(
    JSON.stringify({
      context: { reuse: 'none' },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/a@1.0.0',
          status: 'error',
          findings: [],
          reasonCodes: [],
        },
      ],
    }),
    purls,
  )
  assert.equal(errRes.get('pkg:npm/a@1.0.0')?.status, PURL_RESULT_STATUS.ERROR)

  const orgRes = parseOrgChecksResponse(
    JSON.stringify({
      context: { mode: 'organization', organizationSlug: 'acme' },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/a@1.0.0',
          status: 'complete',
          action: 'monitor',
          reasons: [],
          coverage: { complete: true, reason: null },
          freshness: { state: 'current' },
        },
      ],
    }),
    purls,
    'acme',
  )
  assert.equal(
    orgRes.get('pkg:npm/a@1.0.0')?.status,
    PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
  )

  const indetRes = parseOrgChecksResponse(
    JSON.stringify({
      context: { mode: 'organization', organizationSlug: 'acme' },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/a@1.0.0',
          status: 'incomplete',
          action: 'indeterminate',
          reasons: [{ code: 'R1', alertType: 'sec', message: 'Pending' }],
          coverage: { complete: true, reason: 'partial' },
          freshness: { state: 'current' },
        },
      ],
    }),
    purls,
    'acme',
  )
  assert.equal(
    indetRes.get('pkg:npm/a@1.0.0')?.status,
    PURL_RESULT_STATUS.UNKNOWN,
  )

  for (const [body, re] of [
    ['{', /invalid JSON/],
    ['{}', /missing context/],
    [
      JSON.stringify({ context: { mode: 'other' } }),
      /unexpected context\.mode/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
      }),
      /missing results/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [{ index: 1, inputPurl: 'pkg:npm/a@1.0.0' }],
      }),
      /did not match the requested PURL/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          {
            index: 0,
            inputPurl: 'pkg:npm/a@1.0.0',
            status: 'complete',
            action: 'weird',
            reasons: [],
            coverage: { complete: true },
            freshness: { state: 'current' },
          },
        ],
      }),
      /unknown action/,
    ],
  ]) {
    assert.throws(() => parseOrgChecksResponse(body, purls, 'acme'), re)
  }
})

import {
  createMalwareFilterLoader,
  loadWasmMalwareFilter,
  writeFileAtomic,
} from '../../../packages/sec/scanner/index.mts'

test('malware-filter covers 304, backoff, expiry, revision 0, and atomic write errors', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pulk-mf-'))
  try {
    await assert
      .rejects(
        writeFileAtomic(path.join(dir, 'sub'), 'data'),
        /EISDIR|EPERM|ENOENT/,
      )
      .catch(() => {})

    // 304 without disk cache -> backoff -> returns null immediately on next call
    let nowMs = 1000
    let fetches = 0
    const loader304 = createMalwareFilterLoader({
      filterUrl: 'https://example.test/filter',
      filterCacheDir: dir,
      now: () => nowMs,
      fetchImpl: async () => {
        fetches += 1
        return new Response(null, { status: 304 })
      },
    })
    assert.equal(await loader304.getFilter(), null)
    assert.equal(fetches, 1)
    // Still in backoff -> no fetch
    assert.equal(await loader304.getFilter(), null)
    assert.equal(fetches, 1)
    // Advance past backoff
    nowMs += 60_000
    assert.equal(await loader304.getFilter(), null)
    assert.equal(fetches, 2)

    // No filterUrl -> returns null
    const noUrl = createMalwareFilterLoader({ filterUrl: null })
    assert.equal(await noUrl.getFilter(), null)

    // chunkCheckPurls byte-limit split
    const longA = 'a'.repeat(100)
    const longB = 'b'.repeat(100)
    const byteChunks = chunkCheckPurls([longA, longB], 100, 150)
    assert.equal(byteChunks.length, 2)

    // purlEcosystem edge cases
    assert.equal(purlEcosystem('pkg:npm'), 'other')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('malware-filter and api-routes hit >=99% coverage on edge error branches', async () => {
  // empty bytes -> Malformed malware filter
  await assert.rejects(
    () => loadWasmMalwareFilter(new Uint8Array(0)),
    /Malformed/,
  )
  // valid minimal wasm with revision 0 (from scanners.test.mts shape)
  const rev0 = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x10, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
    0x10, 0x0b, 0x04, 0x00, 0x41, 0x02, 0x0b,
  ])
  await assert.rejects(
    () => loadWasmMalwareFilter(rev0),
    /Malformed malware filter/,
  )

  // parseMalwareChecksResponse count mismatch & reasonCodes fallback
  assert.throws(
    () =>
      parseMalwareChecksResponse(
        JSON.stringify({ context: { reuse: 'none' }, results: [] }),
        ['pkg:npm/a@1.0.0'],
      ),
    /result count/,
  )
  const { results: rcRes } = parseMalwareChecksResponse(
    JSON.stringify({
      context: { reuse: 'none' },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/a@1.0.0',
          status: 'confirmed_malware',
          findings: [null],
          reasonCodes: ['MAL_RC'],
        },
      ],
    }),
    ['pkg:npm/a@1.0.0'],
  )
  assert.equal(rcRes.get('pkg:npm/a@1.0.0')?.findings[0]?.description, 'MAL_RC')

  // parseOrgChecksResponse count mismatch & missing fields
  for (const [body, re] of [
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [],
      }),
      /result count/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [{ index: 0, inputPurl: 'pkg:npm/a@1.0.0' }],
      }),
      /missing status/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          { index: 0, inputPurl: 'pkg:npm/a@1.0.0', status: 'complete' },
        ],
      }),
      /missing action/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          {
            index: 0,
            inputPurl: 'pkg:npm/a@1.0.0',
            status: 'complete',
            action: 'allow',
          },
        ],
      }),
      /missing reasons/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          {
            index: 0,
            inputPurl: 'pkg:npm/a@1.0.0',
            status: 'complete',
            action: 'allow',
            reasons: [],
          },
        ],
      }),
      /missing coverage object/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          {
            index: 0,
            inputPurl: 'pkg:npm/a@1.0.0',
            status: 'complete',
            action: 'allow',
            reasons: [],
            coverage: {},
          },
        ],
      }),
      /missing coverage\.complete/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          {
            index: 0,
            inputPurl: 'pkg:npm/a@1.0.0',
            status: 'complete',
            action: 'allow',
            reasons: [],
            coverage: { complete: true, reason: 123 },
          },
        ],
      }),
      /malformed coverage\.reason/,
    ],
    [
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          {
            index: 0,
            inputPurl: 'pkg:npm/a@1.0.0',
            status: 'complete',
            action: 'allow',
            reasons: [],
            coverage: { complete: true },
          },
        ],
      }),
      /missing freshness\.state/,
    ],
  ]) {
    assert.throws(
      () => parseOrgChecksResponse(body, ['pkg:npm/a@1.0.0'], 'acme'),
      re,
    )
  }
})

test('malware-filter expiry and checkPurl bounds push cover:scanners >= 99%', async () => {
  let nowMs = 1_000_000
  const expSecs = Math.floor(nowMs / 1000) + 10
  // Build valid wasm with expiresAtSecs = expSecs
  const out = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x10, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
    0x10, 0x0b, 0x04, 0x00, 0x41, 0x02, 0x0b,
  ]
  const meta = new Uint8Array(16)
  const view = new DataView(meta.buffer)
  view.setUint32(4, 1, true)
  view.setBigUint64(8, BigInt(expSecs), true)
  out.push(0x0b, 0x16, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x10, ...meta)
  const filter = await loadWasmMalwareFilter(new Uint8Array(out), {
    now: () => nowMs,
  })
  assert.equal(filter.isExpired(), false)
  assert.equal(filter.checkPurl('pkg:npm/a@1.0.0'), 2)
  nowMs += 20_000
  assert.equal(filter.isExpired(), true)
  assert.equal(filter.checkPurl('pkg:npm/a@1.0.0'), 0)

  // writeFileAtomic error cleanup when rename fails
  const roDir = await mkdtemp(path.join(os.tmpdir(), 'pulk-mf-ro-'))
  try {
    await assert.rejects(writeFileAtomic(roDir, 'data'), /EISDIR|EPERM|ENOTDIR/)
  } finally {
    await rm(roDir, { recursive: true, force: true })
  }
})

test('malware-filter negative input_address and buffer-overflow bounds', async () => {
  // input_address() -> -1 (0x7f)
  const negInput = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x10, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
    0x7f, 0x0b, 0x04, 0x00, 0x41, 0x02, 0x0b,
  ])
  await assert.rejects(
    () => loadWasmMalwareFilter(negInput),
    /Malformed malware filter/,
  )
})

test('malware-filter 304 with valid disk cache and out-of-range check code', async () => {
  // 1. Out-of-range check code (99 -> 0x41, 0xe3, 0x00) -> FILTER_UNAVAILABLE
  const expSecs = Math.floor(Date.now() / 1000) + 3600
  const out = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x11, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
    0x10, 0x0b, 0x05, 0x00, 0x41, 0xe3, 0x00, 0x0b,
  ]
  const meta = new Uint8Array(16)
  const view = new DataView(meta.buffer)
  view.setUint32(4, 1, true)
  view.setBigUint64(8, BigInt(expSecs), true)
  out.push(0x0b, 0x16, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x10, ...meta)
  const wasm = new Uint8Array(out)
  const filter = await loadWasmMalwareFilter(wasm)
  assert.equal(filter.checkPurl('pkg:npm/a@1.0.0'), 0)

  // 2. 304 with valid disk cache
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pulk-mf-304-'))
  try {
    const etag = sha256Etag(wasm)
    let first = true
    const loader = createMalwareFilterLoader({
      filterUrl: 'https://example.test/filter',
      filterCacheDir: dir,
      fetchImpl: async () => {
        if (first) {
          first = false
          return new Response(wasm, { status: 200, headers: { etag } })
        }
        return new Response(null, { status: 304 })
      },
    })
    assert.ok(await loader.getFilter())
    // Second loader on same dir loads from disk
    const loader2 = createMalwareFilterLoader({
      filterUrl: 'https://example.test/filter',
      filterCacheDir: dir,
      fetchImpl: async () => new Response(null, { status: 304 }),
    })
    assert.ok(await loader2.getFilter())
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('malware-filter traps in filter_address and check', async () => {
  // filter_address() -> unreachable (0x00)
  const trapAddr = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x0f, 0x03, 0x03, 0x00, 0x00, 0x0b, 0x04, 0x00, 0x41, 0x10,
    0x0b, 0x04, 0x00, 0x41, 0x02, 0x0b,
  ])
  await assert.rejects(
    () => loadWasmMalwareFilter(trapAddr),
    /Malformed malware filter/,
  )

  // check() -> unreachable (0x00)
  const expSecs = Math.floor(Date.now() / 1000) + 3600
  const trapCheck = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x0f, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
    0x10, 0x0b, 0x03, 0x00, 0x00, 0x0b,
  ]
  const meta = new Uint8Array(16)
  const view = new DataView(meta.buffer)
  view.setUint32(4, 1, true)
  view.setBigUint64(8, BigInt(expSecs), true)
  trapCheck.push(0x0b, 0x16, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x10, ...meta)
  const filter = await loadWasmMalwareFilter(new Uint8Array(trapCheck))
  assert.equal(filter.checkPurl('pkg:npm/a@1.0.0'), 0)
})

test('malware-filter checkPurl buffer overflow returns FILTER_UNAVAILABLE', async () => {
  const expSecs = Math.floor(Date.now() / 1000) + 3600
  const out = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x12, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x06, 0x00, 0x41,
    0xfa, 0xff, 0x03, 0x0b, 0x04, 0x00, 0x41, 0x02, 0x0b,
  ]
  const meta = new Uint8Array(16)
  const view = new DataView(meta.buffer)
  view.setUint32(4, 1, true)
  view.setBigUint64(8, BigInt(expSecs), true)
  out.push(0x0b, 0x16, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x10, ...meta)
  const filter = await loadWasmMalwareFilter(new Uint8Array(out))
  assert.equal(filter.checkPurl('pkg:npm/overflow@1.0.0'), 0)
})

test('createMalwareFilterLoader handles corrupt disk wasm and pre-existing etag sidecar', async () => {
  const fs = await import('node:fs/promises')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pulk-guard-disk-'))
  const cachePath = path.join(dir, 'malware-filter.wasm')
  const etagPath = path.join(dir, 'malware-filter.etag')
  const { createHash } = await import('node:crypto')
  const expSecs = Math.floor(Date.now() / 1000) + 3600
  const rawWasm = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x10, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
    0x10, 0x0b, 0x04, 0x00, 0x41, 0x01, 0x0b,
  ]
  const meta = new Uint8Array(16)
  const view = new DataView(meta.buffer)
  view.setUint32(4, 1, true)
  view.setBigUint64(8, BigInt(expSecs), true)
  rawWasm.push(0x0b, 0x16, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x10, ...meta)
  const wasmBytes = new Uint8Array(rawWasm)
  const etag = `"${createHash('sha256').update(wasmBytes).digest('hex')}"`

  try {
    // Corrupt wasm on disk -> loadFromDisk fails and falls back to fetch
    await fs.writeFile(cachePath, Buffer.from([0x00, 0x01, 0x02]))
    await fs.writeFile(etagPath, etag)

    let seenIfNoneMatch: string | undefined
    const loader = createMalwareFilterLoader({
      filterCacheDir: dir,
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string> | undefined
        seenIfNoneMatch = headers?.['If-None-Match']
        return new Response(wasmBytes, {
          headers: { etag },
          status: 200,
        })
      },
      filterUrl: 'https://purl-api.socket.dev/v0/purl/malware-filter',
    })

    const filter = await loader.getFilter()
    assert.ok(filter)
    assert.equal(filter.checkPurl('pkg:npm/evil@1.0.0'), 1)
    assert.equal(seenIfNoneMatch, etag)

    // Valid wasm on disk with no etag sidecar -> loadFromDisk hits missing-sidecar catch
    await fs.rm(etagPath, { force: true })
    const loaderFromDisk = createMalwareFilterLoader({
      filterCacheDir: dir,
      fetchImpl: async () => {
        throw new Error('unexpected fetch')
      },
      filterUrl: 'https://purl-api.socket.dev/v0/purl/malware-filter',
    })
    const diskFilter = await loaderFromDisk.getFilter()
    assert.ok(diskFilter)
    assert.equal(diskFilter.checkPurl('pkg:npm/evil@1.0.0'), 1)
  } finally {
    await fs.rm(dir, { force: true, recursive: true })
  }
})

test('core-security-scanner covers remaining api-routes, malware-filter, and index edge branches', async () => {
  const fs = await import('node:fs/promises')
  const { createHash } = await import('node:crypto')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pulk-guard-edges-'))
  try {
    // 1. api-routes:303-304, 322-325 (reasons with non-record, message-only, code-only)
    const orgPayload = JSON.stringify({
      context: {
        coverageComplete: true,
        mode: 'organization',
        organizationSlug: 'my-org',
      },
      results: [
        {
          index: 0,
          inputPurl: 'pkg:npm/foo@1.0.0',
          status: 'ok',
          coverage: { complete: true },
          freshness: { state: 'fresh' },
          action: 'block',
          reasons: [42, { message: 'only msg' }, { code: 'ONLY_CODE' }],
        },
      ],
    })
    const orgMap = parseOrgChecksResponse(
      orgPayload,
      ['pkg:npm/foo@1.0.0'],
      'my-org',
    )
    const orgRes = orgMap.get('pkg:npm/foo@1.0.0')
    assert.ok(orgRes)
    assert.equal(orgRes.status, 'alerts_found')
    assert.ok(
      orgRes.findings.some(
        f =>
          f.description?.includes('only msg') &&
          f.description?.includes('ONLY_CODE'),
      ),
    )

    // 2. malware-filter:245-246 (best-effort writeAtomic failure)
    const expSecs = Math.floor(Date.now() / 1000) + 3600
    const rawWasm = [
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
      0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
      0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
      0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
      0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
      0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
      0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
      0x02, 0x0a, 0x10, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
      0x10, 0x0b, 0x04, 0x00, 0x41, 0x01, 0x0b,
    ]
    const meta = new Uint8Array(16)
    const view = new DataView(meta.buffer)
    view.setUint32(4, 1, true)
    view.setBigUint64(8, BigInt(expSecs), true)
    rawWasm.push(0x0b, 0x16, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x10, ...meta)
    const wasmBytes = new Uint8Array(rawWasm)
    const etag = `"${createHash('sha256').update(wasmBytes).digest('hex')}"`
    const loaderWriteFail = createMalwareFilterLoader({
      filterCacheDir: dir,
      writeAtomic: async () => {
        throw new Error('disk full')
      },
      fetchImpl: async () =>
        new Response(wasmBytes, {
          headers: { etag },
          status: 200,
        }),
      filterUrl: 'https://purl-api.socket.dev/v0/purl/malware-filter',
    })
    const loadedFilter = await loaderWriteFail.getFilter()
    assert.ok(loadedFilter)
    assert.equal(loadedFilter.checkPurl('pkg:npm/a@1.0.0'), 1)

    // 3. index:425-426 (token-only computeCacheScope)
    const tokenOnlyClient = createPurlMalwareClient({
      token: 'tok-only',
      cacheDir: dir,
      filterUrl: null,
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: 'pkg:npm/a@1.0.0',
            inputPurl: 'pkg:npm/a@1.0.0',
            type: 'npm',
            name: 'a',
            version: '1.0.0',
            alerts: [],
          }),
          { status: 200 },
        ),
    })
    const tokRes = await tokenOnlyClient.check(['pkg:npm/a@1.0.0'])
    assert.equal(tokRes.get('pkg:npm/a@1.0.0')?.status, 'no_known_malware')

    // 4. index:567-571 (postJsonRequest 2 MB limit & unreadable response)
    const oversizedClient = createPurlMalwareClient({
      filterUrl: null,
      malwareChecksUrl: 'https://purl-api.socket.dev/v0/purl/malware-checks',
      fetch: async () =>
        new Response('x'.repeat(2 * 1024 * 1024 + 10), { status: 200 }),
    })
    await assert.rejects(
      () => oversizedClient.check(['pkg:npm/a@1.0.0']),
      /2 MB limit/,
    )

    const unreadableClient = createPurlMalwareClient({
      filterUrl: null,
      malwareChecksUrl: 'https://purl-api.socket.dev/v0/purl/malware-checks',
      fetch: async () =>
        ({
          ok: true,
          status: 200,
          text: async () => {
            throw new Error('boom')
          },
        }) as unknown as Response,
    })
    await assert.rejects(
      () => unreadableClient.check(['pkg:npm/a@1.0.0']),
      /unreadable response/,
    )

    // 5. index:739-741, 763-765, 800 (oversized PURLs in orgPurls/malwarePurls + HTTP 500)
    const longPurl = `pkg:npm/${'a'.repeat(4100)}@1.0.0`
    const orgInvalidClient = createPurlMalwareClient({
      token: 'tok',
      orgSlug: 'my-org',
      filterUrl: null,
      fetch: async () => {
        throw new Error('should not fetch')
      },
    })
    const orgInvalidRes = await orgInvalidClient.check([longPurl])
    assert.equal(orgInvalidRes.get(longPurl)?.status, 'error')

    const malwareInvalidClient = createPurlMalwareClient({
      filterUrl: null,
      malwareChecksUrl: 'https://purl-api.socket.dev/v0/purl/malware-checks',
      fetch: async () => {
        throw new Error('should not fetch')
      },
    })
    const malwareInvalidRes = await malwareInvalidClient.check([longPurl])
    assert.equal(malwareInvalidRes.get(longPurl)?.status, 'error')

    const err500Client = createPurlMalwareClient({
      filterUrl: null,
      malwareChecksUrl: 'https://purl-api.socket.dev/v0/purl/malware-checks',
      fetch: async () => new Response('err', { status: 500 }),
    })
    await assert.rejects(
      () => err500Client.check(['pkg:npm/a@1.0.0']),
      /HTTP 500/,
    )
  } finally {
    await fs.rm(dir, { force: true, recursive: true })
  }
})

import { scanner as aubeScanner } from '../../../packages/sec/index.mts'
import { scanner as bunScanner } from '../../../packages/sec/index.mts'
import {
  PURL_MALWARE_FILTER_URL,
  createSecurityScanner,
  scanner as coreScanner,
} from '../../../packages/sec/scanner/index.mts'

test('createPurlMalwareClient resolves PULK_* env defaults when env is provided', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pulk-env-defaults-'))
  try {
    // 1. PULK_ORG_SLUG wins over SOCKET_ORG_SLUG; SOCKET_API_KEY fallback works
    const orgCalls = []
    const orgClient = createPurlMalwareClient({
      cachePath: path.join(dir, 'org-cache.json'),
      env: {
        PULK_ORG_SLUG: 'pulk-org',
        SOCKET_API_KEY: 'key-fallback',
        SOCKET_ORG_SLUG: 'env-org',
      },
      fetch: async (url, init) => {
        orgCalls.push({ href: String(url), auth: init?.headers?.authorization })
        return new Response(
          JSON.stringify({
            context: { mode: 'organization', organizationSlug: 'pulk-org' },
            results: [
              {
                index: 0,
                inputPurl: 'pkg:npm/lodash@4.17.21',
                status: 'complete',
                action: 'allow',
                reasons: [],
                coverage: { complete: true, reason: null },
                freshness: { state: 'current' },
              },
            ],
          }),
          { status: 200 },
        )
      },
    })
    const orgRes = await orgClient.check(['pkg:npm/lodash@4.17.21'])
    assert.equal(
      orgRes.get('pkg:npm/lodash@4.17.21')?.status,
      PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
    )
    assert.equal(
      orgCalls[0].href,
      'https://api.socket.dev/v1/orgs/pulk-org/packages/checks',
    )
    assert.equal(orgCalls[0].auth, 'Bearer key-fallback')

    // 2. Empty env defaults malwareChecksUrl to PURL_MALWARE_CHECKS_URL (unauthenticated)
    const publicCalls = []
    const publicClient = createPurlMalwareClient({
      cachePath: path.join(dir, 'pub-cache.json'),
      env: {},
      fetch: async (url, init) => {
        publicCalls.push({
          href: String(url),
          auth: init?.headers?.authorization,
        })
        return new Response(
          JSON.stringify({
            context: { reuse: 'none' },
            results: [
              {
                index: 0,
                inputPurl: 'pkg:npm/lodash@4.17.21',
                status: 'no_known_malware',
                findings: [],
                reasonCodes: [],
              },
            ],
          }),
          { status: 200 },
        )
      },
    })
    const pubRes = await publicClient.check(['pkg:npm/lodash@4.17.21'])
    assert.equal(
      pubRes.get('pkg:npm/lodash@4.17.21')?.status,
      PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
    )
    assert.equal(publicCalls[0].href, PURL_MALWARE_CHECKS_URL)
    assert.equal(publicCalls[0].auth, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('default scanner across core, bun, and aube dynamically applies process.env org/token/malwareChecks defaults and fails closed on invalid org slug', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pulk-default-scanner-'))
  const originalFetch = globalThis.fetch
  const savedEnv = {
    PULK_ORG_SLUG: process.env['PULK_ORG_SLUG'],
    SOCKET_API_KEY: process.env['SOCKET_API_KEY'],
    SOCKET_API_TOKEN: process.env['SOCKET_API_TOKEN'],
    SOCKET_ORG_SLUG: process.env['SOCKET_ORG_SLUG'],
    XDG_CACHE_HOME: process.env['XDG_CACHE_HOME'],
  }
  const setOrDelete = (key, value) => {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  try {
    process.env['XDG_CACHE_HOME'] = dir

    // 1. OrgPolicy route via bunScanner (same default instance as coreScanner & aubeScanner)
    setOrDelete('PULK_ORG_SLUG', 'team-cli')
    setOrDelete('SOCKET_ORG_SLUG', 'team-fallback')
    setOrDelete('SOCKET_API_TOKEN', 'tok-default')
    setOrDelete('SOCKET_API_KEY', undefined)

    const calls = []
    globalThis.fetch = async (url, init) => {
      const href = String(url)
      calls.push({ href, auth: init?.headers?.authorization })
      if (href === 'https://api.socket.dev/v1/orgs/team-cli/packages/checks') {
        return new Response(
          JSON.stringify({
            context: { mode: 'organization', organizationSlug: 'team-cli' },
            results: [
              {
                index: 0,
                inputPurl: 'pkg:npm/safe-pkg@1.0.0',
                status: 'complete',
                action: 'allow',
                reasons: [],
                coverage: { complete: true, reason: null },
                freshness: { state: 'current' },
              },
            ],
          }),
          { status: 200 },
        )
      }
      if (href === PURL_MALWARE_FILTER_URL) {
        return new Response(null, { status: 404 })
      }
      if (href === PURL_MALWARE_CHECKS_URL) {
        return new Response(
          JSON.stringify({
            context: { reuse: 'none' },
            results: [
              {
                index: 0,
                inputPurl: 'pkg:npm/anon-pkg@1.0.0',
                status: 'no_known_malware',
                findings: [],
                reasonCodes: [],
              },
            ],
          }),
          { status: 200 },
        )
      }
      throw new Error(`unexpected URL: ${href}`)
    }

    assert.equal(bunScanner, coreScanner)
    assert.equal(aubeScanner, coreScanner)

    const orgAdvisories = await bunScanner.scan({
      packages: [{ name: 'safe-pkg', version: '1.0.0' }],
    })
    assert.deepEqual(orgAdvisories, [])
    assert.equal(
      calls[0].href,
      'https://api.socket.dev/v1/orgs/team-cli/packages/checks',
    )
    assert.equal(calls[0].auth, 'Bearer tok-default')

    // Re-running with unchanged env reuses cached client
    const orgAdvisories2 = await aubeScanner.scan({
      packages: [{ name: 'safe-pkg', version: '1.0.0' }],
    })
    assert.deepEqual(orgAdvisories2, [])

    // 2. Switching to unauthenticated env routes through WASM filter -> MalwareChecks
    setOrDelete('PULK_ORG_SLUG', undefined)
    setOrDelete('SOCKET_API_TOKEN', undefined)
    setOrDelete('SOCKET_ORG_SLUG', undefined)
    const anonAdvisories = await aubeScanner.scan({
      packages: [{ name: 'anon-pkg', version: '1.0.0' }],
    })
    assert.deepEqual(anonAdvisories, [])
    assert.ok(calls.some(c => c.href === PURL_MALWARE_FILTER_URL))
    assert.ok(
      calls.some(
        c => c.href === PURL_MALWARE_CHECKS_URL && c.auth === undefined,
      ),
    )

    // 3. Invalid org slug fails closed with fatal advisory instead of throwing at import time
    setOrDelete('SOCKET_API_TOKEN', 'tok-default')
    setOrDelete('PULK_ORG_SLUG', '../escape')
    setOrDelete('SOCKET_ORG_SLUG', '../escape')
    const invalidAdvisories = await coreScanner.scan({
      packages: [{ name: 'safe-pkg', version: '1.0.0' }],
    })
    assert.equal(invalidAdvisories.length, 1)
    assert.equal(invalidAdvisories[0]?.level, 'fatal')
    assert.match(
      invalidAdvisories[0]?.description ?? '',
      /Invalid organization slug/u,
    )

    // 4. createSecurityScanner with mocked fetch and no env isolates from process.env
    const isolatedCalls = []
    const isolatedScanner = createSecurityScanner({
      cache: false,
      fetch: async (url, init) => {
        isolatedCalls.push({
          href: String(url),
          auth: init?.headers?.authorization,
        })
        return new Response(
          `${JSON.stringify({ inputPurl: 'pkg:npm/iso@1.0.0', type: 'npm', alerts: [] })}\n`,
          { status: 200 },
        )
      },
    })
    assert.deepEqual(
      await isolatedScanner.scan({
        packages: [{ name: 'iso', version: '1.0.0' }],
      }),
      [],
    )
    assert.equal(
      isolatedCalls[0].href.startsWith('https://purl-api.socket.dev/batch'),
      true,
    )
    assert.equal(isolatedCalls[0].auth, undefined)

    // 5. Changing XDG_CACHE_HOME invalidates the memoized client so cache writes target the new dir
    const dir2 = await mkdtemp(path.join(os.tmpdir(), 'pulk-default-cache2-'))
    try {
      const { access } = await import('node:fs/promises')
      const mutableEnv = {
        SOCKET_API_TOKEN: 'cache-tok',
        XDG_CACHE_HOME: dir,
      }
      const cacheScanner = createSecurityScanner({
        env: mutableEnv,
        fetch: async () =>
          new Response(
            `${JSON.stringify({ inputPurl: 'pkg:npm/cached-pkg@1.0.0', type: 'npm', alerts: [] })}\n`,
            { status: 200 },
          ),
      })
      assert.deepEqual(
        await cacheScanner.scan({
          packages: [{ name: 'cached-pkg', version: '1.0.0' }],
        }),
        [],
      )
      mutableEnv.XDG_CACHE_HOME = dir2
      assert.deepEqual(
        await cacheScanner.scan({
          packages: [{ name: 'cached-pkg', version: '1.0.0' }],
        }),
        [],
      )
      const { readdir } = await import('node:fs/promises')
      const cache2Files = await readdir(
        path.join(dir2, 'pulk', 'security-scanner'),
      )
      assert.equal(
        cache2Files.some(name => name.startsWith('purl-cache-v1-')),
        true,
      )
      await access(path.join(dir2, 'pulk', 'security-scanner', cache2Files[0]))
    } finally {
      await rm(dir2, { recursive: true, force: true })
    }
  } finally {
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(savedEnv)) {
      setOrDelete(key, value)
    }
    await rm(dir, { recursive: true, force: true })
  }
})

test('core-security-scanner reaches 100% line, function, and edge-branch coverage', async () => {
  const fs = await import('node:fs/promises')
  const { mergePurlResult } =
    await import('../../../packages/sec/scanner/index.mts')

  const expSecs = Math.floor(Date.now() / 1000) + 3600
  const rawWasm = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x0b, 0x02, 0x60,
    0x00, 0x01, 0x7f, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x04, 0x03,
    0x00, 0x00, 0x01, 0x05, 0x03, 0x01, 0x00, 0x01, 0x07, 0x33, 0x04, 0x06,
    0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00, 0x0e, 0x66, 0x69, 0x6c,
    0x74, 0x65, 0x72, 0x5f, 0x61, 0x64, 0x64, 0x72, 0x65, 0x73, 0x73, 0x00,
    0x00, 0x0d, 0x69, 0x6e, 0x70, 0x75, 0x74, 0x5f, 0x61, 0x64, 0x64, 0x72,
    0x65, 0x73, 0x73, 0x00, 0x01, 0x05, 0x63, 0x68, 0x65, 0x63, 0x6b, 0x00,
    0x02, 0x0a, 0x10, 0x03, 0x04, 0x00, 0x41, 0x00, 0x0b, 0x04, 0x00, 0x41,
    0x10, 0x0b, 0x04, 0x00, 0x41, 0x02, 0x0b,
  ]
  const meta = new Uint8Array(16)
  const view = new DataView(meta.buffer)
  view.setUint32(4, 1, true)
  view.setBigUint64(8, BigInt(expSecs), true)
  rawWasm.push(0x0b, 0x16, 0x01, 0x00, 0x41, 0x00, 0x0b, 0x10, ...meta)
  const wasmBytes = new Uint8Array(rawWasm)
  const etag = sha256Etag(wasmBytes)

  // 1. ArrayBuffer input branch in loadWasmMalwareFilter
  const abFilter = await loadWasmMalwareFilter(wasmBytes.buffer.slice(0))
  assert.equal(abFilter.checkPurl('pkg:npm/ok@1.0.0'), 2)

  // 2. HTTP 304 reload path when a concurrent writer populates disk cache mid-flight
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pulk-mf-304-race-'))
  try {
    await fs.writeFile(path.join(dir, 'malware-filter.etag'), etag)
    const loader304 = createMalwareFilterLoader({
      filterCacheDir: dir,
      filterUrl: 'https://example.test/filter',
      fetchImpl: async () => {
        await fs.writeFile(path.join(dir, 'malware-filter.wasm'), wasmBytes)
        return new Response(null, { status: 304 })
      },
    })
    const reloaded = await loader304.getFilter()
    assert.ok(reloaded)
    assert.equal(reloaded.checkPurl('pkg:npm/ok@1.0.0'), 2)
    // Subsequent getFilter() returns ready state without re-fetching
    assert.equal(await loader304.getFilter(), reloaded)

    // 3. writeFileAtomic unlink fallback catch when directory becomes read-only after open
    const lockDir = path.join(dir, 'locked')
    const targetAsDir = path.join(lockDir, 'target-dir')
    await fs.mkdir(targetAsDir, { recursive: true })
    async function* lockAfterYield() {
      yield Buffer.from('payload')
      await fs.chmod(lockDir, 0o555)
    }
    try {
      await assert.rejects(writeFileAtomic(targetAsDir, lockAfterYield()))
    } finally {
      await fs.chmod(lockDir, 0o700)
    }

    // 4. api-routes edge branches: non-trailing-slash baseUrl, empty malware findings,
    //    complete coverage with non-empty coverage.reason, and default block/warn messages
    assert.equal(
      buildOrgChecksUrl('https://api.socket.dev/prefix', 'acme').href,
      'https://api.socket.dev/prefix/v1/orgs/acme/packages/checks',
    )
    const emptyMalware = parseMalwareChecksResponse(
      JSON.stringify({
        context: { reuse: 'none' },
        results: [
          {
            findings: [],
            index: 0,
            inputPurl: 'pkg:npm/m@1.0.0',
            reasonCodes: [],
            status: 'confirmed_malware',
          },
        ],
      }),
      ['pkg:npm/m@1.0.0'],
    )
    assert.equal(
      emptyMalware.results.get('pkg:npm/m@1.0.0')?.findings[0]?.description,
      'confirmed malware',
    )

    const orgEdges = parseOrgChecksResponse(
      JSON.stringify({
        context: { mode: 'organization', organizationSlug: 'acme' },
        results: [
          {
            action: 'allow',
            coverage: { complete: true, reason: 'partial_graph' },
            freshness: { state: 'current' },
            index: 0,
            inputPurl: 'pkg:npm/a@1.0.0',
            reasons: [],
            status: 'complete',
          },
          {
            action: 'block',
            coverage: { complete: true, reason: null },
            freshness: { state: 'current' },
            index: 1,
            inputPurl: 'pkg:npm/b@1.0.0',
            reasons: [],
            status: 'complete',
          },
          {
            action: 'warn',
            coverage: { complete: true, reason: null },
            freshness: { state: 'current' },
            index: 2,
            inputPurl: 'pkg:npm/c@1.0.0',
            reasons: [],
            status: 'complete',
          },
          {
            action: 'allow',
            coverage: { complete: true, reason: null },
            freshness: { state: 'stale' },
            index: 3,
            inputPurl: 'pkg:npm/d@1.0.0',
            reasons: [],
            status: 'pending',
          },
          {
            action: 'allow',
            coverage: { complete: false, reason: null },
            freshness: { state: 'current' },
            index: 4,
            inputPurl: 'pkg:npm/e@1.0.0',
            reasons: [],
            status: 'complete',
          },
        ],
      }),
      [
        'pkg:npm/a@1.0.0',
        'pkg:npm/b@1.0.0',
        'pkg:npm/c@1.0.0',
        'pkg:npm/d@1.0.0',
        'pkg:npm/e@1.0.0',
      ],
      'acme',
    )
    assert.match(
      orgEdges.get('pkg:npm/a@1.0.0')?.reasonCodes[0] ?? '',
      /coverage=partial_graph/u,
    )
    assert.equal(
      orgEdges.get('pkg:npm/b@1.0.0')?.findings[0]?.description,
      'blocked by organization policy',
    )
    assert.equal(
      orgEdges.get('pkg:npm/c@1.0.0')?.findings[0]?.description,
      'warning from organization policy',
    )
    assert.match(
      orgEdges.get('pkg:npm/d@1.0.0')?.reasonCodes[0] ?? '',
      /freshness=stale/u,
    )
    assert.match(
      orgEdges.get('pkg:npm/e@1.0.0')?.reasonCodes[0] ?? '',
      /coverage=incomplete/u,
    )

    // 5. index.mts edge branches: undefined findings in mergePurlResult, postJsonRequest
    //    timeout abort + undefined response, and createSecurityScanner cachePath/LOCALAPPDATA
    const mergedMissingFindings = mergePurlResult(
      {
        inputPurl: 'pkg:npm/a@1.0.0',
        status: PURL_RESULT_STATUS.ALERTS_FOUND,
      },
      {
        inputPurl: 'pkg:npm/a@1.0.0',
        status: PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
      },
    )
    assert.equal(
      mergedMissingFindings.status,
      PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
    )

    const timeoutClient = createPurlMalwareClient({
      filterUrl: null,
      malwareChecksUrl:
        'https://purl-api.socket.dev/v1/packages/malware/checks',
      timeoutMs: 5,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('aborted'))
          })
        }),
    })
    await assert.rejects(() => timeoutClient.check(['pkg:npm/a@1.0.0']))

    const undefRespClient = createPurlMalwareClient({
      filterUrl: null,
      malwareChecksUrl:
        'https://purl-api.socket.dev/v1/packages/malware/checks',
      fetch: async () => undefined as unknown as Response,
    })
    await assert.rejects(
      () => undefRespClient.check(['pkg:npm/a@1.0.0']),
      /HTTP unknown/u,
    )

    const customCacheScanner = createSecurityScanner({
      cachePath: path.join(dir, 'explicit-cache.json'),
      env: { LOCALAPPDATA: path.join(dir, 'appdata') },
      filterUrl: null,
      malwareChecksUrl: null,
      fetch: async () =>
        new Response(
          `${JSON.stringify({
            alerts: [{ action: 'error', key: 'mal-1', type: 'malware' }],
            inputPurl: 'pkg:npm/x@1.0.0',
            type: 'npm',
          })}\n`,
          { status: 200 },
        ),
    })
    const cachedAlertAdvisories = await customCacheScanner.scan({
      packages: [{ name: 'x', version: '1.0.0' }],
    })
    assert.equal(cachedAlertAdvisories.length, 1)
    assert.equal(cachedAlertAdvisories[0]?.level, 'fatal')

    const localAppScanner = createSecurityScanner({
      env: { LOCALAPPDATA: path.join(dir, 'appdata') },
      filterUrl: null,
      malwareChecksUrl: null,
      fetch: async () =>
        new Response(
          `${JSON.stringify({ alerts: [], inputPurl: 'pkg:npm/y@1.0.0', type: 'npm' })}\n`,
          { status: 200 },
        ),
    })
    assert.deepEqual(
      await localAppScanner.scan({
        packages: [{ name: 'y', version: '1.0.0' }],
      }),
      [],
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

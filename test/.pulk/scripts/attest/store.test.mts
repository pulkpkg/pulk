import assert from 'node:assert/strict'
import test from 'node:test'

import {
  attestationBody,
  attestationsPath,
  parseAttestationId,
  parseRepoSlug,
  writeAttestation,
} from '../../../../.pulk/scripts/attest/store.mts'

test('attestationsPath and attestationBody construct API wire shapes', () => {
  assert.equal(
    attestationsPath('octo', 'pulk'),
    '/repos/octo/pulk/attestations',
  )
  const bundle = { mediaType: 'application/vnd.dev.sigstore.bundle.v0.3+json' }
  assert.deepEqual(attestationBody(bundle), { bundle })
})

test('parseRepoSlug splits valid owner/repo and rejects malformed slugs', () => {
  assert.deepEqual(parseRepoSlug('octo/pulk'), {
    owner: 'octo',
    repo: 'pulk',
  })
  assert.equal(parseRepoSlug('octo'), undefined)
  assert.equal(parseRepoSlug('octo/pulk/extra'), undefined)
  assert.equal(parseRepoSlug('/pulk'), undefined)
  assert.equal(parseRepoSlug('octo/'), undefined)
  assert.equal(parseRepoSlug('/'), undefined)
  assert.equal(parseRepoSlug(''), undefined)
})

test('parseAttestationId extracts non-empty string or numeric id', () => {
  assert.equal(parseAttestationId({ id: 'att-1' }), 'att-1')
  assert.equal(parseAttestationId({ id: 42 }), '42')
  assert.equal(parseAttestationId({ id: 0 }), '0')
  assert.equal(parseAttestationId({ id: '' }), undefined)
  assert.equal(parseAttestationId({ id: null }), undefined)
  assert.equal(parseAttestationId({ id: true }), undefined)
  assert.equal(parseAttestationId({}), undefined)
  assert.equal(parseAttestationId(undefined), undefined)
  assert.equal(parseAttestationId(null), undefined)
})

test('writeAttestation posts bundle and returns attestation id', async () => {
  const calls: Array<{ path: string; body: { bundle: unknown } }> = []
  const bundle = { dsseEnvelope: {} }

  const id = await writeAttestation({
    bundle,
    post: async (path, body) => {
      calls.push({ path, body })
      return { id: 98_765 }
    },
    slug: 'octo/pulk',
  })

  assert.equal(id, '98765')
  assert.deepEqual(calls, [
    {
      path: '/repos/octo/pulk/attestations',
      body: { bundle },
    },
  ])
})

test('writeAttestation throws on invalid slug or missing response id', async () => {
  await assert.rejects(
    () =>
      writeAttestation({
        bundle: {},
        post: async () => ({ id: '1' }),
        slug: 'bad-slug',
      }),
    { message: /Unusable repository "bad-slug"/ },
  )

  await assert.rejects(
    () =>
      writeAttestation({
        bundle: {},
        post: async () => ({}),
        slug: 'octo/pulk',
      }),
    {
      message:
        /\/repos\/octo\/pulk\/attestations accepted the attestation but returned no id/,
    },
  )
})

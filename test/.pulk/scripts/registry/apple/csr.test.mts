import assert from 'node:assert/strict'
import test from 'node:test'

import { buildCsrConfig } from '../../../../../.pulk/scripts/registry/apple/csr.mts'

test('buildCsrConfig formats an OpenSSL CSR config for a valid email', () => {
  const config = buildCsrConfig('release@example.com')
  assert.equal(
    config,
    [
      '[req]',
      'prompt = no',
      'distinguished_name = subject',
      '[subject]',
      'emailAddress = release@example.com',
      'CN = Pulk Inc. Developer ID',
      '',
    ].join('\n'),
  )
})

test('buildCsrConfig rejects invalid subject email addresses', () => {
  for (const invalid of [
    '',
    'not-an-email',
    ' release@example.com',
    `${'a'.repeat(246)}@pulk.dev`,
  ]) {
    assert.throws(
      () => buildCsrConfig(invalid),
      /APPLE_ID must contain an email/,
    )
  }
})

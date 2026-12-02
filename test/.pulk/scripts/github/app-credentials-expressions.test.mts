import assert from 'node:assert/strict'
import test from 'node:test'

import {
  normalizePayloadExpression,
  parsePayloadClientReference,
  parsePayloadCredentialReference,
} from '../../../../.pulk/scripts/github/app-credentials-expressions.mts'

test('normalizePayloadExpression handles non-strings, whitespace, and balanced quotes', () => {
  assert.equal(normalizePayloadExpression(undefined), undefined)
  assert.equal(normalizePayloadExpression(null), undefined)
  assert.equal(normalizePayloadExpression(42), undefined)
  assert.equal(normalizePayloadExpression({}), undefined)

  assert.equal(normalizePayloadExpression(''), '')
  assert.equal(normalizePayloadExpression('  plain  '), 'plain')
  assert.equal(normalizePayloadExpression('  "quoted"  '), 'quoted')
  assert.equal(normalizePayloadExpression("  'single'  "), 'single')
  assert.equal(normalizePayloadExpression('"unclosed'), '"unclosed')
  assert.equal(normalizePayloadExpression('\'mismatched"'), '\'mismatched"')
})

test('parsePayloadCredentialReference parses dot and bracket credential expressions', () => {
  assert.equal(parsePayloadCredentialReference(null), undefined)
  assert.equal(parsePayloadCredentialReference('not an expression'), undefined)
  assert.equal(
    parsePayloadCredentialReference('${{ env.PULK_PR_CLIENT_ID }}'),
    undefined,
  )
  assert.equal(
    parsePayloadCredentialReference('${{ secrets.OTHER_TOKEN }}'),
    undefined,
  )

  assert.deepEqual(
    parsePayloadCredentialReference('${{ secrets.PULK_PR_CLIENT_ID }}'),
    {
      context: 'secrets',
      name: 'PULK_PR_CLIENT_ID',
    },
  )
  assert.deepEqual(
    parsePayloadCredentialReference(
      "  '${{ vars.PULK_RELEASE_APP_PRIVATE_KEY }}'  ",
    ),
    {
      context: 'vars',
      name: 'PULK_RELEASE_APP_PRIVATE_KEY',
    },
  )
  assert.deepEqual(
    parsePayloadCredentialReference(
      "${{ secrets['PULK_ACTIONS_APP_PRIVATE_KEY'] }}",
    ),
    {
      context: 'secrets',
      name: 'PULK_ACTIONS_APP_PRIVATE_KEY',
    },
  )
  assert.deepEqual(
    parsePayloadCredentialReference('${{ vars[ "PULK_RELEASE_CLIENT_ID" ] }}'),
    {
      context: 'vars',
      name: 'PULK_RELEASE_CLIENT_ID',
    },
  )
  assert.deepEqual(
    parsePayloadCredentialReference('"${{ secrets.PULK_PR_CLIENT_ID }}'),
    {
      context: 'secrets',
      name: 'PULK_PR_CLIENT_ID',
    },
  )
})

test('parsePayloadClientReference parses direct and dual fallback client ID expressions', () => {
  assert.equal(parsePayloadClientReference(123), undefined)
  assert.equal(parsePayloadClientReference('${{ foo || bar }}'), undefined)

  assert.deepEqual(
    parsePayloadClientReference('${{ secrets.PULK_PR_CLIENT_ID }}'),
    {
      context: 'secrets',
      name: 'PULK_PR_CLIENT_ID',
    },
  )
  assert.deepEqual(
    parsePayloadClientReference('${{ vars.PULK_PR_CLIENT_ID }}'),
    {
      context: 'vars',
      name: 'PULK_PR_CLIENT_ID',
    },
  )

  assert.deepEqual(
    parsePayloadClientReference(
      '${{ secrets.PULK_PR_CLIENT_ID || vars.PULK_PR_CLIENT_ID }}',
    ),
    {
      context: 'dual',
      name: 'PULK_PR_CLIENT_ID',
    },
  )
  assert.deepEqual(
    parsePayloadClientReference(
      '${{ vars[\'PULK_RELEASE_CLIENT_ID\'] || secrets["PULK_RELEASE_CLIENT_ID"] }}',
    ),
    {
      context: 'dual-reversed',
      name: 'PULK_RELEASE_CLIENT_ID',
    },
  )

  assert.equal(
    parsePayloadClientReference(
      '${{ secrets.PULK_PR_CLIENT_ID || secrets.PULK_PR_CLIENT_ID }}',
    ),
    undefined,
  )
  assert.equal(
    parsePayloadClientReference(
      '${{ vars.PULK_PR_CLIENT_ID || vars.PULK_PR_CLIENT_ID }}',
    ),
    undefined,
  )
  assert.equal(
    parsePayloadClientReference(
      '${{ secrets.PULK_PR_CLIENT_ID || vars.PULK_RELEASE_CLIENT_ID }}',
    ),
    undefined,
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PULK_CLI_BIN,
  PULK_GUARD_BIN,
  PULK_GUARD_CLI_BIN,
  PULK_GUARD_NAME,
  PULK_GUARD_SHORT,
  PULK_NAME,
  PULK_ORG,
  PULK_PRIM_BIN,
  PULK_PRIM_NAME,
  PULK_SCOPE,
} from '../../../../.pulk/scripts/constants/product-names.mts'

test('canonical Pulk product names and bins are consistent', () => {
  assert.equal(PULK_NAME, 'Pulk')
  assert.equal(PULK_CLI_BIN, 'pulk')
  assert.equal(PULK_GUARD_NAME, 'Pulk Guard')
  assert.equal(PULK_GUARD_SHORT, 'PG')
  assert.equal(PULK_GUARD_BIN, 'pulk-guard')
  assert.equal(PULK_GUARD_CLI_BIN, 'pg')
  assert.equal(PULK_PRIM_NAME, 'Pulk Prim')
  assert.equal(PULK_PRIM_BIN, 'prim')
  assert.equal(PULK_ORG, 'pulkpkg')
  assert.equal(PULK_SCOPE, '@pulk')
})

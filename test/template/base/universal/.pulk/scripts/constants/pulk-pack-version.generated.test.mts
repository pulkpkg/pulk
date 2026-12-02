import assert from 'node:assert/strict'
import test from 'node:test'

import { PULK_PACK_VERSION } from '../../../../../../../template/base/universal/.pulk/scripts/constants/pulk-pack-version.generated.mts'

test('PULK_PACK_VERSION is a non-empty semver string', () => {
  assert.equal(typeof PULK_PACK_VERSION, 'string')
  assert.ok(PULK_PACK_VERSION.length > 0)
  assert.match(
    PULK_PACK_VERSION,
    /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,
  )
})

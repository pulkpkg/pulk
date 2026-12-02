import assert from 'node:assert/strict'
import test from 'node:test'

import { FALLOW_CHECK_SCRIPTS } from '../../../../.pulk/scripts/analysis/constants.mts'

test('FALLOW_CHECK_SCRIPTS defines deadcode and duplication script commands', () => {
  assert.deepEqual(FALLOW_CHECK_SCRIPTS, {
    'check:deadcode': 'node .pulk/scripts/analysis/fallow.mts deadcode',
    'check:duplication': 'node .pulk/scripts/analysis/fallow.mts duplication',
  })
})

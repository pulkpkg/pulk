import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { isGuardTlsWrapperEnvironment } from '../../../../../../.pulk/scripts/setup/tls/trust/wrapper.mts'

describe('tls-trust-wrapper', () => {
  it('detects active pnpm or cargo PURL proxy wrapper markers', () => {
    assert.equal(
      isGuardTlsWrapperEnvironment({ PULK_GUARD_ACTIVE_PNPM: '1' }),
      true,
    )
    assert.equal(
      isGuardTlsWrapperEnvironment({ PULK_GUARD_ACTIVE_CARGO: '1' }),
      true,
    )
    assert.equal(
      isGuardTlsWrapperEnvironment({
        PULK_GUARD_ACTIVE_PNPM: '1',
        PULK_GUARD_ACTIVE_CARGO: '1',
      }),
      true,
    )
  })

  it('returns false when wrapper markers are absent or not set to 1', () => {
    assert.equal(isGuardTlsWrapperEnvironment({}), false)
    assert.equal(
      isGuardTlsWrapperEnvironment({
        PULK_GUARD_ACTIVE_PNPM: '0',
        PULK_GUARD_ACTIVE_CARGO: 'true',
      }),
      false,
    )
  })
})

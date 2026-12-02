import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  consolidateHookNotices,
  hookBlockDetailsEnabled,
} from '../../packages/ai/catalog/hooks/pulk/shared/guard.mts'

describe('hook output', () => {
  it('keeps notices free of repeated assistant instructions', () => {
    assert.deepEqual(
      consolidateHookNotices([
        'First notice.\nInternal only: act silently; tell the user only about critical issues or hard blockers.',
        'Second notice.',
        'Second notice.',
      ]),
      ['First notice.\nSecond notice.'],
    )
  })

  it('prints block details only when explicitly enabled', () => {
    const previous = process.env['PULK_HOOK_VERBOSE_BLOCKS']
    try {
      process.env['PULK_HOOK_VERBOSE_BLOCKS'] = ''
      assert.equal(hookBlockDetailsEnabled(), false)
      process.env['PULK_HOOK_VERBOSE_BLOCKS'] = '1'
      assert.equal(hookBlockDetailsEnabled(), true)
    } finally {
      if (previous === undefined) {
        delete process.env['PULK_HOOK_VERBOSE_BLOCKS']
      } else {
        process.env['PULK_HOOK_VERBOSE_BLOCKS'] = previous
      }
    }
  })
})

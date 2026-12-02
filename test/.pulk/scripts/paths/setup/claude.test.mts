import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import { CLAUDE_SPEC_PATH } from '../../../../../.pulk/scripts/paths/setup/claude.mts'

test('CLAUDE_SPEC_PATH points to the claude setup config.json', () => {
  assert.equal(path.isAbsolute(CLAUDE_SPEC_PATH), true)
  assert.equal(
    CLAUDE_SPEC_PATH.endsWith(
      path.join('.pulk', 'scripts', 'setup', 'claude', 'config.json'),
    ),
    true,
  )
})

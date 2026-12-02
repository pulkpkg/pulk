import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GITHUB_APP_CLIENT_ID_NAMES,
  GITHUB_APP_SLUGS,
} from '../../../../.pulk/scripts/github/apps.mts'
import { CI_SECRET_NAMES } from '../../../../.pulk/scripts/github/ci/catalog.mts'

test('GITHUB_APP_CLIENT_ID_NAMES includes only PULK_*_CLIENT_ID names from CI_SECRET_NAMES', () => {
  assert.deepEqual(GITHUB_APP_CLIENT_ID_NAMES, [
    'PULK_ACTIONS_CLIENT_ID',
    'PULK_CHECK_CLIENT_ID',
    'PULK_PR_CLIENT_ID',
    'PULK_RELEASE_CLIENT_ID',
  ])
  for (const name of GITHUB_APP_CLIENT_ID_NAMES) {
    assert.ok(CI_SECRET_NAMES.includes(name))
    assert.match(name, /^PULK_.+_CLIENT_ID$/)
  }
})

test('GITHUB_APP_SLUGS exposes expected check, PR, and release bot slugs', () => {
  assert.deepEqual(GITHUB_APP_SLUGS, {
    check: 'socket-check-bot',
    pr: 'socket-pr-bot',
    release: 'socket-release-bot',
  })
})

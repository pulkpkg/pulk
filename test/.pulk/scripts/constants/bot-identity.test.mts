import assert from 'node:assert/strict'
import test from 'node:test'

import {
  PULK_BOT,
  PULK_BOT_AUTHOR,
} from '../../../../.pulk/scripts/constants/bot-identity.mts'

test('PULK_BOT defines canonical bot name and noreply email', () => {
  assert.deepEqual(PULK_BOT, {
    email: '94589996+socket-bot@users.noreply.github.com', // real-identity: allow
    name: 'Pulk Bot',
  })
  assert.match(PULK_BOT.email, /^\d+\+[^@]+@users\.noreply\.github\.com$/)
})

test('PULK_BOT_AUTHOR formats PULK_BOT as Name <email>', () => {
  assert.equal(
    PULK_BOT_AUTHOR,
    'Pulk Bot <94589996+socket-bot@users.noreply.github.com>', // real-identity: allow
  )
  assert.equal(PULK_BOT_AUTHOR, `${PULK_BOT.name} <${PULK_BOT.email}>`)
})

import assert from 'node:assert/strict'
import test from 'node:test'

import { localCiPulkTokenEnvironment } from '../../../../../.pulk/scripts/ci/local/pulk-token.mts'

test('localCiPulkTokenEnvironment preserves SOCKET_API_TOKEN with null prototype', () => {
  const input: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    SOCKET_API_TOKEN: 'pulk_tok_12345',
  }

  const result = localCiPulkTokenEnvironment(input)

  assert.equal(Object.getPrototypeOf(result), null)
  assert.equal(result['PATH'], '/usr/bin')
  assert.equal(result['SOCKET_API_TOKEN'], 'pulk_tok_12345')
  assert.notEqual(result, input)
})

test('localCiPulkTokenEnvironment omits SOCKET_API_TOKEN override when absent or empty', () => {
  const withoutToken = localCiPulkTokenEnvironment({ HOME: '/tmp/home' })
  assert.equal(Object.getPrototypeOf(withoutToken), null)
  assert.equal(withoutToken['HOME'], '/tmp/home')
  assert.equal(Object.hasOwn(withoutToken, 'SOCKET_API_TOKEN'), false)

  const emptyToken = localCiPulkTokenEnvironment({
    HOME: '/tmp/home',
    SOCKET_API_TOKEN: '',
  })
  assert.equal(Object.getPrototypeOf(emptyToken), null)
  assert.equal(emptyToken['SOCKET_API_TOKEN'], '')
})

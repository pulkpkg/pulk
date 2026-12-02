import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

import type { CredentialAddress } from '../../../../../.pulk/scripts/auth/types.mts'

interface KeychainMockState {
  writeCalls: Array<CredentialAddress & { value: string }>
  writeError?: Error | undefined
}

const MOCK_KEY = Symbol.for('pulk.test.authSocketKeychainMocks')

const mockState: KeychainMockState = {
  writeCalls: [],
  writeError: undefined,
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = mockState

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === 'mock:socket-keychain-store') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.authSocketKeychainMocks')]
          export async function writeSecret(entry) {
            state.writeCalls.push(entry)
            if (state.writeError) {
              throw state.writeError
            }
          }
        `,
      }
    }
    return nextLoad(url, context)
  },
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith('/.pulk/scripts/auth/socket/keychain.mts') &&
      specifier === '../keychain/store.mts'
    ) {
      return { shortCircuit: true, url: 'mock:socket-keychain-store' }
    }
    return nextResolve(specifier, context)
  },
})

const { writePulkManagedCredential } =
  await import('../../../../../.pulk/scripts/auth/socket/keychain.mts')

test.after(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[MOCK_KEY]
  hooks.deregister()
})

test('writePulkManagedCredential forwards entry to writeSecret', async () => {
  mockState.writeCalls.length = 0
  mockState.writeError = undefined
  const entry = {
    account: 'alice',
    service: 'alice/personal/crates/crates.io/api-token',
    value: 'crates-secret-token',
  }

  await writePulkManagedCredential(entry)

  assert.deepEqual(mockState.writeCalls, [entry])
})

test('writePulkManagedCredential propagates writeSecret errors', async () => {
  mockState.writeCalls.length = 0
  mockState.writeError = new Error('keychain unavailable')

  await assert.rejects(
    () =>
      writePulkManagedCredential({
        account: 'alice',
        service: 'svc',
        value: 'secret',
      }),
    { message: 'keychain unavailable' },
  )
})

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import { credentialBindingId } from '../../../../../.pulk/scripts/auth/identity.mts'
import type { CredentialOnePasswordSource } from '../../../../../.pulk/scripts/auth/one-password.mts'
import { createCredentialProfile } from '../../../../../.pulk/scripts/auth/profile.mts'
import { configurePulkTokenSource } from '../../../../../.pulk/scripts/auth/socket/setup.mts'
import { CREDENTIAL_PROFILE_SCHEMA_VERSION } from '../../../../../.pulk/scripts/auth/types.mts'
import type {
  CredentialBinding,
  CredentialLocalPrincipal,
  CredentialProfile,
  CredentialProfileActivation,
} from '../../../../../.pulk/scripts/auth/types.mts'

const PRINCIPAL: CredentialLocalPrincipal = {
  id: 'uid:1000',
  username: 'pulk-test-user',
}

const OTHER_PRINCIPAL: CredentialLocalPrincipal = {
  id: 'uid:2000',
  username: 'other-user',
}

const VAULT_ID = 'a'.repeat(26)
const ITEM_ID = 'b'.repeat(26)
const OP_ACCOUNT = 'c'.repeat(26)
const OP_REFERENCE = `op://${VAULT_ID}/${ITEM_ID}/api_token`

function expectedBinding(
  account = 'bot-account',
  realm = 'pulk-org',
  principal = PRINCIPAL,
): CredentialBinding {
  return {
    definitionId: 'socket-api-token',
    localPrincipal: principal,
    provider: 'socket',
    purpose: 'api-token',
    realm,
    scope: 'pulk-security',
    storage: 'managed-keychain',
    subject: { account, kind: 'user' },
  }
}

function profileWithBinding(
  binding: CredentialBinding,
  revision = 1,
): CredentialProfile {
  const bindingId = credentialBindingId(binding)
  return {
    bindings: [{ binding, bindingId, state: 'selected' }],
    identities: [],
    localPrincipal: binding.localPrincipal,
    revision,
    schemaVersion: CREDENTIAL_PROFILE_SCHEMA_VERSION,
    selections: [{ definitionId: binding.definitionId, bindingId }],
  }
}

test('configurePulkTokenSource creates profile, activates binding, and writes 1Password source', async () => {
  const binding = expectedBinding()
  const expectedId = credentialBindingId(binding)
  const writtenSources: CredentialOnePasswordSource[] = []
  const activations: CredentialProfileActivation[] = []
  const lockPaths: string[] = []
  let storedProfile: CredentialProfile | undefined

  const bindingId = await configurePulkTokenSource(
    {
      account: 'bot-account',
      realm: 'pulk-org',
      opAccount: OP_ACCOUNT,
      opReference: OP_REFERENCE,
    },
    {
      currentPrincipal: () => PRINCIPAL,
      profile: async () => storedProfile,
      lock: async (lockPath, operation) => {
        lockPaths.push(lockPath)
        return await operation()
      },
      activate: async activation => {
        activations.push(activation)
        storedProfile = {
          bindings: activation.bindings ?? [],
          identities: activation.identities ?? [],
          localPrincipal: activation.localPrincipal ?? PRINCIPAL,
          revision: activation.expectedRevision + 1,
          schemaVersion: CREDENTIAL_PROFILE_SCHEMA_VERSION,
          selections: activation.selections,
        }
        return storedProfile
      },
      sourceWrite: async source => {
        writtenSources.push(source)
      },
    },
  )

  assert.equal(bindingId, expectedId)
  assert.equal(lockPaths.length, 1)
  assert.match(lockPaths[0]!, new RegExp(`${expectedId}\\.json$`))
  assert.equal(activations.length, 1)
  assert.equal(activations[0]!.expectedRevision, 0)
  assert.deepEqual(writtenSources, [
    {
      account: OP_ACCOUNT,
      bindingId: expectedId,
      vault: VAULT_ID,
      item: ITEM_ID,
      field: 'api_token',
    },
  ])
})

test('configurePulkTokenSource skips activation when matching binding is already selected', async () => {
  const binding = expectedBinding()
  const expectedId = credentialBindingId(binding)
  const existingProfile = profileWithBinding(binding, 3)
  let activateCalls = 0
  const writtenSources: CredentialOnePasswordSource[] = []

  const bindingId = await configurePulkTokenSource(
    {
      account: 'bot-account',
      realm: 'pulk-org',
      opAccount: OP_ACCOUNT,
      opReference: OP_REFERENCE,
    },
    {
      currentPrincipal: () => PRINCIPAL,
      profile: async () => existingProfile,
      lock: async (_lockPath, operation) => await operation(),
      activate: async () => {
        activateCalls += 1
        return existingProfile
      },
      sourceWrite: async source => {
        writtenSources.push(source)
      },
    },
  )

  assert.equal(bindingId, expectedId)
  assert.equal(activateCalls, 0)
  assert.equal(writtenSources.length, 1)
  assert.equal(writtenSources[0]!.bindingId, expectedId)
})

test('configurePulkTokenSource rejects differing existing selection and invalid inputs', async () => {
  const otherBinding = expectedBinding('other-account', 'pulk-org')
  const otherProfile = profileWithBinding(otherBinding)

  await assert.rejects(
    () =>
      configurePulkTokenSource(
        {
          account: 'bot-account',
          realm: 'pulk-org',
          opAccount: OP_ACCOUNT,
          opReference: OP_REFERENCE,
        },
        {
          currentPrincipal: () => PRINCIPAL,
          profile: async () => otherProfile,
        },
      ),
    { message: /Pulk credential selection differs/ },
  )

  await assert.rejects(
    () =>
      configurePulkTokenSource(
        {
          account: 'bot-account',
          realm: 'pulk-org',
          opAccount: OP_ACCOUNT,
          opReference: OP_REFERENCE,
        },
        {
          currentPrincipal: () => OTHER_PRINCIPAL,
          profile: async () => otherProfile,
        },
      ),
    { message: /Credential owner mismatch/ },
  )

  await assert.rejects(
    () =>
      configurePulkTokenSource(
        {
          account: 'bot-account',
          realm: 'pulk-org',
          opAccount: OP_ACCOUNT,
          opReference: 'op://short/short/token',
        },
        {
          currentPrincipal: () => PRINCIPAL,
          profile: async () => undefined,
        },
      ),
    { message: /Credential source is invalid/ },
  )
})

test('configurePulkTokenSource rejects missing or mutated profile on re-read inside lock', async () => {
  const binding = expectedBinding()
  const otherBinding = expectedBinding('different-account', 'pulk-org')

  // Case 1: re-read inside lock returns undefined.
  let reads = 0
  await assert.rejects(
    () =>
      configurePulkTokenSource(
        {
          account: 'bot-account',
          realm: 'pulk-org',
          opAccount: OP_ACCOUNT,
          opReference: OP_REFERENCE,
        },
        {
          currentPrincipal: () => PRINCIPAL,
          profile: async () => {
            reads += 1
            return reads === 1 ? createCredentialProfile(PRINCIPAL) : undefined
          },
          lock: async (_lockPath, operation) => await operation(),
          activate: async () => profileWithBinding(binding),
        },
      ),
    { message: /Pulk credential selection changed/ },
  )

  // Case 2: re-read inside lock returns a different binding selection.
  reads = 0
  await assert.rejects(
    () =>
      configurePulkTokenSource(
        {
          account: 'bot-account',
          realm: 'pulk-org',
          opAccount: OP_ACCOUNT,
          opReference: OP_REFERENCE,
        },
        {
          currentPrincipal: () => PRINCIPAL,
          profile: async () => {
            reads += 1
            return reads === 1
              ? createCredentialProfile(PRINCIPAL)
              : profileWithBinding(otherBinding, 2)
          },
          lock: async (_lockPath, operation) => await operation(),
          activate: async () => profileWithBinding(binding),
        },
      ),
    { message: /Pulk credential selection changed/ },
  )

  // Case 3: re-read inside lock returns profile with mismatched principal binding.
  const spoofedProfile = profileWithBinding(
    expectedBinding('bot-account', 'pulk-org', OTHER_PRINCIPAL),
    2,
  )
  const matchingBindingIdProfile: CredentialProfile = {
    ...profileWithBinding(binding, 2),
    bindings: [
      {
        binding: expectedBinding('bot-account', 'pulk-org', PRINCIPAL),
        bindingId: credentialBindingId(binding),
        state: 'selected',
      },
    ],
  }
  reads = 0
  await assert.rejects(
    () =>
      configurePulkTokenSource(
        {
          account: 'bot-account',
          realm: 'pulk-org',
          opAccount: OP_ACCOUNT,
          opReference: OP_REFERENCE,
        },
        {
          currentPrincipal: () => PRINCIPAL,
          profile: async () => {
            reads += 1
            return reads === 1
              ? createCredentialProfile(PRINCIPAL)
              : {
                  ...matchingBindingIdProfile,
                  localPrincipal: spoofedProfile.localPrincipal,
                }
          },
          lock: async (_lockPath, operation) => await operation(),
          activate: async () => profileWithBinding(binding),
        },
      ),
    { message: /Credential profile owner is inconsistent/ },
  )

  // Case 4: re-read inside lock returns a profile with no selection.
  reads = 0
  await assert.rejects(
    () =>
      configurePulkTokenSource(
        {
          account: 'bot-account',
          realm: 'pulk-org',
          opAccount: OP_ACCOUNT,
          opReference: OP_REFERENCE,
        },
        {
          currentPrincipal: () => PRINCIPAL,
          profile: async () => {
            reads += 1
            return createCredentialProfile(PRINCIPAL)
          },
          lock: async (_lockPath, operation) => await operation(),
          activate: async () => profileWithBinding(binding),
        },
      ),
    { message: /Pulk credential selection changed/ },
  )
})

test('configurePulkTokenSource works with default dependencies in isolated temp state dir', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-socket-setup-'))
  const prevStateDir = process.env['PULK_STATE_DIR']
  process.env['PULK_STATE_DIR'] = dir
  t.after(() => {
    if (prevStateDir === undefined) {
      delete process.env['PULK_STATE_DIR']
    } else {
      process.env['PULK_STATE_DIR'] = prevStateDir
    }
    rmSync(dir, { recursive: true, force: true })
  })

  const bindingId = await configurePulkTokenSource({
    account: 'bot-account',
    realm: 'pulk-org',
    opAccount: OP_ACCOUNT,
    opReference: OP_REFERENCE,
  })

  assert.match(bindingId, /^[a-f0-9]{64}$/u)
  const profileFile = path.join(dir, 'credentials', 'profile.json')
  const sourceFile = path.join(
    dir,
    'credentials',
    'one-password',
    `${bindingId}.json`,
  )
  assert.equal(existsSync(profileFile), true)
  assert.equal(existsSync(sourceFile), true)
  const savedSource = JSON.parse(
    readFileSync(sourceFile, 'utf8'),
  ) as CredentialOnePasswordSource
  assert.equal(savedSource.bindingId, bindingId)
  assert.equal(savedSource.account, OP_ACCOUNT)
  assert.equal(savedSource.vault, VAULT_ID)
  assert.equal(savedSource.item, ITEM_ID)
  assert.equal(savedSource.field, 'api_token')
})

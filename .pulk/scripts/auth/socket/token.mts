import { safeProcessEnv } from '../../process/safe-env.mts'
import { readSecret } from '../keychain/store.mts'
import { buildCredentialAddress } from '../binding.mts'
import {
  assertCredentialProfileOwner,
  currentLocalPrincipal,
} from '../identity.mts'
import { persistManagedCredentialValue } from '../managed-value.mts'
import { CredentialOperationError } from '../operation-error.mts'
import { credentialDefinition } from '../catalog.mts'
import {
  isPulkTokenValue,
  readCredentialOnePasswordSource,
  readCredentialOnePasswordValue,
  readOnePasswordField,
} from '../one-password.mts'
import { secretResolversFromSetting } from '../resolvers.mts'
import type { SecretResolver } from '../resolvers.mts'
import type { OnePasswordFieldLookup } from '../one-password.mts'
import { readCredentialProfile } from '../profile.mts'
import {
  clearCredentialResolutionCache,
  selectCatalogCredential,
  withManagedCatalogCredentials,
} from '../resolve.mts'
import { writePulkManagedCredential } from './keychain.mts'
import { writeTokenToKeychain } from '../../setup/security/lib/token-storage.mts'
import type { CredentialOnePasswordSource } from '../one-password.mts'
import type { CredentialWriteOptions } from '../resolve.mts'
import type { CredentialBindingRecord } from '../types.mts'

const PULK_TOKEN_DEFINITION = 'socket-api-token'
const PULK_TOKEN_ONE_PASSWORD = credentialDefinition(
  PULK_TOKEN_DEFINITION,
)?.onePassword
// pulk-api-token-env: bootstrap -- normalize workflow credentials at the resolver boundary.
export const PULK_TOKEN_ENVIRONMENTS = [
  'SOCKET_API_TOKEN',
  'SOCKET_API_KEY',
] as const

export interface PulkTokenResolution {
  readonly token?: string | undefined
  readonly source?:
    | 'environment'
    | 'managed-keychain'
    | 'one-password'
    | 'secret-manager'
    | undefined
  readonly reason?: string | undefined
}

export interface PulkTokenOptions extends CredentialWriteOptions {
  readonly refresh?: boolean | undefined
  readonly allowOnePassword?: boolean | undefined
  readonly allowKeychain?: boolean | undefined
  readonly expectedBindingId?: string | undefined
  readonly sourceMetadata?:
    | ((bindingId: string) => Promise<CredentialOnePasswordSource | undefined>)
    | undefined
  readonly sourceValue?:
    | ((
        source: CredentialOnePasswordSource,
      ) => Promise<string | undefined> | string | undefined)
    | undefined
  readonly discoverValue?:
    | ((
        tags: readonly string[],
        fieldLabels: readonly string[],
      ) => Promise<string | undefined> | string | undefined)
    | undefined
  readonly secretResolvers?: readonly SecretResolver[] | undefined
  readonly writeToken?: ((token: string) => void | Promise<void>) | undefined
}

class PulkCredentialUnavailable extends Error {
  readonly reason: string
  constructor(reason: string) {
    super('Pulk credential unavailable')
    this.reason = reason
  }
}

async function selectedPulkCredential(
  config: PulkTokenOptions,
): Promise<CredentialBindingRecord> {
  const opts = { __proto__: null, ...config } as typeof config
  const profile = await (opts.profile ?? readCredentialProfile)()
  if (!profile) {
    throw new PulkCredentialUnavailable('profile-unavailable')
  }
  assertCredentialProfileOwner(
    profile,
    (opts.currentPrincipal ?? currentLocalPrincipal)(),
  )
  const selected = selectCatalogCredential(PULK_TOKEN_DEFINITION, profile)
  if (!selected) {
    throw new PulkCredentialUnavailable('binding-unavailable')
  }
  if (
    selected.binding.scope !== 'pulk-security' ||
    selected.binding.storage !== 'managed-keychain'
  ) {
    throw new PulkCredentialUnavailable('binding-storage-unavailable')
  }
  if (opts.expectedBindingId && selected.bindingId !== opts.expectedBindingId) {
    throw new PulkCredentialUnavailable('binding-changed')
  }
  return selected
}

async function assertSelectedPulkCredential(
  bindingId: string,
  config: PulkTokenOptions,
): Promise<void> {
  if ((await selectedPulkCredential(config)).bindingId !== bindingId) {
    throw new PulkCredentialUnavailable('binding-changed')
  }
}

function resolvePulkEnvironmentToken(
  config: PulkTokenOptions,
): PulkTokenResolution | undefined {
  const environment = config.env ?? safeProcessEnv() ?? {}
  for (const name of PULK_TOKEN_ENVIRONMENTS) {
    const value = environment[name]
    if (value) {
      return isPulkTokenValue(value)
        ? { token: value, source: 'environment' }
        : { reason: 'environment-invalid' }
    }
  }
  return undefined
}

async function readStoredPulkCredential(
  expected: CredentialBindingRecord,
  config: PulkTokenOptions,
): Promise<PulkTokenResolution | undefined> {
  const stored = await (config.read ?? readSecret)(
    buildCredentialAddress(expected.binding),
  )
  await assertSelectedPulkCredential(expected.bindingId, config)
  return isPulkTokenValue(stored) && !config.refresh
    ? { token: stored, source: 'managed-keychain' }
    : undefined
}

// The pulk's 1Password tag convention: `pulk` + provider + purpose.
const DEFAULT_DISCOVERY_TAGS = ['pulk', 'socket', 'api-token'] as const
const DISCOVERY_TAGS = PULK_TOKEN_ONE_PASSWORD?.tags ?? DEFAULT_DISCOVERY_TAGS
const DISCOVERY_FIELD_LABELS = ['token', 'credential', 'password'] as const

export async function resolvePulkApiToken(
  options: PulkTokenOptions = {},
): Promise<PulkTokenResolution> {
  const opts = { __proto__: null, ...options }
  const environment = resolvePulkEnvironmentToken(opts)
  if (environment !== undefined) {
    return environment
  }
  let failureReason = 'credential-operation-failed'
  let resolution: PulkTokenResolution
  try {
    const expected = await selectedPulkCredential(opts)
    if (opts.allowKeychain !== false) {
      failureReason = 'keychain-read-failed'
      const stored = await readStoredPulkCredential(expected, opts)
      if (stored !== undefined) {
        return stored
      }
    }
    if (!opts.allowOnePassword) {
      throw new PulkCredentialUnavailable('credential-absent')
    }
    const result = await withManagedCatalogCredentials(
      [PULK_TOKEN_DEFINITION],
      {
        ...opts,
        activateStored:
          opts.allowKeychain !== false && opts.allowOnePassword === true,
      },
      async selected => {
        const credential = selected[0]!
        if (credential.record.bindingId !== expected.bindingId) {
          throw new PulkCredentialUnavailable('binding-changed')
        }
        if (opts.allowKeychain !== false) {
          failureReason = 'keychain-read-failed'
          const stored = await (opts.read ?? readSecret)(credential.address)
          await assertSelectedPulkCredential(expected.bindingId, opts)
          if (isPulkTokenValue(stored) && !opts.refresh) {
            return {
              __proto__: null,
              token: stored,
              source: 'managed-keychain' as const,
            }
          }
        }
        failureReason = 'source-metadata-invalid'
        const source = await (
          opts.sourceMetadata ?? readCredentialOnePasswordSource
        )(expected.bindingId)
        if (!source || source.bindingId !== expected.bindingId) {
          throw new PulkCredentialUnavailable('source-unavailable')
        }
        failureReason = 'source-command-failed'
        const value = await (
          opts.sourceValue ?? readCredentialOnePasswordValue
        )(source)
        if (!isPulkTokenValue(value)) {
          throw new PulkCredentialUnavailable('source-unavailable')
        }
        await assertSelectedPulkCredential(expected.bindingId, opts)
        if (opts.allowKeychain === false) {
          return {
            __proto__: null,
            token: value,
            source: 'one-password' as const,
          }
        }
        clearCredentialResolutionCache()
        failureReason = 'keychain-write-failed'
        await persistManagedCredentialValue(credential.address, value, {
          ...opts,
          write: async entry => {
            failureReason = 'keychain-write-failed'
            return (opts.write ?? writePulkManagedCredential)(entry)
          },
          read: async address => {
            failureReason = 'keychain-readback-failed'
            return (opts.read ?? readSecret)(address)
          },
        })
        clearCredentialResolutionCache()
        await assertSelectedPulkCredential(expected.bindingId, opts)
        return {
          __proto__: null,
          token: value,
          source: 'one-password' as const,
        }
      },
    )
    await assertSelectedPulkCredential(expected.bindingId, opts)
    resolution = result
  } catch (error) {
    resolution = {
      reason:
        error instanceof PulkCredentialUnavailable
          ? error.reason
          : error instanceof CredentialOperationError
            ? error.code
            : failureReason,
    }
  }
  if (
    resolution.token === undefined &&
    opts.allowOnePassword === true &&
    FALLBACK_ELIGIBLE_REASONS.includes(
      resolution.reason as (typeof FALLBACK_ELIGIBLE_REASONS)[number],
    )
  ) {
    const fallback = await secretManagerFallback(opts)
    if (fallback !== undefined) {
      return fallback
    }
  }
  return resolution
}

// The fallback answers an absent or unselected binding. A selection switch or
// storage rejection is a concurrent-selection condition; never answer it.
const FALLBACK_ELIGIBLE_REASONS = [
  'binding-unavailable',
  'credential-absent',
  'profile-unavailable',
] as const

async function secretManagerFallback(
  config: PulkTokenOptions,
): Promise<PulkTokenResolution | undefined> {
  const opts = { __proto__: null, ...config } as PulkTokenOptions
  const lookup: OnePasswordFieldLookup = {
    tags: DISCOVERY_TAGS,
    fieldLabels:
      PULK_TOKEN_ONE_PASSWORD?.fieldLabels ?? DISCOVERY_FIELD_LABELS,
    ...(PULK_TOKEN_ONE_PASSWORD === undefined
      ? {}
      : {
          titlePatterns: PULK_TOKEN_ONE_PASSWORD.itemTitles,
          vault: PULK_TOKEN_ONE_PASSWORD.vault,
        }),
  }
  if (opts.secretResolvers !== undefined) {
    return await configuredSecretManagerFallback(
      opts,
      lookup,
      opts.secretResolvers,
    )
  }
  try {
    const { REPO_ROOT } = await import('../../paths.mts')
    return await configuredSecretManagerFallback(
      opts,
      lookup,
      await secretResolversFromSetting(REPO_ROOT),
    )
  } catch {
    // Settings unavailable: the default 1Password lookup still applies.
    return await onePasswordSecretFallback(opts, lookup)
  }
}

async function onePasswordSecretFallback(
  config: PulkTokenOptions,
  lookup: OnePasswordFieldLookup,
): Promise<PulkTokenResolution | undefined> {
  const opts = { __proto__: null, ...config } as PulkTokenOptions
  try {
    const discovered = opts.discoverValue
      ? await opts.discoverValue(lookup.tags, lookup.fieldLabels)
      : await readOnePasswordField(lookup)
    return await cacheSecretManagerValue(
      discovered,
      'one-password',
      opts.writeToken,
      opts.allowKeychain !== false,
    )
  } catch (error) {
    return isOnePasswordAuthPending(error)
      ? { reason: 'one-password-auth-pending' }
      : undefined
  }
}

async function configuredSecretManagerFallback(
  config: PulkTokenOptions,
  lookup: OnePasswordFieldLookup,
  resolvers: readonly SecretResolver[],
): Promise<PulkTokenResolution | undefined> {
  const opts = { __proto__: null, ...config } as PulkTokenOptions
  for (let index = 0, { length } = resolvers; index < length; index += 1) {
    const resolver = resolvers[index]!
    try {
      const discovered = opts.discoverValue
        ? await opts.discoverValue(lookup.tags, lookup.fieldLabels)
        : await resolver.discover(lookup)
      const result = await cacheSecretManagerValue(
        discovered,
        resolver.name === 'one-password' ? 'one-password' : 'secret-manager',
        opts.writeToken,
        opts.allowKeychain !== false,
      )
      if (result !== undefined) {
        return result
      }
    } catch (error) {
      if (isOnePasswordAuthPending(error)) {
        return { reason: 'one-password-auth-pending' }
      }
    }
  }
  return undefined
}

function isOnePasswordAuthPending(error: unknown): boolean {
  return (
    error instanceof CredentialOperationError &&
    error.code === 'one-password-auth-pending'
  )
}

async function cacheSecretManagerValue(
  value: unknown,
  source: 'one-password' | 'secret-manager',
  write?: ((token: string) => void | Promise<void>) | undefined,
  allowKeychain = true,
): Promise<PulkTokenResolution | undefined> {
  if (!isPulkTokenValue(value)) {
    return undefined
  }
  if (allowKeychain) {
    try {
      const persist = write ?? writeTokenToKeychain
      await persist(value)
    } catch {
      // The current lookup remains usable when local caching fails.
    }
  }
  return { token: value, source }
}

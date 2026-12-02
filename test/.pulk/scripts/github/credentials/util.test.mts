import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'

import { CI_SECRET_NAMES as REAL_CI_SECRET_NAMES } from '../../../../../.pulk/scripts/github/ci/catalog.mts'

const SECRET_NAMES_SYMBOL = Symbol.for(
  'pulk.test.githubCredentialsUtil.secretNames',
)
const globals = globalThis as Record<symbol, unknown>
globals[SECRET_NAMES_SYMBOL] = [...REAL_CI_SECRET_NAMES]

const catalogMockUrl = `data:text/javascript,${encodeURIComponent(`
const sym = Symbol.for('pulk.test.githubCredentialsUtil.secretNames')
export const CI_SECRET_NAMES = {
  includes(name) {
    return globalThis[sym].includes(name)
  },
}
`)}`

const hook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith(
        '/.pulk/scripts/github/credentials/util.mts',
      ) &&
      specifier === '../ci/catalog.mts'
    ) {
      return { shortCircuit: true, url: catalogMockUrl }
    }
    return nextResolve(specifier, context)
  },
})

after(() => {
  hook.deregister()
  delete globals[SECRET_NAMES_SYMBOL]
})

const { githubAppCredentialNames } =
  await import('../../../../../.pulk/scripts/github/credentials/util.mts')

test('githubAppCredentialNames returns null-prototype credential names for pr and release roles', () => {
  const prNames = githubAppCredentialNames('pr')
  assert.equal(Object.getPrototypeOf(prNames), null)
  assert.deepEqual(
    { ...prNames },
    {
      clientId: 'PULK_PR_CLIENT_ID',
      privateKey: 'PULK_PR_APP_PRIVATE_KEY',
    },
  )

  const releaseNames = githubAppCredentialNames('release')
  assert.equal(Object.getPrototypeOf(releaseNames), null)
  assert.deepEqual(
    { ...releaseNames },
    {
      clientId: 'PULK_RELEASE_CLIENT_ID',
      privateKey: 'PULK_RELEASE_APP_PRIVATE_KEY',
    },
  )

  const checkNames = githubAppCredentialNames('check')
  assert.equal(Object.getPrototypeOf(checkNames), null)
  assert.deepEqual(
    { ...checkNames },
    {
      clientId: 'PULK_CHECK_CLIENT_ID',
      privateKey: 'PULK_CHECK_APP_PRIVATE_KEY',
    },
  )
})

test('githubAppCredentialNames rejects unsupported roles', () => {
  assert.throws(
    () => githubAppCredentialNames('invalid' as 'pr'),
    /GitHub App credential role is invalid/,
  )
})

test('githubAppCredentialNames rejects undeclared credentials in CI catalog', t => {
  const original = globals[SECRET_NAMES_SYMBOL]
  t.after(() => {
    globals[SECRET_NAMES_SYMBOL] = original
  })

  globals[SECRET_NAMES_SYMBOL] = ['PULK_PR_CLIENT_ID']
  assert.throws(
    () => githubAppCredentialNames('pr'),
    /GitHub App credentials are undeclared/,
  )

  globals[SECRET_NAMES_SYMBOL] = []
  assert.throws(
    () => githubAppCredentialNames('release'),
    /GitHub App credentials are undeclared/,
  )
})

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  buildGitHubSecretsSettingsUrl,
  defaultExec,
  defaultReadTextFile,
  inspectGitHubSecretsStatus,
  listGitHubSecretNames,
  openSigningBrowserSession,
  parseGitHubScopeFlags,
  provisionGitHubEnvironmentSecrets,
  provisionGitHubSecrets,
  renderGitHubSecretCommands,
  resolveGitHubRepoMetadata,
  writeProtectedJsonFile,
} from '../../../../.pulk/scripts/registry/signing-browser.mts'

test('defaultReadTextFile and writeProtectedJsonFile read and safely write 0600 JSON outside git', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pulk-signing-browser-'))
  try {
    const outPath = path.join(dir, 'nested', 'secrets.json')
    const written = writeProtectedJsonFile(outPath, { KEY: 'VALUE' })
    assert.equal(written, outPath)
    assert.equal(statSync(written).mode & 0o777, 0o600)
    assert.match(defaultReadTextFile(written), /"KEY": "VALUE"/)
    assert.throws(
      () => writeProtectedJsonFile(path.join(process.cwd(), 'bad-secret.json'), { A: '1' }),
      /inside repository tree/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('defaultExec runs commands with and without stdin input', () => {
  const out = defaultExec(process.execPath, ['-e', 'console.log("ok")'])
  assert.equal(out.trim(), 'ok')
  const piped = defaultExec(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout)'],
    { input: 'hello' },
  )
  assert.equal(piped, 'hello')
})

test('openSigningBrowserSession supports agent-browser mode', async () => {
  const calls: string[][] = []
  const session = await openSigningBrowserSession(
    {
      driver: 'agent-browser',
      allowedOrigins: ['https://portal.azure.com'],
      group: 'azure-test',
      targetUrl: 'https://portal.azure.com',
      session: 'custom-session',
    },
    {
      exec: (_cmd, args) => {
        calls.push([...args])
        if (args.includes('eval')) {
          return JSON.stringify({ ok: true })
        }
        return ''
      },
    },
  )
  assert.equal(session.driver, 'agent-browser')
  await session.navigate('https://portal.azure.com/#next')
  assert.deepEqual(await session.evaluate('() => ({ ok: true })'), { ok: true })
  await session.click('#btn')
  await session.fill('#input', 'val')
  await assert.rejects(() => session.handoff('sign in'), /Interactive sign-in/)
  await session.close()
  assert.equal(calls.some(a => a.includes('close')), true)

  const fallback = await openSigningBrowserSession(
    {
      driver: 'agent-browser',
      allowedOrigins: ['https://portal.azure.com'],
      group: 'azure-default',
      targetUrl: 'https://portal.azure.com',
    },
    { exec: () => '' },
  )
  assert.equal(await fallback.evaluate('() => undefined'), undefined)
})

test('openSigningBrowserSession supports browse mode', async () => {
  let closed = false
  const session = await openSigningBrowserSession(
    {
      driver: 'browse',
      allowedOrigins: ['https://portal.azure.com'],
      group: 'azure-test',
      targetUrl: 'https://portal.azure.com',
    },
    {
      openBrowse: async () =>
        ({
          tabId: 1,
          navigate: async () => ({}),
          call: async () => ({ ok: true }),
          handoff: async () => ({ outcome: 'continued' }),
          close: async () => {
            closed = true
          },
        }) as never,
    },
  )
  assert.equal(session.driver, 'browse')
  await session.navigate('https://portal.azure.com/#next')
  assert.deepEqual(await session.evaluate('() => ({ ok: true })'), { ok: true })
  await session.click('#btn')
  await session.fill('#input', 'val')
  assert.equal(await session.handoff('sign in'), true)
  await session.close()
  assert.equal(closed, true)
})

test('parseGitHubScopeFlags parses env, repo, and org flags and validates errors', () => {
  const envFlags = parseGitHubScopeFlags(['--repo', 'acme-org/widget-cli'], 'sign-azure-artifact')
  assert.equal(envFlags.scope, 'env')
  assert.equal(envFlags.environment, 'sign-azure-artifact')

  const orgFlags = parseGitHubScopeFlags(
    ['--org', 'acme-org', '--repos', 'widget-cli,core-lib'],
    'sign-apple-developer-id',
  )
  assert.equal(orgFlags.scope, 'org')
  assert.equal(orgFlags.visibility, 'selected')
  assert.deepEqual(orgFlags.selectedRepos, ['widget-cli', 'core-lib'])

  assert.throws(
    () => parseGitHubScopeFlags(['--scope', 'invalid'], 'env'),
    /Invalid --scope/,
  )
  assert.throws(
    () => parseGitHubScopeFlags(['--visibility', 'bad'], 'env'),
    /Invalid --visibility/,
  )
  assert.throws(
    () => parseGitHubScopeFlags(['--scope', 'org'], 'env'),
    /Invalid GitHub organization/,
  )
  assert.throws(
    () => parseGitHubScopeFlags(['--scope', 'org', '--org', 'acme-org', '--visibility', 'selected'], 'env'),
    /require --repos/,
  )
})

test('buildGitHubSecretsSettingsUrl and renderGitHubSecretCommands support all scopes', () => {
  assert.equal(
    buildGitHubSecretsSettingsUrl({ scope: 'env', repoSlug: 'acme-org/widget-cli' }),
    'https://github.com/acme-org/widget-cli/settings/environments',
  )
  assert.equal(
    buildGitHubSecretsSettingsUrl({ scope: 'repo', repoSlug: 'acme-org/widget-cli' }),
    'https://github.com/acme-org/widget-cli/settings/secrets/actions',
  )
  assert.equal(
    buildGitHubSecretsSettingsUrl({ scope: 'org', org: 'acme-org' }),
    'https://github.com/organizations/acme-org/settings/secrets/actions',
  )

  assert.deepEqual(
    renderGitHubSecretCommands({ scope: 'repo', repoSlug: 'acme-org/widget-cli' }, ['A']),
    ['gh secret set A -R acme-org/widget-cli'],
  )
  assert.deepEqual(
    renderGitHubSecretCommands(
      { scope: 'org', org: 'acme-org', visibility: 'selected', selectedRepos: ['widget-cli'] },
      ['A'],
    ),
    ['gh secret set A --org acme-org --visibility selected --repos widget-cli'],
  )
  assert.deepEqual(
    renderGitHubSecretCommands({ scope: 'org', org: 'acme-org' }, ['A']),
    ['gh secret set A --org acme-org --visibility private'],
  )
  assert.throws(
    () =>
      renderGitHubSecretCommands(
        { scope: 'org', org: 'acme-org', visibility: 'selected', selectedRepos: [] },
        ['A'],
      ),
    /require --repos/,
  )
})

test('resolveGitHubRepoMetadata validates slug and parses gh output', () => {
  assert.throws(() => resolveGitHubRepoMetadata('bad slug'), TypeError)
  const meta = resolveGitHubRepoMetadata('acme-org/widget-cli', () =>
    JSON.stringify({
      owner: 'acme-org',
      ownerId: 303,
      repo: 'widget-cli',
      repoId: 404,
      isPrivate: false,
    }),
  )
  assert.equal(meta.repoId, 404)
  assert.throws(
    () =>
      resolveGitHubRepoMetadata('acme-org/widget-cli', () =>
        JSON.stringify({ owner: 'acme-org', ownerId: 0, repo: 'widget-cli', repoId: 0, isPrivate: false }),
      ),
    /Could not resolve/,
  )
})

test('listGitHubSecretNames and provisionGitHubSecrets handle env, repo, org, and errors', () => {
  assert.deepEqual(
    listGitHubSecretNames(
      { scope: 'repo', repoSlug: 'acme-org/widget-cli' },
      () => 'NAME\tUPDATED\nA\t2026-01-01\n\nB\t2026-01-01\n',
    ),
    ['A', 'B'],
  )

  const pubNames = provisionGitHubEnvironmentSecrets(
    {
      repoSlug: 'acme-org/widget-cli',
      isPrivate: false,
      environment: 'sign-azure-artifact',
      secrets: { A: '1', B: '2' },
    },
    (_cmd, args) => {
      if (args.includes('deployment-branch-policies')) {
        throw new Error('already exists')
      }
      if (args[0] === 'secret' && args[1] === 'list') {
        return 'A\nB\n'
      }
      return ''
    },
  )
  assert.deepEqual(pubNames, ['A', 'B'])

  const pubClean = provisionGitHubEnvironmentSecrets(
    {
      repoSlug: 'acme-org/widget-cli',
      isPrivate: false,
      environment: 'sign-azure-artifact',
      secrets: { A: '1' },
    },
    (_cmd, args) => (args[0] === 'secret' && args[1] === 'list' ? 'A\n' : ''),
  )
  assert.deepEqual(pubClean, ['A'])

  const privNames = provisionGitHubSecrets(
    {
      scope: 'env',
      repoSlug: 'private-org/private-app',
      isPrivate: true,
      environment: 'sign-azure-artifact',
      secrets: { A: '1' },
    },
    (_cmd, args) => (args[0] === 'secret' && args[1] === 'list' ? 'A\n' : ''),
  )
  assert.deepEqual(privNames, ['A'])

  assert.deepEqual(
    provisionGitHubSecrets(
      { scope: 'repo', repoSlug: 'acme-org/widget-cli', secrets: { R: '1' } },
      (_cmd, args) => (args[0] === 'secret' && args[1] === 'list' ? 'R\n' : ''),
    ),
    ['R'],
  )

  assert.deepEqual(
    provisionGitHubSecrets(
      {
        scope: 'org',
        org: 'acme-org',
        visibility: 'selected',
        selectedRepos: ['widget-cli'],
        secrets: { O: '1' },
      },
      (_cmd, args) => (args[0] === 'secret' && args[1] === 'list' ? 'O\n' : ''),
    ),
    ['O'],
  )

  assert.throws(
    () =>
      provisionGitHubSecrets(
        {
          scope: 'org',
          org: 'acme-org',
          visibility: 'selected',
          selectedRepos: [],
          secrets: { O: '1' },
        },
        () => '',
      ),
    /require --repos/,
  )

  assert.throws(
    () =>
      provisionGitHubSecrets(
        { scope: 'repo', repoSlug: 'acme-org/widget-cli', secrets: { MISSING_KEY: '1' } },
        () => '',
      ),
    /was not found/,
  )
})

test('inspectGitHubSecretsStatus handles signed-in and handoff flows', async () => {
  let evals = 0
  const status = await inspectGitHubSecretsStatus(
    {
      scope: 'org',
      org: 'acme-org',
      expectedSecrets: ['A', 'B'],
      driver: 'browse',
    },
    {
      exec: () => 'A\n',
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => {
          evals += 1
          return evals === 1
            ? { signedIn: false, bodyText: '' }
            : { signedIn: true, bodyText: 'A' }
        },
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
    },
  )
  assert.equal(status.signedIn, true)
  assert.deepEqual(status.configuredSecrets, ['A'])
  assert.deepEqual(status.missingSecrets, ['B'])
  assert.deepEqual(status.visibleOnPage, ['A'])

  const declined = await inspectGitHubSecretsStatus(
    {
      scope: 'repo',
      repoSlug: 'acme-org/widget-cli',
      expectedSecrets: ['A'],
      driver: 'browse',
    },
    {
      exec: () => '',
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => ({ signedIn: false, bodyText: '' }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => false,
        close: async () => {},
      }),
    },
  )
  assert.equal(declined.signedIn, false)
})

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import test from 'node:test'

import {
  AZURE_FEDERATED_AUDIENCE,
  AZURE_FEDERATED_ISSUER,
  AZURE_PORTAL_SIGNING_URL,
  AZURE_SIGNING_SECRET_NAMES,
  buildAzureFederatedSubject,
  checkAzurePortalStatus,
  ensureAzureFederatedCredential,
  main,
  renderAzureSigningPlan,
  setupAzureRepoSigning,
} from '../../../../../.pulk/scripts/registry/azure/artifact-signing.mts'

test('AZURE_PORTAL_SIGNING_URL uses the working Artifact Signing browse blade', () => {
  assert.equal(
    AZURE_PORTAL_SIGNING_URL,
    'https://portal.azure.com/#browse/Microsoft.CodeSigning%2FcodeSigningAccounts',
  )
})

test('buildAzureFederatedSubject formats durable GitHub OIDC subject and rejects invalid inputs', () => {
  assert.equal(
    buildAzureFederatedSubject({
      environment: 'sign-azure-artifact',
      owner: 'acme-org',
      ownerId: 101,
      repo: 'widget-cli',
      repoId: 202,
    }),
    'repo:acme-org@101/widget-cli@202:environment:sign-azure-artifact',
  )
  assert.throws(
    () =>
      buildAzureFederatedSubject({
        environment: 'sign-azure-artifact',
        owner: 'bad owner',
        ownerId: 101,
        repo: 'widget-cli',
        repoId: 1,
      }),
    TypeError,
  )
  assert.throws(
    () =>
      buildAzureFederatedSubject({
        environment: 'sign-azure-artifact',
        owner: 'acme-org',
        ownerId: '0',
        repo: 'widget-cli',
        repoId: 1,
      }),
    TypeError,
  )
})

test('renderAzureSigningPlan supports env, repo, and org scopes', () => {
  const envPlan = renderAzureSigningPlan({
    environment: 'sign-azure-artifact',
    owner: 'acme-org',
    ownerId: 101,
    repo: 'widget-cli',
    repoId: 202,
  })
  assert.match(envPlan, new RegExp(AZURE_FEDERATED_ISSUER))
  assert.match(envPlan, new RegExp(AZURE_FEDERATED_AUDIENCE))
  for (const secretName of AZURE_SIGNING_SECRET_NAMES) {
    assert.match(envPlan, new RegExp(`gh secret set ${secretName}`))
  }

  const orgPlan = renderAzureSigningPlan({
    environment: 'sign-azure-artifact',
    owner: 'acme-org',
    ownerId: 1,
    repo: 'widget-cli',
    repoId: 1,
    scope: 'org',
    org: 'acme-org',
    visibility: 'selected',
    selectedRepos: ['widget-cli'],
  })
  assert.match(orgPlan, /--org acme-org --visibility selected --repos widget-cli/)
  assert.match(orgPlan, /environment: sign-azure-artifact/)

  const repoPlan = renderAzureSigningPlan({
    environment: 'sign-azure-artifact',
    owner: 'acme-org',
    ownerId: 1,
    repo: 'widget-cli',
    repoId: 1,
    scope: 'repo',
  })
  assert.match(repoPlan, /Repository secrets/)
})

test('checkAzurePortalStatus handles signed-in and handoff flows', async () => {
  let calls = 0
  const status = await checkAzurePortalStatus(
    { driver: 'browse' },
    {
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => {
          calls += 1
          return calls === 1
            ? { signedIn: false, url: 'https://login.microsoftonline.com', title: 'Sign in' }
            : { signedIn: true, url: AZURE_PORTAL_SIGNING_URL, title: 'Artifact Signing' }
        },
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
    },
  )
  assert.equal(status.signedIn, true)
  assert.equal(status.driver, 'browse')
})

test('ensureAzureFederatedCredential handles create, update, and skip', () => {
  assert.equal(
    ensureAzureFederatedCredential(
      {
        appId: 'app-1',
        credentialName: 'pulk-sign-azure-artifact',
        subject: 'repo:acme-org@1/pulk@1:environment:sign-azure-artifact',
      },
      () => '[]',
    ),
    'created',
  )
  assert.equal(
    ensureAzureFederatedCredential(
      {
        appId: 'app-1',
        credentialName: 'pulk-sign-azure-artifact',
        subject: 'repo:acme-org@1/pulk@1:environment:sign-azure-artifact',
      },
      () =>
        JSON.stringify([
          {
            name: 'pulk-sign-azure-artifact',
            issuer: AZURE_FEDERATED_ISSUER,
            subject: 'repo:acme-org@1/pulk@1:environment:sign-azure-artifact',
          },
        ]),
    ),
    'skipped',
  )
  assert.equal(
    ensureAzureFederatedCredential(
      {
        appId: 'app-1',
        credentialName: 'pulk-sign-azure-artifact',
        subject: 'repo:acme-org@1/pulk@2:environment:sign-azure-artifact',
      },
      () =>
        JSON.stringify([
          {
            name: 'pulk-sign-azure-artifact',
            issuer: AZURE_FEDERATED_ISSUER,
            subject: 'repo:acme-org@1/pulk@1:environment:sign-azure-artifact',
          },
        ]),
    ),
    'updated',
  )
})

test('setupAzureRepoSigning supports dry-run and --apply across env, repo, and org', async () => {
  const dryOrg = await setupAzureRepoSigning(
    {
      repoSlug: 'owner/repo',
      environment: 'sign-azure-artifact',
      scope: 'org',
      org: 'acme-org',
      driver: 'browse',
      apply: false,
    },
  )
  assert.equal(dryOrg.dryRun, true)
  assert.equal(dryOrg.scope, 'org')
  assert.equal(dryOrg.subject, '')

  for (const scope of ['env', 'repo', 'org'] as const) {
    const applied = await setupAzureRepoSigning(
      {
        repoSlug: 'acme-org/widget-cli',
        environment: 'sign-azure-artifact',
        scope,
        org: 'acme-org',
        driver: 'browse',
        apply: true,
        envFile: '/tmp/azure.json',
        env: {},
      },
      {
        resolveRepo: () => ({
          owner: 'acme-org',
          ownerId: 303,
          repo: 'widget-cli',
          repoId: 404,
          isPrivate: false,
        }),
        readFile: () =>
          JSON.stringify({
            AZURE_TENANT_ID: 't',
            AZURE_CLIENT_ID: 'c',
            AZURE_SUBSCRIPTION_ID: 's',
            AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME: 'acme-signing',
            AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME: 'acme-profile',
          }),
        ensureFic: () => 'created',
        openSession: async () => ({
          driver: 'browse',
          navigate: async () => {},
          evaluate: async () => ({ signedIn: true, url: AZURE_PORTAL_SIGNING_URL, title: 'Azure' }),
          click: async () => {},
          fill: async () => {},
          handoff: async () => true,
          close: async () => {},
        }),
        provisionGitHubSecrets: () => [...AZURE_SIGNING_SECRET_NAMES],
      },
    )
    assert.equal(applied.dryRun, false)
    assert.equal(applied.scope, scope)
    assert.equal(applied.secretNames.length, 6)
  }

  const manualFic = await setupAzureRepoSigning(
    {
      repoSlug: 'acme-org/widget-cli',
      environment: 'sign-azure-artifact',
      driver: 'browse',
      apply: true,
      env: {
        AZURE_TENANT_ID: 't',
        AZURE_CLIENT_ID: 'c',
        AZURE_SUBSCRIPTION_ID: 's',
        AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME: 'acme-signing',
        AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME: 'acme-profile',
      },
    },
    {
      resolveRepo: () => ({
        owner: 'acme-org',
        ownerId: 1,
        repo: 'widget-cli',
        repoId: 1,
        isPrivate: false,
      }),
      ensureFic: () => {
        throw new Error('az not logged in')
      },
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => ({ signedIn: true, url: AZURE_PORTAL_SIGNING_URL, title: 'Azure' }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
      provisionGitHubSecrets: () => [...AZURE_SIGNING_SECRET_NAMES],
    },
  )
  assert.equal(manualFic.ficStatus, 'manual')

  await assert.rejects(
    () =>
      setupAzureRepoSigning(
        {
          repoSlug: 'acme-org/widget-cli',
          environment: 'sign-azure-artifact',
          driver: 'browse',
          apply: true,
          env: {
            AZURE_TENANT_ID: 't',
            AZURE_CLIENT_ID: 'c',
            AZURE_SUBSCRIPTION_ID: 's',
            AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME: 'acme-signing',
            AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME: 'acme-profile',
          },
        },
        {
          resolveRepo: () => ({
            owner: 'acme-org',
            ownerId: 1,
            repo: 'widget-cli',
            repoId: 1,
            isPrivate: false,
          }),
          ensureFic: () => {
            throw new Error('az not logged in')
          },
          openSession: async () => ({
            driver: 'browse',
            navigate: async () => {},
            evaluate: async () => ({ signedIn: true, url: AZURE_PORTAL_SIGNING_URL, title: 'Azure' }),
            click: async () => {},
            fill: async () => {},
            handoff: async () => false,
            close: async () => {},
          }),
        },
      ),
    /Federated Credential handoff did not complete/,
  )

  await assert.rejects(
    () =>
      setupAzureRepoSigning(
        {
          repoSlug: 'acme-org/widget-cli',
          environment: 'sign-azure-artifact',
          driver: 'browse',
          apply: true,
          env: {},
        },
        {
          resolveRepo: () => ({
            owner: 'acme-org',
            ownerId: 1,
            repo: 'widget-cli',
            repoId: 1,
            isPrivate: false,
          }),
          openSession: async () => ({
            driver: 'browse',
            navigate: async () => {},
            evaluate: async () => ({ signedIn: false, url: 'https://login.microsoftonline.com', title: 'Login' }),
            click: async () => {},
            fill: async () => {},
            handoff: async () => false,
            close: async () => {},
          }),
        },
      ),
    /handoff did not complete/,
  )

  await assert.rejects(
    () =>
      setupAzureRepoSigning(
        {
          repoSlug: 'acme-org/widget-cli',
          environment: 'sign-azure-artifact',
          driver: 'browse',
          apply: true,
          env: {},
        },
        {
          resolveRepo: () => ({
            owner: 'acme-org',
            ownerId: 1,
            repo: 'widget-cli',
            repoId: 1,
            isPrivate: false,
          }),
          openSession: async () => ({
            driver: 'browse',
            navigate: async () => {},
            evaluate: async () => ({ signedIn: false, url: 'https://login.microsoftonline.com', title: 'Login' }),
            click: async () => {},
            fill: async () => {},
            handoff: async () => true,
            close: async () => {},
          }),
        },
      ),
    /Missing AZURE_TENANT_ID/,
  )
})

test('main handles --help, plan, status, secrets, setup, and CLI entrypoint', async () => {
  assert.equal(await main(['--help']), 0)
  assert.equal(await main(['plan', '--repo', 'acme-org/widget-cli', '--json']), 0)
  assert.equal(await main(['plan', '--repo', 'acme-org/widget-cli']), 0)
  assert.equal(
    await main(['status', '--agent-browser', '--json'], {
      openSession: async () => ({
        driver: 'agent-browser',
        navigate: async () => {},
        evaluate: async () => ({ signedIn: true, url: AZURE_PORTAL_SIGNING_URL, title: 'Azure' }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
    }),
    0,
  )
  assert.equal(
    await main(['status'], {
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => ({ signedIn: false, url: 'https://login.microsoftonline.com', title: 'Login' }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => false,
        close: async () => {},
      }),
    }),
    1,
  )
  assert.equal(
    await main(['secrets', '--scope', 'repo', '--repo', 'acme-org/widget-cli', '--json'], {
      exec: () => AZURE_SIGNING_SECRET_NAMES.join('\n'),
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => ({ signedIn: true, bodyText: AZURE_SIGNING_SECRET_NAMES.join(' ') }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
    }),
    0,
  )
  assert.equal(
    await main(['secrets', '--scope', 'org', '--org', 'acme-org'], {
      exec: () => '',
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => ({ signedIn: true, bodyText: '' }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
    }),
    1,
  )
  assert.equal(
    await main(['setup', '--repo', 'acme-org/widget-cli', '--json'], {
      resolveRepo: () => ({
        owner: 'acme-org',
        ownerId: 1,
        repo: 'widget-cli',
        repoId: 1,
        isPrivate: false,
      }),
    }),
    0,
  )
  assert.equal(
    await main(['setup', '--repo', 'acme-org/widget-cli'], {
      resolveRepo: () => ({
        owner: 'acme-org',
        ownerId: 1,
        repo: 'widget-cli',
        repoId: 1,
        isPrivate: false,
      }),
    }),
    0,
  )

  const cliOut = execFileSync(
    process.execPath,
    ['.pulk/scripts/registry/azure/artifact-signing.mts', 'plan', '--json'],
    { encoding: 'utf8' },
  )
  assert.match(cliOut, /AZURE_TENANT_ID/)

  const cliErr = spawnSync(
    process.execPath,
    ['.pulk/scripts/registry/azure/artifact-signing.mts', 'plan', '--scope', 'bad'],
    { encoding: 'utf8' },
  )
  assert.equal(cliErr.status, 1)
})

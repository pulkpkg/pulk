import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  APPLE_SIGNING_SECRET_NAMES,
  buildAppleSigningEnvBundle,
  checkAppleSigningStatus,
  main,
  parseIssuedDeveloperIdSubject,
  renderAppleRepoSigningPlan,
  setupAppleRepoSigning,
  writeAppleSigningEnvBundle,
} from '../../../../../.pulk/scripts/registry/apple/repo-signing.mts'

test('parseIssuedDeveloperIdSubject extracts identity, org, and teamId', () => {
  const parsed = parseIssuedDeveloperIdSubject(
    'subject= /UID=TEAMID1234/CN=Developer ID Application: Example Org (TEAMID1234)/OU=TEAMID1234/O=Example Org/C=US',
  )
  assert.equal(parsed.teamId, 'TEAMID1234')
  assert.equal(parsed.orgName, 'Example Org')
  assert.equal(
    parsed.identityLabel,
    'Developer ID Application: Example Org (TEAMID1234)',
  )
  assert.throws(
    () => parseIssuedDeveloperIdSubject('subject= /CN=Invalid'),
    /Could not parse/,
  )
})

test('renderAppleRepoSigningPlan supports env, repo, and org scopes', () => {
  const envPlan = renderAppleRepoSigningPlan({
    repo: 'acme-org/widget-cli',
    environment: 'sign-apple-developer-id',
    teamId: 'TEAMID1234',
    orgName: 'Example Org',
  })
  assert.match(envPlan, /ci-sign\.mts --notarize/)
  for (const name of APPLE_SIGNING_SECRET_NAMES) {
    assert.match(envPlan, new RegExp(name))
  }

  const orgPlan = renderAppleRepoSigningPlan({
    repo: 'owner/repo',
    environment: 'sign-apple-developer-id',
    teamId: 'TEAMID1234',
    orgName: 'Example Org',
    scope: 'org',
    org: 'acme-org',
    visibility: 'selected',
    selectedRepos: ['widget-cli'],
  })
  assert.match(orgPlan, /--org acme-org --visibility selected --repos widget-cli/)

  const repoPlan = renderAppleRepoSigningPlan({
    repo: 'acme-org/widget-cli',
    environment: 'sign-apple-developer-id',
    teamId: 'TEAMID1234',
    orgName: 'Example Org',
    scope: 'repo',
  })
  assert.match(repoPlan, /Repository secrets/)
})

test('checkAppleSigningStatus inspects keychain and portal', async () => {
  let evalCount = 0
  const status = await checkAppleSigningStatus(
    { driver: 'browse' },
    {
      exec: () => '1 valid identities found',
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => {
          evalCount += 1
          return evalCount === 1
            ? { portalState: 'signed-out', portalCertCount: 0, teamId: '' }
            : { portalState: 'readable', portalCertCount: 1, teamId: 'TEAMID1234' }
        },
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
    },
  )
  assert.equal(status.keychainValid, true)
  assert.equal(status.portalState, 'readable')
  assert.equal(status.portalCertCount, 1)
})

test('setupAppleRepoSigning supports dry-run, --apply across scopes, and error paths', async () => {
  const dry = await setupAppleRepoSigning(
    {
      repoSlug: 'acme-org/widget-cli',
      environment: 'sign-apple-developer-id',
      driver: 'browse',
      apply: false,
    },
    {
      resolveRepo: () => ({
        owner: 'acme-org',
        ownerId: 303,
        repo: 'widget-cli',
        repoId: 404,
        isPrivate: false,
      }),
    },
  )
  assert.equal(dry.dryRun, true)
  assert.equal(dry.secretNames.length, 8)

  const fullSecrets = Object.fromEntries(
    APPLE_SIGNING_SECRET_NAMES.map(name => [name, `val-${name}`]),
  )
  for (const scope of ['env', 'repo', 'org'] as const) {
    let smoked = false
    const applied = await setupAppleRepoSigning(
      {
        repoSlug: 'acme-org/widget-cli',
        environment: 'sign-apple-developer-id',
        scope,
        org: 'acme-org',
        driver: 'browse',
        envFile: '/tmp/apple.json',
        apply: true,
      },
      {
        resolveRepo: () => ({
          owner: 'acme-org',
          ownerId: 303,
          repo: 'widget-cli',
          repoId: 404,
          isPrivate: false,
        }),
        readFile: () => JSON.stringify(fullSecrets),
        smokeTest: () => {
          smoked = true
        },
        provisionGitHubSecrets: () => [...APPLE_SIGNING_SECRET_NAMES],
      },
    )
    assert.equal(applied.dryRun, false)
    assert.equal(applied.scope, scope)
    assert.equal(smoked, true)
    assert.equal(applied.secretNames.length, 8)
  }

  await assert.rejects(
    () =>
      setupAppleRepoSigning(
        {
          repoSlug: 'acme-org/widget-cli',
          environment: 'sign-apple-developer-id',
          driver: 'browse',
          apply: true,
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
            evaluate: async () => ({}),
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
      setupAppleRepoSigning(
        {
          repoSlug: 'acme-org/widget-cli',
          environment: 'sign-apple-developer-id',
          driver: 'browse',
          envFile: '/tmp/partial.json',
          apply: true,
        },
        {
          resolveRepo: () => ({
            owner: 'acme-org',
            ownerId: 1,
            repo: 'widget-cli',
            repoId: 1,
            isPrivate: false,
          }),
          readFile: () => JSON.stringify({ APPLE_TEAM_ID: 'TEAMID1234' }),
        },
      ),
    /Missing APPLE_DEVELOPER_ORG_NAME/,
  )
})

test('buildAppleSigningEnvBundle and writeAppleSigningEnvBundle validate and emit all 8 secrets', () => {
  const bundle = buildAppleSigningEnvBundle({
    certSubjectOut:
      'subject= /UID=TEAMID1234/CN=Developer ID Application: Example Org (TEAMID1234)/OU=TEAMID1234/O=Example Org/C=US',
    p12Bytes: Buffer.from('p12-bytes'),
    p12Password: 'secret-pass',
    ascIssuerId: '00000000-0000-4000-8000-000000000001',
    ascKeyId: 'KEYID12345',
    ascP8Bytes: Buffer.from('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----'),
  })
  assert.equal(bundle.APPLE_TEAM_ID, 'TEAMID1234')
  assert.equal(bundle.APPLE_ASC_KEY_ID, 'KEYID12345')

  assert.throws(
    () =>
      buildAppleSigningEnvBundle({
        certSubjectOut: 'subject= /CN=Developer ID Application: X (TEAMID1234)',
        p12Bytes: Buffer.alloc(0),
        p12Password: 'p',
        ascIssuerId: '00000000-0000-4000-8000-000000000001',
        ascKeyId: 'KEYID12345',
        ascP8Bytes: Buffer.from('BEGIN PRIVATE KEY'),
      }),
    /empty/,
  )
  assert.throws(
    () =>
      buildAppleSigningEnvBundle({
        certSubjectOut: 'subject= /CN=Developer ID Application: X (TEAMID1234)',
        p12Bytes: Buffer.from('x'),
        p12Password: '',
        ascIssuerId: '00000000-0000-4000-8000-000000000001',
        ascKeyId: 'KEYID12345',
        ascP8Bytes: Buffer.from('BEGIN PRIVATE KEY'),
      }),
    /APPLE_P12_PASSWORD/,
  )
  assert.throws(
    () =>
      buildAppleSigningEnvBundle({
        certSubjectOut: 'subject= /CN=Developer ID Application: X (TEAMID1234)',
        p12Bytes: Buffer.from('x'),
        p12Password: 'p',
        ascIssuerId: 'bad-uuid',
        ascKeyId: 'KEYID12345',
        ascP8Bytes: Buffer.from('BEGIN PRIVATE KEY'),
      }),
    /APPLE_ASC_ISSUER_ID/,
  )
  assert.throws(
    () =>
      buildAppleSigningEnvBundle({
        certSubjectOut: 'subject= /CN=Developer ID Application: X (TEAMID1234)',
        p12Bytes: Buffer.from('x'),
        p12Password: 'p',
        ascIssuerId: '00000000-0000-4000-8000-000000000001',
        ascKeyId: 'bad',
        ascP8Bytes: Buffer.from('BEGIN PRIVATE KEY'),
      }),
    /APPLE_ASC_KEY_ID/,
  )
  assert.throws(
    () =>
      buildAppleSigningEnvBundle({
        certSubjectOut: 'subject= /CN=Developer ID Application: X (TEAMID1234)',
        p12Bytes: Buffer.from('x'),
        p12Password: 'p',
        ascIssuerId: '00000000-0000-4000-8000-000000000001',
        ascKeyId: 'KEYID12345',
        ascP8Bytes: Buffer.from('not a p8'),
      }),
    /\.p8 private key/,
  )

  const dir = mkdtempSync(path.join(tmpdir(), 'pulk-apple-bundle-'))
  try {
    const p12Path = path.join(dir, 'cert.p12')
    const p8Path = path.join(dir, 'AuthKey.p8')
    const outPath = path.join(dir, 'apple.json')
    writeFileSync(p12Path, 'p12')
    writeFileSync(p8Path, '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')
    const res = writeAppleSigningEnvBundle(
      {
        certPath: path.join(dir, 'cert.pem'),
        p12Path,
        p8Path,
        outPath,
        env: {
          APPLE_P12_PASSWORD: 'p',
          APPLE_ASC_ISSUER_ID: '00000000-0000-4000-8000-000000000001',
          APPLE_ASC_KEY_ID: 'KEYID12345',
        },
      },
      {
        exec: () => 'subject= /CN=Developer ID Application: Example Org (TEAMID1234)',
      },
    )
    assert.equal(res.teamId, 'TEAMID1234')
    assert.equal(res.secretNames.length, 8)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('main handles --help, plan, status, secrets, bundle, setup, and CLI entrypoint', async () => {
  assert.equal(await main(['--help']), 0)
  assert.equal(await main(['plan', '--repo', 'acme-org/widget-cli', '--json']), 0)
  assert.equal(await main(['plan', '--repo', 'acme-org/widget-cli']), 0)
  assert.equal(
    await main(['status', '--agent-browser', '--json'], {
      exec: () => '0 valid identities found',
      openSession: async () => ({
        driver: 'agent-browser',
        navigate: async () => {},
        evaluate: async () => ({
          portalState: 'readable',
          portalCertCount: 1,
          teamId: 'TEAMID1234',
        }),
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
      exec: () => '0 valid identities found',
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => ({
          portalState: 'pending',
          portalCertCount: 0,
          teamId: '',
        }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => false,
        close: async () => {},
      }),
    }),
    1,
  )
  assert.equal(
    await main(['secrets', '--scope', 'org', '--org', 'acme-org', '--json'], {
      exec: () => APPLE_SIGNING_SECRET_NAMES.join('\n'),
      openSession: async () => ({
        driver: 'browse',
        navigate: async () => {},
        evaluate: async () => ({ signedIn: true, bodyText: APPLE_SIGNING_SECRET_NAMES.join(' ') }),
        click: async () => {},
        fill: async () => {},
        handoff: async () => true,
        close: async () => {},
      }),
    }),
    0,
  )
  assert.equal(
    await main(['secrets', '--scope', 'repo', '--repo', 'acme-org/widget-cli'], {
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
  await assert.rejects(() => main(['bundle']), /bundle requires/)
  const bundleDir = mkdtempSync(path.join(tmpdir(), 'pulk-apple-cli-bundle-'))
  try {
    const prevPwd = process.env['APPLE_P12_PASSWORD']
    const prevIssuer = process.env['APPLE_ASC_ISSUER_ID']
    const prevKey = process.env['APPLE_ASC_KEY_ID']
    process.env['APPLE_P12_PASSWORD'] = 'p'
    process.env['APPLE_ASC_ISSUER_ID'] = '00000000-0000-4000-8000-000000000001'
    process.env['APPLE_ASC_KEY_ID'] = 'KEYID12345'
    const p12Path = path.join(bundleDir, 'cert.p12')
    const p8Path = path.join(bundleDir, 'AuthKey.p8')
    const outPath = path.join(bundleDir, 'apple.json')
    writeFileSync(p12Path, 'p12')
    writeFileSync(p8Path, '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')
    const execMock = () =>
      'subject= /CN=Developer ID Application: Example Org (TEAMID1234)'
    assert.equal(
      await main(
        ['bundle', '--cert', 'cert.cer', '--p12', p12Path, '--p8', p8Path, '--env-file', outPath, '--json'],
        { exec: execMock },
      ),
      0,
    )
    assert.equal(
      await main(
        ['bundle', '--cert', 'cert.cer', '--p12', p12Path, '--p8', p8Path, '--env-file', outPath],
        { exec: execMock },
      ),
      0,
    )
    process.env['APPLE_P12_PASSWORD'] = prevPwd
    process.env['APPLE_ASC_ISSUER_ID'] = prevIssuer
    process.env['APPLE_ASC_KEY_ID'] = prevKey
  } finally {
    rmSync(bundleDir, { recursive: true, force: true })
  }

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
    ['.pulk/scripts/registry/apple/repo-signing.mts', 'plan', '--json'],
    { encoding: 'utf8' },
  )
  assert.match(cliOut, /APPLE_TEAM_ID/)

  const cliErr = spawnSync(
    process.execPath,
    ['.pulk/scripts/registry/apple/repo-signing.mts', 'plan', '--scope', 'bad'],
    { encoding: 'utf8' },
  )
  assert.equal(cliErr.status, 1)
})

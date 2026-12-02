import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildAppRegistrationUrl,
  buildAppSettingsBaseUrl,
  buildBotSetupPlan,
  isGitHubAuthPromptUrl,
  parseBotCliArgs,
  parseEnvPrefix,
  parseRepoSlug,
  provisionBotApp,
  resolveBrowseBin,
  signAppJwt,
  slugifyAppName,
  verifyAppInstallationAndPermissions,
  verifyInstallationFormData,
  verifyMintedInstallationPermissions,
  verifyRegistrationFormData,
} from '../../../scripts/bot/app-setup.mts'
import type { BotSetupDeps } from '../../../scripts/bot/app-setup.mts'

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
})

test('builds least-privilege registration URLs for check, pr, and release roles', () => {
  const checkUrl = new URL(
    buildAppRegistrationUrl({
      owner: 'pulkpkg',
      repo: 'pulkpkg/pulk',
      role: 'check',
      organization: true,
    }),
  )
  assert.equal(
    checkUrl.origin + checkUrl.pathname,
    'https://github.com/organizations/pulkpkg/settings/apps/new',
  )
  assert.equal(checkUrl.searchParams.get('name'), 'pulkpkg-check-bot')
  assert.equal(
    checkUrl.searchParams.get('url'),
    'https://github.com/pulkpkg/pulk',
  )
  assert.equal(checkUrl.searchParams.get('public'), 'false')
  assert.equal(checkUrl.searchParams.get('webhook_active'), 'false')
  assert.equal(checkUrl.searchParams.get('administration'), 'read')
  assert.equal(checkUrl.searchParams.get('actions_variables'), 'read')
  assert.equal(checkUrl.searchParams.get('contents'), null)
  assert.equal(checkUrl.searchParams.get('pull_requests'), null)

  const prUrl = new URL(
    buildAppRegistrationUrl({
      owner: 'sample',
      repo: 'sample/tools',
      role: 'pr',
      organization: false,
    }),
  )
  assert.equal(
    prUrl.origin + prUrl.pathname,
    'https://github.com/settings/apps/new',
  )
  assert.equal(prUrl.searchParams.get('contents'), 'write')
  assert.equal(prUrl.searchParams.get('pull_requests'), 'write')
  assert.equal(prUrl.searchParams.get('administration'), null)

  const releaseUrl = new URL(
    buildAppRegistrationUrl({
      owner: 'sample',
      repo: 'sample/tools',
      role: 'release',
      organization: false,
    }),
  )
  assert.equal(releaseUrl.searchParams.get('contents'), 'write')
  assert.equal(releaseUrl.searchParams.get('pull_requests'), null)
})

test('validates repo slugs, env prefixes, app name length, and CLI flags', () => {
  assert.deepEqual(parseRepoSlug('pulkpkg/pulk'), {
    owner: 'pulkpkg',
    repoName: 'pulk',
  })
  assert.throws(() => parseRepoSlug('bad-repo'), /Invalid repository slug/)
  assert.equal(parseEnvPrefix('PULK'), 'PULK')
  assert.throws(() => parseEnvPrefix('pulk'), /Invalid env prefix/)
  assert.throws(
    () =>
      buildAppRegistrationUrl({
        owner: 'pulkpkg',
        repo: 'pulkpkg/pulk',
        role: 'check',
        organization: true,
        appName: 'x'.repeat(35),
      }),
    /1–34 characters/,
  )
  assert.throws(
    () =>
      parseBotCliArgs('check', ['--organization', '--personal'], {
        defaultRepo: 'pulkpkg/pulk',
        defaultPrefix: 'PULK',
        defaultOrganization: true,
        groupName: 'Pulk Check Bot',
      }),
    /Cannot pass both/,
  )
  assert.throws(
    () =>
      parseBotCliArgs('check', ['--tab', 'abc'], {
        defaultRepo: 'pulkpkg/pulk',
        defaultPrefix: 'PULK',
        defaultOrganization: true,
        groupName: 'Pulk Check Bot',
      }),
    /Invalid --tab ID/,
  )
  assert.throws(
    () => signAppJwt('not-a-number', TEST_PEM),
    /Expected numeric GitHub App ID/,
  )
})

test('detects GitHub auth/sudo URLs and resolves browse binary precedence', () => {
  assert.equal(isGitHubAuthPromptUrl('https://github.com/login'), true)
  assert.equal(
    isGitHubAuthPromptUrl('https://github.com/sessions/two-factor'),
    true,
  )
  assert.equal(isGitHubAuthPromptUrl('https://github.com/settings/sudo'), true)
  assert.equal(isGitHubAuthPromptUrl('https://github.com/sudo'), true)
  assert.equal(
    isGitHubAuthPromptUrl(
      'https://github.com/organizations/pulkpkg/settings/apps/new',
    ),
    false,
  )
  assert.equal(
    resolveBrowseBin('/custom/browse', () => false, '/home/u', {}),
    '/custom/browse',
  )
  assert.equal(
    resolveBrowseBin(undefined, () => false, '/home/u', {
      OPENCODE_BROWSE_BIN: '/env/browse',
    }),
    '/env/browse',
  )
  assert.equal(
    resolveBrowseBin(
      undefined,
      p => p === '/home/u/.local/bin/browse',
      '/home/u',
      {},
    ),
    '/home/u/.local/bin/browse',
  )
  assert.equal(
    resolveBrowseBin(undefined, () => false, '/home/u', {}),
    'browse',
  )
  assert.equal(
    buildAppSettingsBaseUrl('pulkpkg', true),
    'https://github.com/organizations/pulkpkg/settings/apps',
  )
  assert.equal(
    buildAppSettingsBaseUrl('example-user', false),
    'https://github.com/settings/apps',
  )
})

test('verifies registration FormData, installation FormData, and minted token permissions', () => {
  const validCheckEntries: Array<[string, string]> = [
    ['integration[name]', 'pulkpkg-check-bot'],
    ['integration[url]', 'https://github.com/pulkpkg/pulk'],
    ['integration[hook_attributes][active]', '0'],
    ['integration[visibility]', 'private_visibility'],
    ['integration[default_permissions][administration]', 'read'],
    ['integration[default_permissions][actions_variables]', 'read'],
    ['integration[default_permissions][metadata]', 'read'],
  ]
  assert.deepEqual(
    verifyRegistrationFormData(validCheckEntries, {
      appName: 'pulkpkg-check-bot',
      repo: 'pulkpkg/pulk',
      role: 'check',
    }),
    { ok: true, errors: [] },
  )

  const escalated = verifyRegistrationFormData(
    [
      ...validCheckEntries,
      ['integration[default_permissions][contents]', 'write'],
    ],
    {
      appName: 'pulkpkg-check-bot',
      repo: 'pulkpkg/pulk',
      role: 'check',
    },
  )
  assert.equal(escalated.ok, false)
  assert.match(escalated.errors.join(' '), /Permission mismatch/)

  const withoutDisabledMetadata = validCheckEntries.filter(
    ([k]) => k !== 'integration[default_permissions][metadata]',
  )
  assert.deepEqual(
    verifyRegistrationFormData(withoutDisabledMetadata, {
      appName: 'pulkpkg-check-bot',
      repo: 'pulkpkg/pulk',
      role: 'check',
    }),
    { ok: true, errors: [] },
  )
  assert.equal(
    verifyRegistrationFormData(
      [
        ...withoutDisabledMetadata,
        ['integration[default_permissions][metadata]', 'write'],
      ],
      {
        appName: 'pulkpkg-check-bot',
        repo: 'pulkpkg/pulk',
        role: 'check',
      },
    ).ok,
    false,
  )

  assert.deepEqual(
    verifyInstallationFormData(
      [
        ['install_target', 'selected'],
        ['repository_ids[]', '12345'],
      ],
      12_345,
    ),
    { ok: true, errors: [] },
  )
  assert.equal(
    verifyInstallationFormData(
      [
        ['install_target', 'all'],
        ['repository_ids[]', '12345'],
      ],
      12_345,
    ).ok,
    false,
  )
  assert.equal(
    verifyMintedInstallationPermissions(
      {
        actions_variables: 'read',
        administration: 'read',
        metadata: 'read',
      },
      'check',
    ).ok,
    true,
  )
  assert.equal(
    verifyMintedInstallationPermissions(
      {
        actions_variables: 'read',
        administration: 'write',
        metadata: 'read',
      },
      'check',
    ).ok,
    false,
  )
})

test('provisionBotApp returns dry-run plan without invoking browse or gh', async () => {
  let called = false
  const result = await provisionBotApp(
    {
      role: 'check',
      repo: 'pulkpkg/pulk',
      prefix: 'PULK',
      organization: true,
      dryRun: true,
    },
    {
      runCommand: () => {
        called = true
        return ''
      },
    },
  )
  assert.equal(result.ok, true)
  assert.equal(result.status, 'dry-run')
  assert.equal(result.appIdVariable, 'PULK_CHECK_BOT_APP_ID')
  assert.equal(result.privateKeySecret, 'PULK_CHECK_BOT_PRIVATE_KEY')
  assert.equal(result.plan.zeroWritePermissions, true)
  assert.equal(called, false)
})

test('provisionBotApp pauses on GitHub sudo redirect and keeps tab open', async () => {
  const closedTabs: number[] = []
  const runCommand: NonNullable<BotSetupDeps['runCommand']> = (bin, args) => {
    if (bin === 'gh' && args[0] === 'api') {
      return JSON.stringify({
        id: 12_345,
        full_name: 'pulkpkg/pulk',
        owner: { login: 'pulkpkg', type: 'Organization', id: 99_999 },
      })
    }
    if (args[0] === 'status') {
      return JSON.stringify({ connected: true })
    }
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>
    if (args[0] === 'navigate') {
      return JSON.stringify({ tab: 99 })
    }
    if (args[0] === 'eval' && payload.expression === 'location.href') {
      return JSON.stringify('https://github.com/settings/sudo')
    }
    if (args[0] === 'tabs') {
      closedTabs.push(...((payload.tabs as number[]) ?? []))
      return JSON.stringify({ closed: closedTabs })
    }
    return 'null'
  }

  const result = await provisionBotApp(
    {
      role: 'check',
      repo: 'pulkpkg/pulk',
      prefix: 'PULK',
      apply: true,
      browseBin: '/tmp/example-user/.local/bin/browse',
    },
    { runCommand },
  )
  assert.equal(result.ok, false)
  assert.equal(result.status, 'auth-required')
  assert.equal(result.tab, 99)
  assert.equal(result.url, 'https://github.com/settings/sudo')
  assert.match(result.nextStep ?? '', /--apply --tab 99/)
  assert.deepEqual(closedTabs, [])
})

test('provisionBotApp registers, installs, generates PEM, verifies JWT, wires secrets, and cleans up', async () => {
  let currentUrl = 'about:blank'
  let registered = false
  let keyGenerated = false
  const ghWrites: Array<{ args: readonly string[]; hasPem: boolean }> = []
  const removedFiles: string[] = []
  const closedTabs: number[] = []
  const revokedTokens: string[] = []
  const browseCalls: Array<{ tool: string; payload: Record<string, unknown> }> =
    []

  function handleGh(
    args: readonly string[],
    opts?: { input?: Buffer | string | undefined },
  ): string {
    if (args[0] === 'api' && args[1] === 'repos/pulkpkg/pulk') {
      return JSON.stringify({
        id: 12_345,
        full_name: 'pulkpkg/pulk',
        owner: { login: 'pulkpkg', type: 'Organization', id: 99_999 },
      })
    }
    if (args[1] === 'list') {
      return '[]'
    }
    if (args[1] === 'set') {
      ghWrites.push({
        args,
        hasPem: Buffer.isBuffer(opts?.input) && opts.input.length > 0,
      })
      return ''
    }
    throw new Error(`Unexpected gh command: ${args.join(' ')}`)
  }

  function handleEval(expr: string): string {
    if (expr === 'location.href') {
      return JSON.stringify(currentUrl)
    }
    if (expr.includes('App ID:')) {
      return JSON.stringify(registered ? '6370570' : null)
    }
    if (expr.includes('new FormData(form)')) {
      return JSON.stringify([
        ['integration[name]', 'pulkpkg-check-bot'],
        ['integration[url]', 'https://github.com/pulkpkg/pulk'],
        ['integration[hook_attributes][active]', '0'],
        ['integration[visibility]', 'private_visibility'],
        ['integration[default_permissions][administration]', 'read'],
        ['integration[default_permissions][actions_variables]', 'read'],
        ['integration[default_permissions][metadata]', 'read'],
      ])
    }
    if (expr.includes('target_id')) {
      return JSON.stringify(
        'https://github.com/apps/pulkpkg-check-bot/installations/new/permissions?target_id=99999',
      )
    }
    if (expr.includes('/apps/pulkpkg-check-bot/installations/')) {
      return 'null'
    }
    if (expr.includes('new FormData(btn.form)')) {
      return JSON.stringify([
        ['install_target', 'selected'],
        ['repository_ids[]', '12345'],
      ])
    }
    throw new Error(`Unexpected eval: ${expr}`)
  }

  const runCommand: NonNullable<BotSetupDeps['runCommand']> = (
    bin,
    args,
    opts,
  ) => {
    if (bin === 'gh') {
      return handleGh(args, opts)
    }
    if (args[0] === 'status') {
      return JSON.stringify({ connected: true })
    }
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>
    browseCalls.push({ tool: args[0]!, payload })
    if (args[0] === 'navigate') {
      currentUrl = String(payload.url)
      return JSON.stringify({ tab: payload.tab ?? 77 })
    }
    if (args[0] === 'click') {
      if (String(payload.selector).includes('Create GitHub App')) {
        registered = true
        currentUrl =
          'https://github.com/organizations/pulkpkg/settings/apps/pulkpkg-check-bot'
      }
      if (String(payload.selector).includes('New key')) {
        keyGenerated = true
      }
      return JSON.stringify({ ok: true })
    }
    if (args[0] === 'fill' || args[0] === 'wait_for') {
      return JSON.stringify({ ok: true })
    }
    if (args[0] === 'tabs') {
      closedTabs.push(...((payload.tabs as number[]) ?? []))
      return JSON.stringify({ closed: closedTabs })
    }
    if (args[0] === 'eval') {
      return handleEval(String(payload.expression))
    }
    throw new Error(`Unexpected command: ${bin} ${args.join(' ')}`)
  }

  const fetchApi: NonNullable<BotSetupDeps['fetchApi']> = async (url, init) => {
    const apiPath = new URL(url).pathname
    if (apiPath === '/app') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          slug: 'pulkpkg-check-bot',
          id: 6_370_570,
          owner: { login: 'pulkpkg' },
        }),
      }
    }
    if (apiPath === '/repos/pulkpkg/pulk/installation') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 196_755_694,
          repository_selection: 'selected',
        }),
      }
    }
    if (
      apiPath === '/app/installations/196755694/access_tokens' &&
      init.method === 'POST'
    ) {
      return {
        ok: true,
        status: 201,
        json: async () => ({
          token: 'ghs_ephemeral_token',
          permissions: {
            actions_variables: 'read',
            administration: 'read',
            metadata: 'read',
          },
        }),
      }
    }
    if (apiPath === '/installation/repositories') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          total_count: 1,
          repositories: [{ full_name: 'pulkpkg/pulk' }],
        }),
      }
    }
    if (apiPath === '/installation/token' && init.method === 'DELETE') {
      revokedTokens.push(
        String((init.headers as Record<string, string>).Authorization),
      )
      return { ok: true, status: 204, json: async () => undefined }
    }
    throw new Error(`Unexpected fetch: ${init.method} ${url}`)
  }

  const result = await provisionBotApp(
    {
      role: 'check',
      repo: 'pulkpkg/pulk',
      prefix: 'PULK',
      apply: true,
      downloadsDir: '/tmp/downloads',
      browseBin: '/tmp/example-user/.local/bin/browse',
    },
    {
      runCommand,
      fetchApi,
      sleep: async () => {},
      realpath: p => p,
      listDir: () =>
        keyGenerated ? ['pulkpkg-check-bot.2026-12-23.private-key.pem'] : [],
      isRegularFile: () => true,
      chmod: () => {},
      readFile: () => Buffer.from(TEST_PEM, 'utf8'),
      removeFile: p => {
        removedFiles.push(p)
      },
    },
  )

  assert.equal(result.ok, true)
  assert.equal(result.status, 'configured')
  assert.equal(result.appId, '6370570')
  assert.equal(result.installationId, 196_755_694)
  assert.deepEqual(ghWrites, [
    {
      args: [
        'secret',
        'set',
        'PULK_CHECK_BOT_PRIVATE_KEY',
        '--repo',
        'pulkpkg/pulk',
      ],
      hasPem: true,
    },
    {
      args: [
        'variable',
        'set',
        'PULK_CHECK_BOT_APP_ID',
        '--repo',
        'pulkpkg/pulk',
        '--body',
        '6370570',
      ],
      hasPem: false,
    },
  ])
  assert.deepEqual(revokedTokens, ['Bearer ghs_ephemeral_token'])
  assert.deepEqual(removedFiles, [
    '/tmp/downloads/pulkpkg-check-bot.2026-12-23.private-key.pem',
  ])
  assert.deepEqual(closedTabs, [77])
  const appSettingsNavs = browseCalls.filter(
    c =>
      c.tool === 'navigate' &&
      c.payload.url ===
        'https://github.com/organizations/pulkpkg/settings/apps/pulkpkg-check-bot',
  )
  assert.equal(appSettingsNavs.length, 1)
  const waitForRepoIdx = browseCalls.findIndex(
    c =>
      c.tool === 'wait_for' &&
      String(c.payload.selector ?? '').includes('menuitem'),
  )
  const clickRepoIdx = browseCalls.findIndex(
    c =>
      c.tool === 'click' &&
      String(c.payload.selector ?? '').includes('menuitem'),
  )
  assert.ok(waitForRepoIdx > -1)
  assert.ok(clickRepoIdx > waitForRepoIdx)
})

test('provisionBotApp pauses with auth-required if clicking New key redirects to sudo', async () => {
  let currentUrl = 'about:blank'
  const closedTabs: number[] = []
  const handleSudoEval = (expr: string): string => {
    if (expr === 'location.href') {
      return JSON.stringify(currentUrl)
    }
    if (expr.includes('App ID:')) {
      return JSON.stringify('6370570')
    }
    if (expr.includes('/apps/pulkpkg-check-bot/installations/')) {
      return JSON.stringify(
        'https://github.com/apps/pulkpkg-check-bot/installations/196755694',
      )
    }
    return 'null'
  }
  const runCommand: NonNullable<BotSetupDeps['runCommand']> = (bin, args) => {
    if (bin === 'gh') {
      return args[0] === 'api'
        ? JSON.stringify({
            id: 12_345,
            full_name: 'pulkpkg/pulk',
            owner: { login: 'pulkpkg', type: 'Organization', id: 99_999 },
          })
        : '[]'
    }
    if (args[0] === 'status') {
      return JSON.stringify({ connected: true })
    }
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>
    if (args[0] === 'navigate') {
      currentUrl = String(payload.url)
      return JSON.stringify({ tab: payload.tab ?? 88 })
    }
    if (args[0] === 'click' && String(payload.selector).includes('New key')) {
      currentUrl = 'https://github.com/sudo'
      return JSON.stringify({ ok: true })
    }
    if (args[0] === 'eval') {
      return handleSudoEval(String(payload.expression))
    }
    if (args[0] === 'tabs') {
      closedTabs.push(...((payload.tabs as number[]) ?? []))
    }
    return 'null'
  }

  const result = await provisionBotApp(
    {
      role: 'check',
      repo: 'pulkpkg/pulk',
      prefix: 'PULK',
      apply: true,
      downloadsDir: '/tmp/downloads',
      browseBin: '/tmp/example-user/.local/bin/browse',
    },
    {
      runCommand,
      realpath: p => p,
      listDir: () => [],
      sleep: async () => {
        throw new Error('Should not sleep after sudo redirect')
      },
    },
  )
  assert.equal(result.ok, false)
  assert.equal(result.status, 'auth-required')
  assert.equal(result.url, 'https://github.com/sudo')
  assert.deepEqual(closedTabs, [])
})

test('provisionBotApp logs skipped credential wiring when --apply --skip-key runs on unconfigured repo', async () => {
  let currentUrl = 'about:blank'
  const runCommand: NonNullable<BotSetupDeps['runCommand']> = (bin, args) => {
    if (bin === 'gh' && args[0] === 'api') {
      return JSON.stringify({
        id: 12_345,
        full_name: 'pulkpkg/pulk',
        owner: { login: 'pulkpkg', type: 'Organization', id: 99_999 },
      })
    }
    if (bin === 'gh' && args[1] === 'list') {
      return '[]'
    }
    if (args[0] === 'status') {
      return JSON.stringify({ connected: true })
    }
    const payload = JSON.parse(args[2] ?? '{}') as Record<string, unknown>
    if (args[0] === 'navigate') {
      currentUrl = String(payload.url)
      return JSON.stringify({ tab: payload.tab ?? 55 })
    }
    if (args[0] === 'eval') {
      const expr = String(payload.expression)
      if (expr === 'location.href') {
        return JSON.stringify(currentUrl)
      }
      if (expr.includes('App ID:')) {
        return JSON.stringify('6370570')
      }
    }
    return JSON.stringify({ ok: true })
  }

  const result = await provisionBotApp(
    {
      role: 'check',
      repo: 'pulkpkg/pulk',
      prefix: 'PULK',
      apply: true,
      skipInstall: true,
      skipKey: true,
      browseBin: '/tmp/example-user/.local/bin/browse',
    },
    { runCommand },
  )
  assert.equal(result.ok, true)
  assert.ok(
    result.actions.some(a =>
      a.includes('Skipped key generation and credential wiring (--skip-key)'),
    ),
  )
})

test('verifyAppInstallationAndPermissions always revokes token on failure', async () => {
  let revoked = false
  await assert.rejects(
    verifyAppInstallationAndPermissions(
      {
        repo: 'pulkpkg/pulk',
        role: 'check',
        appSlug: 'pulkpkg-check-bot',
        appId: '6370570',
        pem: TEST_PEM,
      },
      {
        fetchApi: async (url, init) => {
          const apiPath = new URL(url).pathname
          if (apiPath === '/app') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                slug: 'pulkpkg-check-bot',
                id: 6_370_570,
                owner: { login: 'pulkpkg' },
              }),
            }
          }
          if (apiPath === '/repos/pulkpkg/pulk/installation') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                id: 196_755_694,
                repository_selection: 'selected',
              }),
            }
          }
          if (apiPath === '/app/installations/196755694/access_tokens') {
            return {
              ok: true,
              status: 201,
              json: async () => ({
                token: 'ghs_bad',
                permissions: { contents: 'write', metadata: 'read' },
              }),
            }
          }
          if (apiPath === '/installation/repositories') {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                total_count: 1,
                repositories: [{ full_name: 'pulkpkg/pulk' }],
              }),
            }
          }
          if (apiPath === '/installation/token' && init.method === 'DELETE') {
            revoked = true
            return { ok: true, status: 204, json: async () => undefined }
          }
          throw new Error(`Unexpected ${url}`)
        },
      },
    ),
    /do not match expected check-bot permissions/,
  )
  assert.equal(revoked, true)
})

test('per-role bot CLIs (check, pr, release) support --describe --json and --dry-run --json', () => {
  const cases: ReadonlyArray<readonly [string, string, string]> = [
    ['scripts/bot/check.mts', 'PULK_CHECK_BOT_APP_ID', 'check'],
    ['scripts/bot/pr.mts', 'PULK_PR_BOT_APP_ID', 'pr'],
    ['scripts/bot/release.mts', 'PULK_RELEASE_BOT_APP_ID', 'release'],
  ]
  for (const [rel, expectedVar, expectedRole] of cases) {
    const fullPath = path.join(repoRoot, rel)
    const describeOut = JSON.parse(
      execFileSync(process.execPath, [fullPath, '--describe', '--json'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
    ) as { description: string; name: string }
    assert.ok(describeOut.description.length > 10)
    assert.equal(describeOut.name, path.basename(rel))

    const dryRunOut = JSON.parse(
      execFileSync(process.execPath, [fullPath, '--dry-run', '--json'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }),
    ) as {
      ok: boolean
      dryRun: boolean
      role: string
      appIdVariable: string
    }
    assert.equal(dryRunOut.ok, true)
    assert.equal(dryRunOut.dryRun, true)
    assert.equal(dryRunOut.role, expectedRole)
    assert.equal(dryRunOut.appIdVariable, expectedVar)
  }

  const aiahPlan = buildBotSetupPlan({
    role: 'check',
    repo: 'aiahpkg/aiah',
    prefix: 'AIAH',
    organization: true,
  })
  assert.equal(aiahPlan.appSlug, 'aiahpkg-check-bot')
  assert.equal(aiahPlan.appIdVariable, 'AIAH_CHECK_BOT_APP_ID')
  assert.equal(aiahPlan.privateKeySecret, 'AIAH_CHECK_BOT_PRIVATE_KEY')

  assert.equal(slugifyAppName('@pulkpkg/check-bot'), 'pulkpkg-check-bot')
  const customPlan = buildBotSetupPlan({
    role: 'check',
    repo: 'pulkpkg/pulk',
    prefix: 'PULK',
    organization: true,
    appName: 'My Custom Check Bot',
  })
  assert.equal(customPlan.appSlug, 'my-custom-check-bot')

  const parsed = parseBotCliArgs('check', ['--apply', '--dry-run'], {
    defaultRepo: 'example-user/sample',
    defaultPrefix: 'SAMPLE',
    defaultOrganization: false,
    groupName: 'Sample Check Bot',
  })
  assert.equal(parsed.options.organization, false)
})

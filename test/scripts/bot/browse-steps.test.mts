import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import {
  assertBrowseConnected,
  createBrowseClient,
  defaultRunCommand,
  ensureAppInstalled,
  ensureAppRegistered,
  extractAppId,
  generatePrivateKeyViaBrowse,
} from '../../../scripts/bot/browse-steps.mts'
import type { BrowseClient } from '../../../scripts/bot/browse-steps.mts'
import {
  formatBotSetupResult,
  parseBotCliArgs,
} from '../../../scripts/bot/cli.mts'
import { verifyAppInstallationAndPermissions } from '../../../scripts/bot/github-verify.mts'
import {
  buildBotSetupPlan,
  verifyInstallationFormData,
  verifyRegistrationFormData,
} from '../../../scripts/bot/plan.mts'
import type { BotSetupPlan } from '../../../scripts/bot/plan.mts'
import {
  provisionBotApp,
  runBotRoleCli,
} from '../../../scripts/bot/app-setup.mts'

const { privateKey: TEST_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
})

function makePlan(): BotSetupPlan {
  return buildBotSetupPlan({
    role: 'check',
    repo: 'pulkpkg/pulk',
    prefix: 'PULK',
    organization: true,
  })
}

function makeFakeClient(overrides: Partial<BrowseClient> = {}): BrowseClient {
  return {
    call: () => undefined,
    openTab: () => 42,
    currentUrl: () => makePlan().appSettingsUrl,
    closeTabs: () => undefined,
    ...overrides,
  }
}

test('formatBotSetupResult formats dry-run, nextStep, actions, and configured output', () => {
  const plan = makePlan()
  const dryText = formatBotSetupResult({
    ok: true,
    status: 'dry-run',
    dryRun: true,
    role: 'check',
    repo: plan.repo,
    appSlug: plan.appSlug,
    appIdVariable: plan.appIdVariable,
    privateKeySecret: plan.privateKeySecret,
    plan,
    actions: [],
  })
  assert.match(dryText, /\[dry-run\]/)
  assert.match(dryText, /Planned steps:/)
  assert.match(dryText, /1\. Register private GitHub App/)

  const configuredText = formatBotSetupResult({
    ok: false,
    status: 'auth-required',
    dryRun: false,
    role: 'check',
    repo: plan.repo,
    appSlug: plan.appSlug,
    appId: '12345',
    appIdVariable: plan.appIdVariable,
    privateKeySecret: plan.privateKeySecret,
    nextStep: 'Complete GitHub login',
    plan,
    actions: ['Opened settings tab'],
  })
  assert.match(configuredText, /PULK_CHECK_BOT_APP_ID=12345/)
  assert.match(configuredText, /Next step:\s+Complete GitHub login/)
  assert.match(configuredText, /- Opened settings tab/)
})

test('verifyRegistrationFormData, verifyInstallationFormData, and buildBotSetupPlan reject invalid inputs', () => {
  const badReg = verifyRegistrationFormData(
    [
      ['integration[name]', 'wrong-name'],
      ['integration[url]', 'https://example.com/wrong'],
      ['integration[hook_attributes][active]', '1'],
      ['integration[visibility]', 'public_visibility'],
    ],
    { appName: 'pulkpkg-check-bot', repo: 'pulkpkg/pulk', role: 'check' },
  )
  assert.equal(badReg.ok, false)
  assert.match(badReg.errors.join('\n'), /Expected integration\[name\]/)
  assert.match(badReg.errors.join('\n'), /Expected integration\[url\]/)
  assert.match(badReg.errors.join('\n'), /webhooks to be disabled/)
  assert.match(badReg.errors.join('\n'), /private visibility/)

  const badInstall = verifyInstallationFormData(
    [['install_target', 'all']],
    999,
  )
  assert.equal(badInstall.ok, false)
  assert.match(badInstall.errors.join('\n'), /Only select repositories/)
  assert.match(badInstall.errors.join('\n'), /repository ID 999/)

  assert.throws(
    () =>
      buildBotSetupPlan({
        role: 'check',
        repo: 'pulkpkg/pulk',
        prefix: 'PULK',
        appSlug: 'INVALID SLUG!',
      }),
    /Invalid GitHub App slug/,
  )
})

test('verifyAppInstallationAndPermissions rejects HTTP errors, app mismatch, and broad repository scope', async () => {
  await assert.rejects(
    verifyAppInstallationAndPermissions(
      {
        repo: 'pulkpkg/pulk',
        role: 'check',
        appSlug: 'pulkpkg-check-bot',
        appId: '123',
        pem: TEST_PEM,
      },
      {
        fetchApi: async () => ({
          ok: false,
          status: 401,
          json: async () => ({}),
        }),
      },
    ),
    /returned HTTP 401/,
  )

  await assert.rejects(
    verifyAppInstallationAndPermissions(
      {
        repo: 'pulkpkg/pulk',
        role: 'check',
        appSlug: 'pulkpkg-check-bot',
        appId: '123',
        pem: TEST_PEM,
      },
      {
        fetchApi: async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            slug: 'other-bot',
            id: 123,
            owner: { login: 'pulkpkg' },
          }),
        }),
      },
    ),
    /Key, App, or owner mismatch/,
  )

  let revoked = false
  await assert.rejects(
    verifyAppInstallationAndPermissions(
      {
        repo: 'pulkpkg/pulk',
        role: 'check',
        appSlug: 'pulkpkg-check-bot',
        appId: '123',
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
                id: 123,
                owner: { login: 'pulkpkg' },
              }),
            }
          }
          if (apiPath === '/repos/pulkpkg/pulk/installation') {
            return {
              ok: true,
              status: 200,
              json: async () => ({ id: 77, repository_selection: 'all' }),
            }
          }
          if (apiPath === '/app/installations/77/access_tokens') {
            return {
              ok: true,
              status: 201,
              json: async () => ({
                token: 'ghs_tok',
                permissions: {
                  administration: 'read',
                  actions_variables: 'read',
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
                total_count: 2,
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
    /must be scoped exclusively to pulkpkg\/pulk/,
  )
  assert.equal(revoked, true)
})

test('browse client helpers handle command execution, invalid tab IDs, connection errors, and empty closeTabs', () => {
  const nodeVersion = defaultRunCommand(process.execPath, ['-v'])
  assert.match(nodeVersion, /^v\d+/)
  const piped = defaultRunCommand(
    process.execPath,
    ['-e', 'process.stdin.pipe(process.stdout)'],
    { input: 'ok' },
  )
  assert.equal(piped, 'ok')

  const calls: string[] = []
  const client = createBrowseClient('browse', (_bin, args) => {
    calls.push(args[0]!)
    if (args[0] === 'navigate') {
      return JSON.stringify({ tab: 'bad' })
    }
    if (args[0] === 'eval') {
      return JSON.stringify(123)
    }
    return ''
  })
  assert.throws(
    () => client.openTab('https://github.com', 'Group'),
    /valid tab ID/,
  )
  assert.equal(client.currentUrl(1), '')
  client.closeTabs([])
  assert.equal(calls.filter(c => c === 'tabs').length, 0)

  assert.throws(
    () =>
      assertBrowseConnected('browse', () =>
        JSON.stringify({ connected: false }),
      ),
    /not connected to Chrome/,
  )
})

test('ensureAppRegistered and extractAppId cover auth redirects, existing apps, and invalid form responses', () => {
  const plan = makePlan()

  assert.deepEqual(
    ensureAppRegistered(
      makeFakeClient({ currentUrl: () => 'https://github.com/login' }),
      1,
      plan,
      [],
    ),
    { authUrl: 'https://github.com/login' },
  )

  let navStep = 0
  assert.deepEqual(
    ensureAppRegistered(
      makeFakeClient({
        currentUrl: () =>
          navStep++ === 0
            ? 'https://github.com/other'
            : 'https://github.com/settings/sudo',
      }),
      1,
      plan,
      [],
    ),
    { authUrl: 'https://github.com/settings/sudo' },
  )

  const existingActions: string[] = []
  assert.deepEqual(
    ensureAppRegistered(
      makeFakeClient({ call: () => '98765' }),
      1,
      plan,
      existingActions,
    ),
    {},
  )
  assert.match(existingActions[0]!, /already exists \(App ID 98765\)/)

  let regStep = 0
  assert.deepEqual(
    ensureAppRegistered(
      makeFakeClient({
        currentUrl: () =>
          regStep++ === 0
            ? plan.appSettingsUrl
            : 'https://github.com/sessions/two-factor',
        call: () => null,
      }),
      1,
      plan,
      [],
    ),
    { authUrl: 'https://github.com/sessions/two-factor' },
  )

  assert.throws(
    () =>
      ensureAppRegistered(makeFakeClient({ call: () => null }), 1, plan, []),
    /Could not locate GitHub App registration form/,
  )

  let evalCount = 0
  assert.throws(
    () =>
      ensureAppRegistered(
        makeFakeClient({
          call: tool => {
            if (tool === 'eval') {
              return evalCount++ === 0 ? null : [['integration[name]', 'bad']]
            }
            return undefined
          },
        }),
        1,
        plan,
        [],
      ),
    /Refusing to submit Create GitHub App form/,
  )

  assert.throws(
    () => extractAppId(makeFakeClient({ call: () => null }), 1, plan),
    /Could not read numeric App ID/,
  )
})

test('ensureAppInstalled covers auth prompts, existing installations, bad links, and form errors', () => {
  const plan = makePlan()
  const meta = {
    id: 123,
    owner: { login: 'pulkpkg', type: 'Organization' as const },
  }
  const fakeGh = () => '555'

  assert.deepEqual(
    ensureAppInstalled(
      makeFakeClient({ currentUrl: () => 'https://github.com/sudo' }),
      1,
      plan,
      meta,
      fakeGh,
      [],
    ),
    { authUrl: 'https://github.com/sudo' },
  )

  const actions: string[] = []
  assert.deepEqual(
    ensureAppInstalled(
      makeFakeClient({
        call: tool =>
          tool === 'eval'
            ? 'https://github.com/apps/pulkpkg-check-bot/installations/11'
            : undefined,
      }),
      1,
      plan,
      meta,
      fakeGh,
      actions,
    ),
    {},
  )
  assert.match(actions[0]!, /already installed/)

  assert.throws(
    () =>
      ensureAppInstalled(
        makeFakeClient({ call: () => null }),
        1,
        plan,
        meta,
        fakeGh,
        [],
      ),
    /No installation link found/,
  )

  let badLinkStep = 0
  assert.throws(
    () =>
      ensureAppInstalled(
        makeFakeClient({
          call: tool => {
            if (tool !== 'eval') {
              return undefined
            }
            return badLinkStep++ === 0 ? null : 'https://evil.example/install'
          },
        }),
        1,
        plan,
        meta,
        fakeGh,
        [],
      ),
    /Unexpected installation link/,
  )

  const goodInstallUrl = `https://github.com/apps/${plan.appSlug}/installations/new/permissions?target_id=555`
  let authInstallStep = 0
  let authUrlStep = 0
  assert.deepEqual(
    ensureAppInstalled(
      makeFakeClient({
        currentUrl: () =>
          authUrlStep++ === 0
            ? plan.installationsUrl
            : 'https://github.com/settings/sudo',
        call: tool => {
          if (tool !== 'eval') {
            return undefined
          }
          return authInstallStep++ === 0 ? null : goodInstallUrl
        },
      }),
      1,
      plan,
      meta,
      fakeGh,
      [],
    ),
    { authUrl: 'https://github.com/settings/sudo' },
  )

  let missingFormStep = 0
  assert.throws(
    () =>
      ensureAppInstalled(
        makeFakeClient({
          currentUrl: () => plan.installationsUrl,
          call: tool => {
            if (tool !== 'eval') {
              return undefined
            }
            missingFormStep += 1
            return missingFormStep === 2 ? goodInstallUrl : null
          },
        }),
        1,
        plan,
        meta,
        fakeGh,
        [],
      ),
    /Could not read GitHub App installation form/,
  )

  let badFormStep = 0
  assert.throws(
    () =>
      ensureAppInstalled(
        makeFakeClient({
          currentUrl: () => plan.installationsUrl,
          call: tool => {
            if (tool !== 'eval') {
              return undefined
            }
            badFormStep += 1
            if (badFormStep === 2) {
              return goodInstallUrl
            }
            if (badFormStep === 3) {
              return [['install_target', 'all']]
            }
            return null
          },
        }),
        1,
        plan,
        meta,
        fakeGh,
        [],
      ),
    /Refusing to click Install/,
  )
})

test('generatePrivateKeyViaBrowse handles auth redirect, multiple PEMs, non-regular files, and timeout', async () => {
  const plan = makePlan()
  const baseDeps = {
    sleep: async () => undefined,
    listDir: () => [] as string[],
    realpath: (d: string) => d,
    isRegularFile: () => true,
    chmod: () => undefined,
    readFile: () => Buffer.from(TEST_PEM),
  }

  assert.deepEqual(
    await generatePrivateKeyViaBrowse(
      makeFakeClient({ currentUrl: () => 'https://github.com/login' }),
      1,
      plan,
      '/tmp',
      baseDeps,
    ),
    { authUrl: 'https://github.com/login' },
  )

  let listStep = 0
  await assert.rejects(
    generatePrivateKeyViaBrowse(
      makeFakeClient({ currentUrl: () => plan.keyPairsUrl }),
      1,
      plan,
      '/tmp',
      {
        ...baseDeps,
        listDir: () =>
          listStep++ === 0
            ? []
            : [`${plan.appSlug}.1.pem`, `${plan.appSlug}.2.pem`],
      },
    ),
    /Multiple PEM downloads detected/,
  )

  let nonRegStep = 0
  await assert.rejects(
    generatePrivateKeyViaBrowse(
      makeFakeClient({ currentUrl: () => plan.keyPairsUrl }),
      1,
      plan,
      '/tmp',
      {
        ...baseDeps,
        listDir: () => (nonRegStep++ === 0 ? [] : [`${plan.appSlug}.1.pem`]),
        isRegularFile: () => false,
      },
    ),
    /regular file/,
  )

  await assert.rejects(
    generatePrivateKeyViaBrowse(
      makeFakeClient({ currentUrl: () => plan.keyPairsUrl }),
      1,
      plan,
      '/tmp',
      baseDeps,
    ),
    /Timed out waiting for downloaded PEM/,
  )
})

test('provisionBotApp and runBotRoleCli cover tab reuse, already-configured credentials, and text output', async () => {
  const plan = makePlan()
  const logs: string[] = []
  const origLog = console.log
  console.log = (msg: unknown) => {
    logs.push(String(msg))
  }
  try {
    const code = await runBotRoleCli('check', ['--preview'], {
      defaultRepo: 'pulkpkg/pulk',
      defaultPrefix: 'PULK',
      defaultOrganization: true,
      groupName: 'Pulk Check Bot',
    })
    assert.equal(code, 0)
    assert.match(logs.join('\n'), /\[preview\]/)
  } finally {
    console.log = origLog
  }

  const parsedTab = parseBotCliArgs('check', ['--tab', '77', '--personal'], {
    defaultRepo: 'pulkpkg/pulk',
    defaultPrefix: 'PULK',
    defaultOrganization: true,
    groupName: 'Pulk Check Bot',
  })
  assert.equal(parsedTab.options.tab, 77)
  assert.equal(parsedTab.options.organization, false)

  const result = await provisionBotApp(
    {
      role: 'check',
      repo: 'pulkpkg/pulk',
      prefix: 'PULK',
      apply: true,
      tab: 77,
      skipInstall: true,
      browseBin: '/fake/browse',
    },
    {
      runCommand: (bin, args) => {
        if (bin === 'gh' && args[0] === 'api') {
          return JSON.stringify({
            id: 42,
            owner: { login: 'pulkpkg', type: 'Organization', id: 99 },
          })
        }
        if (bin === 'gh' && args[0] === 'variable') {
          return JSON.stringify([
            { name: plan.appIdVariable, value: '6370570' },
          ])
        }
        if (bin === 'gh' && args[0] === 'secret') {
          return JSON.stringify([{ name: plan.privateKeySecret }])
        }
        if (bin === '/fake/browse' && args[0] === 'status') {
          return JSON.stringify({ connected: true })
        }
        if (bin === '/fake/browse' && args[0] === 'eval') {
          const payload = JSON.parse(args[2]!) as { expression: string }
          if (payload.expression === 'location.href') {
            return JSON.stringify(plan.appSettingsUrl)
          }
          return JSON.stringify('6370570')
        }
        return ''
      },
    },
  )
  assert.equal(result.ok, true)
  assert.equal(result.tab, 77)
  assert.ok(result.actions.some(a => a.includes('already configured')))
})

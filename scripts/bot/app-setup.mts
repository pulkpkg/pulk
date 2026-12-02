/**
 * @file End-to-end GitHub App bot provisioning orchestrator using OpenCode
 *   `browse`, GitHub REST JWT verification, and `gh` secret/variable wiring.
 */

import {
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import {
  assertBrowseConnected,
  createBrowseClient,
  defaultRunCommand,
  ensureAppInstalled,
  ensureAppRegistered,
  extractAppId,
  generatePrivateKeyViaBrowse,
  wireRepositoryCredentials,
} from './browse-steps.mts'
import type { BrowseClient } from './browse-steps.mts'
import { formatBotSetupResult, parseBotCliArgs } from './cli.mts'
import { verifyAppInstallationAndPermissions } from './github-verify.mts'
import { BOT_ROLE_SPECS, buildBotSetupPlan, resolveBrowseBin } from './plan.mts'
import type {
  BotRole,
  BotRoleCliDefaults,
  BotSetupDeps,
  BotSetupOptions,
  BotSetupPlan,
  BotSetupResult,
  RepoMetadata,
} from './plan.mts'

export * from './cli.mts'
export * from './github-verify.mts'
export * from './plan.mts'

interface ResolvedDeps {
  readonly runCommand: NonNullable<BotSetupDeps['runCommand']>
  readonly exists: NonNullable<BotSetupDeps['exists']>
  readonly readFile: NonNullable<BotSetupDeps['readFile']>
  readonly listDir: NonNullable<BotSetupDeps['listDir']>
  readonly realpath: NonNullable<BotSetupDeps['realpath']>
  readonly isRegularFile: NonNullable<BotSetupDeps['isRegularFile']>
  readonly chmod: NonNullable<BotSetupDeps['chmod']>
  readonly removeFile: NonNullable<BotSetupDeps['removeFile']>
  readonly sleep: NonNullable<BotSetupDeps['sleep']>
  readonly home: string
}

function resolveSetupDeps(deps: BotSetupDeps): ResolvedDeps {
  return {
    runCommand: deps.runCommand ?? defaultRunCommand,
    exists: deps.exists ?? existsSync,
    readFile: deps.readFile ?? (filePath => readFileSync(filePath)),
    listDir: deps.listDir ?? (dirPath => readdirSync(dirPath)),
    realpath: deps.realpath ?? (dirPath => realpathSync(dirPath)),
    isRegularFile:
      deps.isRegularFile ?? (filePath => lstatSync(filePath).isFile()),
    chmod: deps.chmod ?? ((filePath, mode) => chmodSync(filePath, mode)),
    removeFile:
      deps.removeFile ?? (filePath => rmSync(filePath, { force: true })),
    sleep: deps.sleep ?? (ms => delay(ms)),
    home: deps.homeDir ?? homedir(),
  }
}

function authRequiredResult(
  plan: BotSetupPlan,
  tab: number,
  url: string,
  actions: string[],
): BotSetupResult {
  return {
    ok: false,
    status: 'auth-required',
    dryRun: false,
    role: plan.role,
    repo: plan.repo,
    appSlug: plan.appSlug,
    appIdVariable: plan.appIdVariable,
    privateKeySecret: plan.privateKeySecret,
    tab,
    url,
    nextStep: `Complete GitHub authentication / sudo confirmation in Chrome tab ${tab} (${url}), then rerun with --apply --tab ${tab}.`,
    plan,
    actions,
  }
}

function areCredentialsAlreadyConfigured(
  plan: BotSetupPlan,
  appId: string,
  runCommand: NonNullable<BotSetupDeps['runCommand']>,
): boolean {
  const existingVars = JSON.parse(
    runCommand('gh', [
      'variable',
      'list',
      '-R',
      plan.repo,
      '--json',
      'name,value',
    ]),
  ) as Array<{ name: string; value: string }>
  const existingSecrets = JSON.parse(
    runCommand('gh', ['secret', 'list', '-R', plan.repo, '--json', 'name']),
  ) as Array<{ name: string }>
  return (
    existingVars.some(
      item => item.name === plan.appIdVariable && item.value === appId,
    ) && existingSecrets.some(item => item.name === plan.privateKeySecret)
  )
}

async function resolvePrivateKeyPath(
  options: BotSetupOptions,
  client: BrowseClient,
  tab: number,
  plan: BotSetupPlan,
  alreadyConfigured: boolean,
  resolved: ResolvedDeps,
  actions: string[],
): Promise<{
  authUrl?: string
  pemPath?: string
  downloadedPemPath?: string
}> {
  if (options.pemPath) {
    return { pemPath: options.pemPath }
  }
  const shouldGenerate =
    !options.skipKey && (!alreadyConfigured || Boolean(options.rotateKey))
  if (!shouldGenerate) {
    return {}
  }
  const downloadsDir =
    options.downloadsDir ?? path.join(resolved.home, 'Downloads')
  const keyResult = await generatePrivateKeyViaBrowse(
    client,
    tab,
    plan,
    downloadsDir,
    resolved,
  )
  if (keyResult.authUrl) {
    return { authUrl: keyResult.authUrl }
  }
  actions.push(`Generated private key for ${plan.appSlug}`)
  return {
    pemPath: keyResult.pemPath,
    downloadedPemPath: keyResult.pemPath,
  }
}

async function verifyAndWireIfPemPresent(params: {
  plan: BotSetupPlan
  appId: string
  pemPath?: string | undefined
  alreadyConfigured: boolean
  resolved: ResolvedDeps
  deps: BotSetupDeps
  actions: string[]
}): Promise<number | undefined> {
  if (!params.pemPath) {
    if (params.alreadyConfigured) {
      params.actions.push(
        `Credentials ${params.plan.privateKeySecret} and ${params.plan.appIdVariable}=${params.appId} already configured on ${params.plan.repo}`,
      )
    } else {
      params.actions.push(
        `Skipped key generation and credential wiring (--skip-key); configure ${params.plan.privateKeySecret} and ${params.plan.appIdVariable}=${params.appId} on ${params.plan.repo} with --pem or without --skip-key`,
      )
    }
    return undefined
  }
  const pem = params.resolved.readFile(params.pemPath)
  const verified = await verifyAppInstallationAndPermissions(
    {
      repo: params.plan.repo,
      role: params.plan.role,
      appSlug: params.plan.appSlug,
      appId: params.appId,
      pem,
    },
    params.deps,
  )
  params.actions.push(
    `Verified installation ${verified.installationId} permissions ${JSON.stringify(verified.permissions)}`,
  )
  wireRepositoryCredentials(
    params.plan,
    params.appId,
    pem,
    params.resolved.runCommand,
  )
  params.actions.push(
    `Configured ${params.plan.privateKeySecret} and ${params.plan.appIdVariable}=${params.appId} on ${params.plan.repo}`,
  )
  return verified.installationId
}

function cleanupBrowseSession(
  client: BrowseClient,
  ownedTabs: readonly number[],
  keepOwnedTabs: boolean,
  downloadedPemPath: string | undefined,
  keepPem: boolean,
  removeFile: (filePath: string) => void,
): void {
  if (downloadedPemPath && !keepPem) {
    removeFile(downloadedPemPath)
  }
  if (keepOwnedTabs || ownedTabs.length === 0) {
    return
  }
  try {
    client.closeTabs(ownedTabs)
  } catch {
    // Ignore cleanup errors when Chrome already closed the tab.
  }
}

function acquireTab(
  client: BrowseClient,
  options: BotSetupOptions,
  plan: BotSetupPlan,
  ownedTabs: number[],
): number {
  if (options.tab !== undefined) {
    return options.tab
  }
  const group = options.groupName ?? `Pulk ${BOT_ROLE_SPECS[plan.role].label}`
  const created = client.openTab(plan.appSettingsUrl, group)
  ownedTabs.push(created)
  return created
}

export async function provisionBotApp(
  options: BotSetupOptions,
  deps: BotSetupDeps = {},
): Promise<BotSetupResult> {
  if (options.dryRun || options.preview || !options.apply) {
    const plan = buildBotSetupPlan(options)
    return {
      ok: true,
      status: options.preview && !options.dryRun ? 'preview' : 'dry-run',
      dryRun: true,
      role: plan.role,
      repo: plan.repo,
      appSlug: plan.appSlug,
      appIdVariable: plan.appIdVariable,
      privateKeySecret: plan.privateKeySecret,
      plan,
      actions: [],
    }
  }

  const resolved = resolveSetupDeps(deps)
  const metadata = JSON.parse(
    resolved.runCommand('gh', ['api', `repos/${options.repo}`]),
  ) as RepoMetadata
  const organization =
    options.organization ?? metadata.owner.type === 'Organization'
  const plan = buildBotSetupPlan({ ...options, organization })
  const browseBin = resolveBrowseBin(
    options.browseBin,
    resolved.exists,
    resolved.home,
    deps.env,
  )
  assertBrowseConnected(browseBin, resolved.runCommand)

  const client = createBrowseClient(browseBin, resolved.runCommand)
  const ownedTabs: number[] = []
  let keepOwnedTabs = false
  let downloadedPemPath: string | undefined
  const actions: string[] = []

  try {
    const tab = acquireTab(client, options, plan, ownedTabs)
    const reg = ensureAppRegistered(client, tab, plan, actions)
    if (reg.authUrl) {
      keepOwnedTabs = true
      return authRequiredResult(plan, tab, reg.authUrl, actions)
    }

    const appId = extractAppId(client, tab, plan)
    actions.push(`Resolved App ID ${appId}`)

    if (!options.skipInstall) {
      const inst = ensureAppInstalled(
        client,
        tab,
        plan,
        metadata,
        resolved.runCommand,
        actions,
      )
      if (inst.authUrl) {
        keepOwnedTabs = true
        return authRequiredResult(plan, tab, inst.authUrl, actions)
      }
    }

    const alreadyConfigured = areCredentialsAlreadyConfigured(
      plan,
      appId,
      resolved.runCommand,
    )
    const keyResult = await resolvePrivateKeyPath(
      options,
      client,
      tab,
      plan,
      alreadyConfigured,
      resolved,
      actions,
    )
    if (keyResult.authUrl) {
      keepOwnedTabs = true
      return authRequiredResult(plan, tab, keyResult.authUrl, actions)
    }
    downloadedPemPath = keyResult.downloadedPemPath

    const installationId = await verifyAndWireIfPemPresent({
      plan,
      appId,
      pemPath: keyResult.pemPath,
      alreadyConfigured,
      resolved,
      deps,
      actions,
    })

    return {
      ok: true,
      status: 'configured',
      dryRun: false,
      role: plan.role,
      repo: plan.repo,
      appSlug: plan.appSlug,
      appId,
      installationId,
      appIdVariable: plan.appIdVariable,
      privateKeySecret: plan.privateKeySecret,
      tab,
      plan,
      actions,
    }
  } finally {
    cleanupBrowseSession(
      client,
      ownedTabs,
      keepOwnedTabs,
      downloadedPemPath,
      Boolean(options.keepPem),
      resolved.removeFile,
    )
  }
}

export async function runBotRoleCli(
  role: BotRole,
  argv: readonly string[],
  defaults: BotRoleCliDefaults,
  deps: BotSetupDeps = {},
): Promise<number> {
  const { options, json } = parseBotCliArgs(role, argv, defaults)
  const result = await provisionBotApp(options, deps)
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(formatBotSetupResult(result))
  }
  return result.ok ? 0 : 1
}

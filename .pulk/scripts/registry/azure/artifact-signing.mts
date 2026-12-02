#!/usr/bin/env node
/**
 * @file Azure Artifact Signing OIDC planner and repository onboarding driver.
 *   Supports `plan`, `status`, and `setup` using OpenCode Browse or
 *   `agent-browser` without storing secret values in the repository.
 */

import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { createStateMachine } from '../../state-machine.mts'
import {
  buildGitHubSecretsSettingsUrl,
  defaultReadTextFile,
  inspectGitHubSecretsStatus,
  openSigningBrowserSession,
  parseGitHubScopeFlags,
  provisionGitHubSecrets,
  renderGitHubSecretCommands,
  resolveGitHubRepoMetadata,
} from '../signing-browser.mts'
import type {
  BrowserDriverMode,
  ExecCommand,
  GitHubOrgSecretVisibility,
  GitHubSecretScope,
  SigningBrowserSession,
} from '../signing-browser.mts'

export const AZURE_FEDERATED_ISSUER =
  'https://token.actions.githubusercontent.com'
export const AZURE_FEDERATED_AUDIENCE = 'api://AzureADTokenExchange'
export const AZURE_PORTAL_SIGNING_URL =
  'https://portal.azure.com/#browse/Microsoft.CodeSigning%2FcodeSigningAccounts'

export const AZURE_SIGNING_SECRET_NAMES = [
  'AZURE_TENANT_ID',
  'AZURE_CLIENT_ID',
  'AZURE_SUBSCRIPTION_ID',
  'AZURE_ARTIFACT_SIGNING_ENDPOINT',
  'AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME',
  'AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME',
] as const

export type AzureOnboardingState =
  | 'idle'
  | 'resolving-repo'
  | 'opening-portal'
  | 'awaiting-auth'
  | 'reading-azure'
  | 'configuring-fic'
  | 'configuring-github'
  | 'done'
  | 'failed'

const AZURE_ONBOARDING_TRANSITIONS: Readonly<
  Record<AzureOnboardingState, readonly AzureOnboardingState[]>
> = Object.freeze({
  idle: ['resolving-repo', 'opening-portal', 'failed'],
  'resolving-repo': ['opening-portal', 'done', 'failed'],
  'opening-portal': ['awaiting-auth', 'reading-azure', 'failed'],
  'awaiting-auth': ['reading-azure', 'failed'],
  'reading-azure': ['configuring-fic', 'done', 'failed'],
  'configuring-fic': ['configuring-github', 'done', 'failed'],
  'configuring-github': ['done', 'failed'],
  done: [],
  failed: [],
})

export interface AzureFederatedSubjectInput {
  readonly owner: string
  readonly ownerId: number | string
  readonly repo: string
  readonly repoId: number | string
  readonly environment: string
}

function assertSlug(value: string, label: string): string {
  const trimmed = value.trim()
  if (!/^[A-Za-z0-9._-]+$/u.test(trimmed)) {
    throw new TypeError(`Invalid ${label}: "${value}".`)
  }
  return trimmed
}

function assertPositiveId(value: number | string, label: string): string {
  const text = String(value).trim()
  if (!/^[1-9][0-9]*$/u.test(text)) {
    throw new TypeError(`Invalid ${label}: "${String(value)}".`)
  }
  return text
}

export function buildAzureFederatedSubject(
  input: AzureFederatedSubjectInput,
): string {
  const owner = assertSlug(input.owner, 'GitHub owner')
  const ownerId = assertPositiveId(input.ownerId, 'GitHub owner ID')
  const repo = assertSlug(input.repo, 'GitHub repository')
  const repoId = assertPositiveId(input.repoId, 'GitHub repository ID')
  const environment = assertSlug(input.environment, 'GitHub environment')
  return `repo:${owner}@${ownerId}/${repo}@${repoId}:environment:${environment}`
}

export function renderAzureSigningPlan(
  input: AzureFederatedSubjectInput & {
    readonly scope?: GitHubSecretScope | undefined
    readonly org?: string | undefined
    readonly visibility?: GitHubOrgSecretVisibility | undefined
    readonly selectedRepos?: readonly string[] | undefined
  },
): string {
  const scope = input.scope ?? 'env'
  const subject = buildAzureFederatedSubject(input)
  const repoSlug = `${input.owner.trim()}/${input.repo.trim()}`
  const envName = input.environment.trim()
  const settingsUrl = buildGitHubSecretsSettingsUrl({
    scope,
    repoSlug,
    environment: envName,
    org: input.org,
  })
  const commands = renderGitHubSecretCommands(
    {
      scope,
      repoSlug,
      environment: envName,
      org: input.org,
      visibility: input.visibility,
      selectedRepos: input.selectedRepos,
    },
    AZURE_SIGNING_SECRET_NAMES,
  )
  const lines = [
    `Azure Artifact Signing OIDC plan for ${scope === 'org' ? `org ${input.org}` : repoSlug} (${envName}):`,
    `  Issuer:   ${AZURE_FEDERATED_ISSUER}`,
    `  Audience: ${AZURE_FEDERATED_AUDIENCE}`,
    `  Subject:  ${subject}`,
    `  Settings: ${settingsUrl}`,
    '',
    `Required GitHub ${scope === 'org' ? 'Organization' : scope === 'repo' ? 'Repository' : 'Environment'} secrets:`,
    ...commands.map(cmd => `  ${cmd}`),
  ]
  if (scope !== 'env') {
    lines.push(
      '',
      `Note: CI jobs must still use \`environment: ${envName}\` so GitHub mints the Entra OIDC subject above.`,
    )
  }
  return lines.join('\n')
}

export interface AzurePortalStatus {
  readonly signedIn: boolean
  readonly url: string
  readonly title: string
  readonly driver: BrowserDriverMode
}

export type AzureFicStatus = 'created' | 'updated' | 'skipped' | 'manual'

export function ensureAzureFederatedCredential(
  config: {
    readonly appId: string
    readonly credentialName: string
    readonly subject: string
  },
  exec: ExecCommand = defaultExec,
): 'created' | 'updated' | 'skipped' {
  const raw = exec('az', [
    'ad',
    'app',
    'federated-credential',
    'list',
    '--id',
    config.appId,
    '-o',
    'json',
  ])
  const existing = JSON.parse(raw || '[]') as Array<{
    name?: string
    issuer?: string
    subject?: string
  }>
  const params = JSON.stringify({
    name: config.credentialName,
    issuer: AZURE_FEDERATED_ISSUER,
    subject: config.subject,
    audiences: [AZURE_FEDERATED_AUDIENCE],
  })
  const match = existing.find(item => item.name === config.credentialName)
  if (match) {
    if (
      match.subject === config.subject &&
      match.issuer === AZURE_FEDERATED_ISSUER
    ) {
      return 'skipped'
    }
    exec('az', [
      'ad',
      'app',
      'federated-credential',
      'update',
      '--id',
      config.appId,
      '--federated-credential-id',
      config.credentialName,
      '--parameters',
      params,
    ])
    return 'updated'
  }
  exec('az', [
    'ad',
    'app',
    'federated-credential',
    'create',
    '--id',
    config.appId,
    '--parameters',
    params,
  ])
  return 'created'
}

export interface AzureSetupOptions {
  readonly repoSlug: string
  readonly environment: string
  readonly scope?: GitHubSecretScope | undefined
  readonly org?: string | undefined
  readonly visibility?: GitHubOrgSecretVisibility | undefined
  readonly selectedRepos?: readonly string[] | undefined
  readonly driver: BrowserDriverMode
  readonly session?: string | undefined
  readonly appId?: string | undefined
  readonly accountName?: string | undefined
  readonly profileName?: string | undefined
  readonly endpoint?: string | undefined
  readonly envFile?: string | undefined
  readonly apply: boolean
  readonly env?: NodeJS.ProcessEnv | undefined
}

export interface AzureSetupResult {
  readonly ok: true
  readonly dryRun: boolean
  readonly scope: GitHubSecretScope
  readonly repo: string
  readonly environment: string
  readonly settingsUrl: string
  readonly credentialName: string
  readonly subject: string
  readonly ficStatus: AzureFicStatus
  readonly secretNames: readonly string[]
}

export interface AzureSigningDeps {
  readonly openSession?: typeof openSigningBrowserSession | undefined
  readonly resolveRepo?: typeof resolveGitHubRepoMetadata | undefined
  readonly provisionGitHubSecrets?: typeof provisionGitHubSecrets | undefined
  readonly ensureFic?: typeof ensureAzureFederatedCredential | undefined
  readonly readFile?: ((filePath: string) => string) | undefined
  readonly exec?: ExecCommand | undefined
}

async function readPortalSummary(
  session: SigningBrowserSession,
): Promise<{ signedIn: boolean; url: string; title: string }> {
  const info = await session.evaluate<{
    signedIn: boolean
    url: string
    title: string
  }>(
    `() => ({
      url: location.href,
      title: document.title || '',
      signedIn: !/login\\.microsoftonline\\.com|login\\.live\\.com/i.test(location.hostname),
    })`,
  )
  return {
    signedIn: info?.signedIn === true,
    url: typeof info?.url === 'string' ? info.url : '',
    title: typeof info?.title === 'string' ? info.title : '',
  }
}

export async function checkAzurePortalStatus(
  options: {
    readonly driver: BrowserDriverMode
    readonly session?: string | undefined
  },
  deps: AzureSigningDeps = {},
): Promise<AzurePortalStatus> {
  const openSession = deps.openSession ?? openSigningBrowserSession
  const browser = await openSession({
    driver: options.driver,
    allowedOrigins: [
      'https://portal.azure.com',
      'https://login.microsoftonline.com',
      'https://login.live.com',
    ],
    group: 'azure-artifact-signing',
    targetUrl: AZURE_PORTAL_SIGNING_URL,
    session: options.session,
  })
  try {
    let summary = await readPortalSummary(browser)
    if (!summary.signedIn) {
      const continued = await browser.handoff(
        'Sign in to Azure Portal in Chrome so Pulk can inspect your Artifact Signing account.',
      )
      if (continued) {
        await browser.navigate(AZURE_PORTAL_SIGNING_URL)
        summary = await readPortalSummary(browser)
      }
    }
    return { ...summary, driver: browser.driver }
  } finally {
    await browser.close()
  }
}

export async function setupAzureRepoSigning(
  options: AzureSetupOptions,
  deps: AzureSigningDeps = {},
): Promise<AzureSetupResult> {
  const machine = createStateMachine<AzureOnboardingState>(
    'idle',
    AZURE_ONBOARDING_TRANSITIONS,
  )
  const scope: GitHubSecretScope = options.scope ?? 'env'
  const resolveRepo = deps.resolveRepo ?? resolveGitHubRepoMetadata
  const openSession = deps.openSession ?? openSigningBrowserSession
  const provision = deps.provisionGitHubSecrets ?? provisionGitHubSecrets
  const ensureFic = deps.ensureFic ?? ensureAzureFederatedCredential
  const readFile = deps.readFile ?? defaultReadTextFile
  const settingsUrl = buildGitHubSecretsSettingsUrl({
    scope,
    repoSlug: options.repoSlug,
    environment: options.environment,
    org: options.org,
  })

  let browser: SigningBrowserSession | undefined
  try {
    machine.transition('resolving-repo')
    const hasExplicitRepo =
      scope !== 'org' ||
      (Boolean(options.repoSlug) && options.repoSlug !== 'owner/repo')
    const meta = hasExplicitRepo
      ? resolveRepo(options.repoSlug, deps.exec)
      : undefined
    const subject = meta
      ? buildAzureFederatedSubject({
          owner: meta.owner,
          ownerId: meta.ownerId,
          repo: meta.repo,
          repoId: meta.repoId,
          environment: options.environment,
        })
      : ''
    const credentialName = meta
      ? `${meta.repo}-${options.environment}`
      : `${options.org}-${options.environment}`

    if (!options.apply) {
      machine.transition('done')
      return {
        ok: true,
        dryRun: true,
        scope,
        repo: options.repoSlug,
        environment: options.environment,
        settingsUrl,
        credentialName,
        subject,
        ficStatus: 'skipped',
        secretNames: [...AZURE_SIGNING_SECRET_NAMES],
      }
    }

    machine.transition('opening-portal')
    browser = await openSession({
      driver: options.driver,
      allowedOrigins: [
        'https://portal.azure.com',
        'https://login.microsoftonline.com',
        'https://login.live.com',
      ],
      group: 'azure-artifact-signing',
      targetUrl: AZURE_PORTAL_SIGNING_URL,
      session: options.session,
    })

    const summary = await readPortalSummary(browser)
    if (!summary.signedIn) {
      machine.transition('awaiting-auth')
      const continued = await browser.handoff(
        'Sign in to Azure Portal so Pulk can configure Entra OIDC and GitHub secrets.',
      )
      if (!continued) {
        throw new Error('Azure Portal sign-in handoff did not complete.')
      }
      await browser.navigate(AZURE_PORTAL_SIGNING_URL)
      await readPortalSummary(browser)
    }

    machine.transition('reading-azure')
    const fileEnv = options.envFile
      ? (JSON.parse(readFile(options.envFile)) as Record<string, string>)
      : {}
    const env = options.env ?? process.env
    const tenantId =
      env['AZURE_TENANT_ID']?.trim() || fileEnv['AZURE_TENANT_ID']?.trim() || ''
    const clientId =
      options.appId?.trim() ||
      env['AZURE_CLIENT_ID']?.trim() ||
      fileEnv['AZURE_CLIENT_ID']?.trim() ||
      ''
    const subscriptionId =
      env['AZURE_SUBSCRIPTION_ID']?.trim() ||
      fileEnv['AZURE_SUBSCRIPTION_ID']?.trim() ||
      ''
    const endpoint =
      options.endpoint?.trim() ||
      env['AZURE_ARTIFACT_SIGNING_ENDPOINT']?.trim() ||
      fileEnv['AZURE_ARTIFACT_SIGNING_ENDPOINT']?.trim() ||
      'https://eus.codesigning.azure.net/'
    const accountName =
      options.accountName?.trim() ||
      env['AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME']?.trim() ||
      fileEnv['AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME']?.trim() ||
      ''
    const profileName =
      options.profileName?.trim() ||
      env['AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME']?.trim() ||
      fileEnv['AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME']?.trim() ||
      ''

    if (
      !tenantId ||
      !clientId ||
      !subscriptionId ||
      !accountName ||
      !profileName
    ) {
      throw new Error(
        'Missing AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_SUBSCRIPTION_ID, AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME, or AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME.',
      )
    }

    machine.transition('configuring-fic')
    const ficUrl = `https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationMenuBlade/~/Credentials/appId/${clientId}/isMSAApp~/false`
    await browser.navigate(ficUrl)
    let ficStatus: AzureFicStatus = 'skipped'
    if (subject) {
      try {
        ficStatus = ensureFic(
          { appId: clientId, credentialName, subject },
          deps.exec,
        )
      } catch {
        const continued = await browser.handoff(
          `Add or update Federated Credential "${credentialName}" with issuer ${AZURE_FEDERATED_ISSUER}, audience ${AZURE_FEDERATED_AUDIENCE}, and subject ${subject}.`,
        )
        if (!continued) {
          throw new Error('Azure Federated Credential handoff did not complete.')
        }
        ficStatus = 'manual'
      }
    }

    machine.transition('configuring-github')
    const secrets = {
      AZURE_TENANT_ID: tenantId,
      AZURE_CLIENT_ID: clientId,
      AZURE_SUBSCRIPTION_ID: subscriptionId,
      AZURE_ARTIFACT_SIGNING_ENDPOINT: endpoint,
      AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME: accountName,
      AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME: profileName,
    }
    const secretNames =
      scope === 'org'
        ? provision(
            {
              scope: 'org',
              org: options.org!,
              visibility: options.visibility ?? 'private',
              selectedRepos: options.selectedRepos,
              secrets,
            },
            deps.exec,
          )
        : scope === 'repo'
          ? provision(
              {
                scope: 'repo',
                repoSlug: options.repoSlug,
                secrets,
              },
              deps.exec,
            )
          : provision(
              {
                scope: 'env',
                repoSlug: options.repoSlug,
                isPrivate: meta!.isPrivate,
                environment: options.environment,
                secrets,
              },
              deps.exec,
            )

    machine.transition('done')
    return {
      ok: true,
      dryRun: false,
      scope,
      repo: options.repoSlug,
      environment: options.environment,
      settingsUrl,
      credentialName,
      subject,
      ficStatus,
      secretNames,
    }
  } catch (error) {
    machine.transition('failed')
    throw error
  } finally {
    if (browser) {
      await browser.close()
    }
  }
}

export interface ScriptMeta {
  readonly describe: string
  readonly help: string
  readonly json: 'native'
  readonly intents: readonly string[]
  readonly mutates: boolean
  readonly recipes: ReadonlyArray<{
    readonly intent: string
    readonly args: readonly string[]
    readonly mutates: boolean
    readonly describe: string
  }>
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Plan, inspect, and onboard Azure Artifact Signing OIDC and GitHub secrets for a repository or organization',
  help: 'Usage: node .pulk/scripts/registry/azure/artifact-signing.mts [plan|status|secrets|setup] [--scope <env|repo|org>] [--repo <owner/repo>] [--environment <name>] [--org <org>] [--visibility <all|private|selected>] [--repos <r1,r2>] [--owner-id <id>] [--repo-id <id>] [--app-id <id>] [--account <name>] [--profile <name>] [--endpoint <url>] [--browse | --agent-browser] [--session <id>] [--apply] [--json]',
  json: 'native',
  intents: [
    'plan azure artifact signing oidc',
    'inspect azure artifact signing status',
    'inspect azure github actions secrets',
    'setup azure artifact signing for a repository or organization',
  ],
  mutates: true,
  replaces: ['az ad app federated-credential create'],
  recipes: [
    {
      intent: 'plan azure artifact signing oidc',
      args: [
        'plan',
        '--repo',
        'owner/repo',
        '--owner-id',
        '1',
        '--repo-id',
        '1',
        '--json',
      ],
      mutates: false,
      describe: 'Preview Azure Artifact Signing OIDC subject and secrets',
    },
    {
      intent: 'inspect azure github actions secrets',
      args: ['secrets', '--scope', 'org', '--org', 'example-org', '--json'],
      mutates: false,
      describe: 'Inspect Azure signing secrets in GitHub Actions',
    },
  ],
}

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

export async function main(
  args: readonly string[] = process.argv.slice(2),
  deps: AzureSigningDeps = {},
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(SCRIPT_META.help)
    return 0
  }

  const command =
    args[0] === 'status' || args[0] === 'secrets' || args[0] === 'setup'
      ? args[0]
      : 'plan'
  const json = args.includes('--json')
  const driver: BrowserDriverMode = args.includes('--agent-browser')
    ? 'agent-browser'
    : 'browse'
  const session = readFlag(args, '--session')
  const scopeFlags = parseGitHubScopeFlags(args, 'sign-azure-artifact')

  if (command === 'plan') {
    const [owner = 'owner', repo = 'repo'] = scopeFlags.repoSlug.split('/')
    const ownerId = readFlag(args, '--owner-id') ?? '1'
    const repoId = readFlag(args, '--repo-id') ?? '1'
    const subject = buildAzureFederatedSubject({
      environment: scopeFlags.environment,
      owner,
      ownerId,
      repo,
      repoId,
    })
    const settingsUrl = buildGitHubSecretsSettingsUrl(scopeFlags)
    if (json) {
      console.log(
        JSON.stringify(
          {
            audience: AZURE_FEDERATED_AUDIENCE,
            environment: scopeFlags.environment,
            issuer: AZURE_FEDERATED_ISSUER,
            scope: scopeFlags.scope,
            org: scopeFlags.org,
            settingsUrl,
            secrets: AZURE_SIGNING_SECRET_NAMES,
            subject,
          },
          null,
          2,
        ),
      )
    } else {
      console.log(
        renderAzureSigningPlan({
          environment: scopeFlags.environment,
          owner,
          ownerId,
          repo,
          repoId,
          scope: scopeFlags.scope,
          org: scopeFlags.org,
          visibility: scopeFlags.visibility,
          selectedRepos: scopeFlags.selectedRepos,
        }),
      )
    }
    return 0
  }

  if (command === 'status') {
    const summary = await checkAzurePortalStatus({ driver, session }, deps)
    if (json) {
      console.log(JSON.stringify(summary, null, 2))
    } else {
      console.log(`Azure Portal URL: ${summary.url}`)
      console.log(`Title: ${summary.title}`)
    }
    return summary.signedIn ? 0 : 1
  }

  if (command === 'secrets') {
    const status = await inspectGitHubSecretsStatus(
      {
        scope: scopeFlags.scope,
        repoSlug: scopeFlags.repoSlug,
        environment: scopeFlags.environment,
        org: scopeFlags.org,
        expectedSecrets: AZURE_SIGNING_SECRET_NAMES,
        driver,
        session,
      },
      deps,
    )
    if (json) {
      console.log(JSON.stringify(status, null, 2))
    } else {
      console.log(
        `GitHub ${status.scope} secrets (${status.settingsUrl}): ${status.configuredSecrets.length} configured, ${status.missingSecrets.length} missing`,
      )
    }
    return status.signedIn && status.missingSecrets.length === 0 ? 0 : 1
  }

  const result = await setupAzureRepoSigning(
    {
      repoSlug: scopeFlags.repoSlug,
      environment: scopeFlags.environment,
      scope: scopeFlags.scope,
      org: scopeFlags.org,
      visibility: scopeFlags.visibility,
      selectedRepos: scopeFlags.selectedRepos,
      driver,
      session,
      appId: readFlag(args, '--app-id'),
      accountName: readFlag(args, '--account'),
      profileName: readFlag(args, '--profile'),
      endpoint: readFlag(args, '--endpoint'),
      envFile: readFlag(args, '--env-file'),
      apply: args.includes('--apply'),
    },
    deps,
  )
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(
      `${result.dryRun ? '[dry-run] ' : ''}Azure setup (${result.scope}) at ${result.settingsUrl}`,
    )
  }
  return 0
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().then(
    code => {
      process.exitCode = code
    },
    error => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    },
  )
}

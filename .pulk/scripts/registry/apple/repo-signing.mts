#!/usr/bin/env node
/**
 * @file Apple Developer ID and App Store Connect Notary repository onboarding
 *   driver (`plan | status | setup`) supporting OpenCode Browse and
 *   `agent-browser`.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { createStateMachine } from '../../state-machine.mts'
import {
  buildGitHubSecretsSettingsUrl,
  defaultExec,
  defaultReadTextFile,
  inspectGitHubSecretsStatus,
  openSigningBrowserSession,
  parseGitHubScopeFlags,
  provisionGitHubSecrets,
  renderGitHubSecretCommands,
  resolveGitHubRepoMetadata,
  writeProtectedJsonFile,
} from '../signing-browser.mts'
import type {
  BrowserDriverMode,
  ExecCommand,
  GitHubOrgSecretVisibility,
  GitHubSecretScope,
  SigningBrowserSession,
} from '../signing-browser.mts'

export const APPLE_CERTIFICATES_LIST_URL =
  'https://developer.apple.com/account/resources/certificates/list'
export const APPLE_CERTIFICATES_ADD_URL =
  'https://developer.apple.com/account/resources/certificates/add'
export const APPLE_ASC_API_KEYS_URL =
  'https://appstoreconnect.apple.com/access/integrations/api'
export const APPLE_G2_INTERMEDIATE_CA_URL =
  'https://www.apple.com/certificateauthority/DeveloperIDG2CA.cer'

export const APPLE_SIGNING_SECRET_NAMES = [
  'APPLE_TEAM_ID',
  'APPLE_DEVELOPER_ORG_NAME',
  'APPLE_DEVELOPER_ID_IDENTITY',
  'APPLE_CERTIFICATE_BASE64',
  'APPLE_P12_PASSWORD',
  'APPLE_ASC_ISSUER_ID',
  'APPLE_ASC_KEY_ID',
  'APPLE_ASC_KEY_P8_B64',
] as const

export type AppleOnboardingState =
  | 'idle'
  | 'checking-local'
  | 'opening-portal'
  | 'awaiting-auth'
  | 'smoke-testing'
  | 'configuring-github'
  | 'done'
  | 'failed'

const APPLE_ONBOARDING_TRANSITIONS: Readonly<
  Record<AppleOnboardingState, readonly AppleOnboardingState[]>
> = Object.freeze({
  idle: ['checking-local', 'opening-portal', 'failed'],
  'checking-local': ['opening-portal', 'smoke-testing', 'done', 'failed'],
  'opening-portal': ['awaiting-auth', 'smoke-testing', 'done', 'failed'],
  'awaiting-auth': ['smoke-testing', 'done', 'failed'],
  'smoke-testing': ['configuring-github', 'done', 'failed'],
  'configuring-github': ['done', 'failed'],
  done: [],
  failed: [],
})

export interface IssuedDeveloperIdSubject {
  readonly identityLabel: string
  readonly teamId: string
  readonly orgName: string
}

export function parseIssuedDeveloperIdSubject(
  opensslSubjectOut: string,
): IssuedDeveloperIdSubject {
  const cnMatch = /CN\s*=\s*(Developer ID Application:\s*(.+?)\s*\(([A-Z0-9]{10})\))/u.exec(
    opensslSubjectOut,
  )
  if (!cnMatch) {
    throw new Error(
      `Could not parse Developer ID Application subject from: ${opensslSubjectOut}`,
    )
  }
  return {
    identityLabel: cnMatch[1]!.trim(),
    orgName: cnMatch[2]!.trim(),
    teamId: cnMatch[3]!.trim(),
  }
}

const UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu
const KEY_ID_RE = /^[A-Z0-9]{10}$/u

export function buildAppleSigningEnvBundle(input: {
  readonly certSubjectOut: string
  readonly p12Bytes: Buffer
  readonly p12Password: string
  readonly ascIssuerId: string
  readonly ascKeyId: string
  readonly ascP8Bytes: Buffer
}): Record<(typeof APPLE_SIGNING_SECRET_NAMES)[number], string> {
  const parsed = parseIssuedDeveloperIdSubject(input.certSubjectOut)
  if (input.p12Bytes.length === 0) {
    throw new Error('Apple .p12 certificate bundle is empty.')
  }
  if (!input.p12Password.trim() || /[\r\n]/u.test(input.p12Password)) {
    throw new Error('Missing or invalid APPLE_P12_PASSWORD.')
  }
  const issuerId = input.ascIssuerId.trim()
  if (!UUID_RE.test(issuerId)) {
    throw new Error('APPLE_ASC_ISSUER_ID must be a valid UUID.')
  }
  const keyId = input.ascKeyId.trim()
  if (!KEY_ID_RE.test(keyId)) {
    throw new Error('APPLE_ASC_KEY_ID must be a 10-character key ID.')
  }
  const p8Text = input.ascP8Bytes.toString('utf8')
  if (!p8Text.includes('BEGIN PRIVATE KEY')) {
    throw new Error('Invalid App Store Connect .p8 private key.')
  }
  return {
    APPLE_TEAM_ID: parsed.teamId,
    APPLE_DEVELOPER_ORG_NAME: parsed.orgName,
    APPLE_DEVELOPER_ID_IDENTITY: parsed.identityLabel,
    APPLE_CERTIFICATE_BASE64: input.p12Bytes.toString('base64'),
    APPLE_P12_PASSWORD: input.p12Password,
    APPLE_ASC_ISSUER_ID: issuerId,
    APPLE_ASC_KEY_ID: keyId,
    APPLE_ASC_KEY_P8_B64: input.ascP8Bytes.toString('base64'),
  }
}

export function writeAppleSigningEnvBundle(
  options: {
    readonly certPath: string
    readonly p12Path: string
    readonly p8Path: string
    readonly outPath: string
    readonly env?: NodeJS.ProcessEnv | undefined
  },
  deps: {
    readonly exec?: ExecCommand | undefined
    readonly readBytes?: ((filePath: string) => Buffer) | undefined
    readonly writeBundle?: typeof writeProtectedJsonFile | undefined
  } = {},
): {
  readonly outPath: string
  readonly teamId: string
  readonly identityLabel: string
  readonly secretNames: readonly string[]
} {
  const exec = deps.exec ?? defaultExec
  const readBytes = deps.readBytes ?? readFileSync
  const writeBundle = deps.writeBundle ?? writeProtectedJsonFile
  const env = options.env ?? process.env
  const x509Args = options.certPath.endsWith('.pem')
    ? ['x509', '-in', options.certPath, '-noout', '-subject']
    : ['x509', '-inform', 'der', '-in', options.certPath, '-noout', '-subject']
  const certSubjectOut = exec('openssl', x509Args)
  const bundle = buildAppleSigningEnvBundle({
    certSubjectOut,
    p12Bytes: readBytes(options.p12Path),
    p12Password: env['APPLE_P12_PASSWORD'] ?? '',
    ascIssuerId: env['APPLE_ASC_ISSUER_ID'] ?? '',
    ascKeyId: env['APPLE_ASC_KEY_ID'] ?? '',
    ascP8Bytes: readBytes(options.p8Path),
  })
  const outPath = writeBundle(options.outPath, bundle)
  return {
    outPath,
    teamId: bundle.APPLE_TEAM_ID,
    identityLabel: bundle.APPLE_DEVELOPER_ID_IDENTITY,
    secretNames: [...APPLE_SIGNING_SECRET_NAMES],
  }
}

export function renderAppleRepoSigningPlan(config: {
  readonly repo: string
  readonly environment: string
  readonly teamId: string
  readonly orgName: string
  readonly scope?: GitHubSecretScope | undefined
  readonly org?: string | undefined
  readonly visibility?: GitHubOrgSecretVisibility | undefined
  readonly selectedRepos?: readonly string[] | undefined
}): string {
  const scope = config.scope ?? 'env'
  const settingsUrl = buildGitHubSecretsSettingsUrl({
    scope,
    repoSlug: config.repo,
    environment: config.environment,
    org: config.org,
  })
  const commands = renderGitHubSecretCommands(
    {
      scope,
      repoSlug: config.repo,
      environment: config.environment,
      org: config.org,
      visibility: config.visibility,
      selectedRepos: config.selectedRepos,
    },
    APPLE_SIGNING_SECRET_NAMES,
  )
  return [
    `Apple Developer ID signing plan for ${scope === 'org' ? `org ${config.org}` : `${config.repo} (${config.environment})`}:`,
    `  Identity: Developer ID Application: ${config.orgName} (${config.teamId})`,
    '  CI step:  node .pulk/scripts/apple/ci-sign.mts --notarize <file...>',
    `  Settings: ${settingsUrl}`,
    '',
    `Required GitHub ${scope === 'org' ? 'Organization' : scope === 'repo' ? 'Repository' : 'Environment'} secrets:`,
    ...commands.map(cmd => `  ${cmd}`),
  ].join('\n')
}

export interface ApplePortalStatus {
  readonly keychainValid: boolean
  readonly portalState: 'readable' | 'pending' | 'signed-out'
  readonly portalCertCount: number
  readonly teamId: string
  readonly driver: BrowserDriverMode
}

export interface AppleSetupOptions {
  readonly repoSlug: string
  readonly environment: string
  readonly scope?: GitHubSecretScope | undefined
  readonly org?: string | undefined
  readonly visibility?: GitHubOrgSecretVisibility | undefined
  readonly selectedRepos?: readonly string[] | undefined
  readonly driver: BrowserDriverMode
  readonly session?: string | undefined
  readonly envFile?: string | undefined
  readonly apply: boolean
}

export interface AppleSetupResult {
  readonly ok: true
  readonly dryRun: boolean
  readonly scope: GitHubSecretScope
  readonly repo: string
  readonly environment: string
  readonly settingsUrl: string
  readonly secretNames: readonly string[]
}

export interface AppleSigningDeps {
  readonly openSession?: typeof openSigningBrowserSession | undefined
  readonly resolveRepo?: typeof resolveGitHubRepoMetadata | undefined
  readonly provisionGitHubSecrets?: typeof provisionGitHubSecrets | undefined
  readonly exec?: ExecCommand | undefined
  readonly readFile?: ((filePath: string) => string) | undefined
  readonly smokeTest?: ((env: Readonly<Record<string, string>>) => void) | undefined
}

export async function checkAppleSigningStatus(
  options: {
    readonly driver: BrowserDriverMode
    readonly session?: string | undefined
  },
  deps: AppleSigningDeps = {},
): Promise<ApplePortalStatus> {
  const exec = deps.exec ?? defaultExec
  const keychainOut = exec('security', [
    'find-identity',
    '-v',
    '-p',
    'codesigning',
  ])
  const keychainValid = !/0 valid identities found/i.test(keychainOut)

  const openSession = deps.openSession ?? openSigningBrowserSession
  const browser = await openSession({
    driver: options.driver,
    allowedOrigins: [
      'https://developer.apple.com',
      'https://idmsa.apple.com',
      'https://account.apple.com',
      'https://appstoreconnect.apple.com',
    ],
    group: 'apple-developer-id',
    targetUrl: APPLE_CERTIFICATES_LIST_URL,
    session: options.session,
  })
  try {
    const readPage = async () =>
      await browser.evaluate<{
        portalState: 'readable' | 'pending' | 'signed-out'
        portalCertCount: number
        teamId: string
      }>(
        `() => {
          const text = document.body?.innerText || '';
          if (location.origin !== 'https://developer.apple.com') {
            return { portalState: 'signed-out', portalCertCount: 0, teamId: '' };
          }
          if (/\\(Pending\\)|complete your purchase/i.test(text)) {
            return { portalState: 'pending', portalCertCount: 0, teamId: '' };
          }
          const teamId = /\\b([A-Z0-9]{10})\\b/.exec(text)?.[1] || '';
          const portalCertCount = text.match(/Developer ID Application/g)?.length || 0;
          return { portalState: 'readable', portalCertCount, teamId };
        }`,
      )
    let pageInfo = await readPage()
    if (pageInfo.portalState === 'signed-out') {
      const continued = await browser.handoff(
        'Sign in to developer.apple.com in Chrome so Pulk can inspect your certificates.',
      )
      if (continued) {
        await browser.navigate(APPLE_CERTIFICATES_LIST_URL)
        pageInfo = await readPage()
      }
    }
    return {
      keychainValid,
      portalState: pageInfo.portalState,
      portalCertCount: pageInfo.portalCertCount,
      teamId: pageInfo.teamId,
      driver: browser.driver,
    }
  } finally {
    await browser.close()
  }
}

export async function setupAppleRepoSigning(
  options: AppleSetupOptions,
  deps: AppleSigningDeps = {},
): Promise<AppleSetupResult> {
  const machine = createStateMachine<AppleOnboardingState>(
    'idle',
    APPLE_ONBOARDING_TRANSITIONS,
  )
  const scope: GitHubSecretScope = options.scope ?? 'env'
  const resolveRepo = deps.resolveRepo ?? resolveGitHubRepoMetadata
  const provision = deps.provisionGitHubSecrets ?? provisionGitHubSecrets
  const readFile = deps.readFile ?? defaultReadTextFile
  const settingsUrl = buildGitHubSecretsSettingsUrl({
    scope,
    repoSlug: options.repoSlug,
    environment: options.environment,
    org: options.org,
  })

  let browser: SigningBrowserSession | undefined
  try {
    machine.transition('checking-local')
    const meta =
      scope === 'org'
        ? undefined
        : resolveRepo(options.repoSlug, deps.exec)

    if (!options.apply) {
      machine.transition('done')
      return {
        ok: true,
        dryRun: true,
        scope,
        repo: options.repoSlug,
        environment: options.environment,
        settingsUrl,
        secretNames: [...APPLE_SIGNING_SECRET_NAMES],
      }
    }

    if (!options.envFile) {
      machine.transition('opening-portal')
      const openSession = deps.openSession ?? openSigningBrowserSession
      browser = await openSession({
        driver: options.driver,
        allowedOrigins: [
          'https://developer.apple.com',
          'https://idmsa.apple.com',
          'https://appstoreconnect.apple.com',
        ],
        group: 'apple-developer-id',
        targetUrl: APPLE_CERTIFICATES_ADD_URL,
        session: options.session,
      })
      const continued = await browser.handoff(
        'Complete Apple Developer ID certificate and App Store Connect API key setup, then pass --env-file.',
      )
      if (!continued) {
        throw new Error('Apple Developer Portal handoff did not complete.')
      }
    }

    const secrets = JSON.parse(readFile(options.envFile!)) as Record<
      string,
      string
    >
    for (const name of APPLE_SIGNING_SECRET_NAMES) {
      if (!secrets[name]?.trim()) {
        throw new Error(`Missing ${name} in ${options.envFile}.`)
      }
    }

    machine.transition('smoke-testing')
    if (deps.smokeTest) {
      deps.smokeTest(secrets)
    }

    machine.transition('configuring-github')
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
    'Plan, inspect, and onboard Apple Developer ID signing and notarization for a repository or organization',
  help: 'Usage: node .pulk/scripts/registry/apple/repo-signing.mts [plan|status|secrets|bundle|setup] [--scope <env|repo|org>] [--repo <owner/repo>] [--environment <name>] [--org <org>] [--visibility <all|private|selected>] [--repos <r1,r2>] [--team-id <id>] [--org-name <name>] [--cert <cer>] [--p12 <p12>] [--p8 <p8>] [--env-file <json>] [--browse | --agent-browser] [--session <id>] [--apply] [--json]',
  json: 'native',
  intents: [
    'plan apple developer id signing',
    'inspect apple developer id status',
    'inspect apple github actions secrets',
    'bundle apple developer id secrets',
    'setup apple developer id signing for a repository or organization',
  ],
  mutates: true,
  recipes: [
    {
      intent: 'plan apple developer id signing',
      args: ['plan', '--repo', 'owner/repo', '--team-id', 'TEAMID1234', '--json'],
      mutates: false,
      describe: 'Preview Apple Developer ID secrets and CI signing command',
    },
    {
      intent: 'inspect apple github actions secrets',
      args: ['secrets', '--scope', 'org', '--org', 'example-org', '--json'],
      mutates: false,
      describe: 'Inspect Apple signing secrets in GitHub Actions',
    },
  ],
}

function readFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

export async function main(
  args: readonly string[] = process.argv.slice(2),
  deps: AppleSigningDeps = {},
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(SCRIPT_META.help)
    return 0
  }

  const command =
    args[0] === 'status' ||
    args[0] === 'secrets' ||
    args[0] === 'bundle' ||
    args[0] === 'setup'
      ? args[0]
      : 'plan'
  const json = args.includes('--json')
  const driver: BrowserDriverMode = args.includes('--agent-browser')
    ? 'agent-browser'
    : 'browse'
  const session = readFlag(args, '--session')
  const scopeFlags = parseGitHubScopeFlags(args, 'sign-apple-developer-id')
  const teamId =
    readFlag(args, '--team-id') ??
    process.env['APPLE_TEAM_ID']?.trim() ??
    'TEAMID1234'
  const orgName =
    readFlag(args, '--org-name') ??
    process.env['APPLE_DEVELOPER_ORG_NAME']?.trim() ??
    'Example Org'

  if (command === 'plan') {
    const settingsUrl = buildGitHubSecretsSettingsUrl(scopeFlags)
    if (json) {
      console.log(
        JSON.stringify(
          {
            scope: scopeFlags.scope,
            repo: scopeFlags.repoSlug,
            environment: scopeFlags.environment,
            org: scopeFlags.org,
            settingsUrl,
            teamId,
            orgName,
            secrets: APPLE_SIGNING_SECRET_NAMES,
          },
          null,
          2,
        ),
      )
    } else {
      console.log(
        renderAppleRepoSigningPlan({
          repo: scopeFlags.repoSlug,
          environment: scopeFlags.environment,
          teamId,
          orgName,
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
    const status = await checkAppleSigningStatus({ driver, session }, deps)
    if (json) {
      console.log(JSON.stringify(status, null, 2))
    } else {
      console.log(
        `Apple status (${status.driver}): keychain=${status.keychainValid}, portal=${status.portalState}, certs=${status.portalCertCount}`,
      )
    }
    return status.portalState === 'readable' ? 0 : 1
  }

  if (command === 'secrets') {
    const status = await inspectGitHubSecretsStatus(
      {
        scope: scopeFlags.scope,
        repoSlug: scopeFlags.repoSlug,
        environment: scopeFlags.environment,
        org: scopeFlags.org,
        expectedSecrets: APPLE_SIGNING_SECRET_NAMES,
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

  if (command === 'bundle') {
    const certPath = readFlag(args, '--cert')
    const p12Path = readFlag(args, '--p12')
    const p8Path = readFlag(args, '--p8')
    const outPath = readFlag(args, '--env-file')
    if (!certPath || !p12Path || !p8Path || !outPath) {
      throw new TypeError(
        'bundle requires --cert <cer>, --p12 <p12>, --p8 <p8>, and --env-file <out.json>.',
      )
    }
    const bundled = writeAppleSigningEnvBundle(
      { certPath, p12Path, p8Path, outPath },
      { exec: deps.exec },
    )
    if (json) {
      console.log(JSON.stringify(bundled, null, 2))
    } else {
      console.log(
        `Wrote ${bundled.secretNames.length} Apple signing secrets for ${bundled.teamId} to ${bundled.outPath}`,
      )
    }
    return 0
  }

  const result = await setupAppleRepoSigning(
    {
      repoSlug: scopeFlags.repoSlug,
      environment: scopeFlags.environment,
      scope: scopeFlags.scope,
      org: scopeFlags.org,
      visibility: scopeFlags.visibility,
      selectedRepos: scopeFlags.selectedRepos,
      driver,
      session,
      envFile: readFlag(args, '--env-file'),
      apply: args.includes('--apply'),
    },
    deps,
  )
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(
      `${result.dryRun ? '[dry-run] ' : ''}Apple setup (${result.scope}) at ${result.settingsUrl}`,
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

/**
 * @file Pure planning, validation, FormData verification, and CLI argument
 *   helpers for least-privilege GitHub App bot setup (`check`, `pr`,
 *   `release`).
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export type BotRole = 'check' | 'pr' | 'release'

export interface BotRoleSpec {
  readonly role: BotRole
  readonly slugSuffix: string
  readonly label: string
  readonly description: string
  readonly queryPermissions: Readonly<Record<string, 'read' | 'write'>>
  readonly installationPermissions: Readonly<Record<string, 'read' | 'write'>>
  readonly zeroWritePermissions: boolean
}

export const BOT_ROLE_SPECS: Readonly<Record<BotRole, BotRoleSpec>> = {
  check: {
    role: 'check',
    slugSuffix: 'check-bot',
    label: 'Check bot',
    description:
      'Read-only pre-flight check GitHub App (Administration: Read-only, Variables: Read-only, zero write permissions).',
    queryPermissions: {
      administration: 'read',
      actions_variables: 'read',
    },
    installationPermissions: {
      actions_variables: 'read',
      administration: 'read',
      metadata: 'read',
    },
    zeroWritePermissions: true,
  },
  pr: {
    role: 'pr',
    slugSuffix: 'pr-bot',
    label: 'PR bot',
    description:
      'Least-privilege PR automation GitHub App (Contents: Read and write, Pull requests: Read and write).',
    queryPermissions: {
      contents: 'write',
      pull_requests: 'write',
    },
    installationPermissions: {
      contents: 'write',
      metadata: 'read',
      pull_requests: 'write',
    },
    zeroWritePermissions: false,
  },
  release: {
    role: 'release',
    slugSuffix: 'release-bot',
    label: 'Release bot',
    description:
      'Least-privilege release publishing GitHub App (Contents: Read and write).',
    queryPermissions: {
      contents: 'write',
    },
    installationPermissions: {
      contents: 'write',
      metadata: 'read',
    },
    zeroWritePermissions: false,
  },
}

export interface BotSetupOptions {
  readonly role: BotRole
  readonly repo: string
  readonly prefix: string
  readonly organization?: boolean | undefined
  readonly appName?: string | undefined
  readonly appSlug?: string | undefined
  readonly pemPath?: string | undefined
  readonly downloadsDir?: string | undefined
  readonly browseBin?: string | undefined
  readonly tab?: number | undefined
  readonly apply?: boolean | undefined
  readonly dryRun?: boolean | undefined
  readonly preview?: boolean | undefined
  readonly keepPem?: boolean | undefined
  readonly rotateKey?: boolean | undefined
  readonly skipInstall?: boolean | undefined
  readonly skipKey?: boolean | undefined
  readonly groupName?: string | undefined
}

export interface BotSetupPlan {
  readonly role: BotRole
  readonly repo: string
  readonly owner: string
  readonly repoName: string
  readonly organization: boolean
  readonly prefix: string
  readonly appName: string
  readonly appSlug: string
  readonly appIdVariable: string
  readonly privateKeySecret: string
  readonly settingsBaseUrl: string
  readonly registrationUrl: string
  readonly appSettingsUrl: string
  readonly keyPairsUrl: string
  readonly installationsUrl: string
  readonly queryPermissions: Readonly<Record<string, 'read' | 'write'>>
  readonly installationPermissions: Readonly<Record<string, 'read' | 'write'>>
  readonly zeroWritePermissions: boolean
  readonly steps: readonly string[]
}

export interface BotSetupResult {
  readonly ok: boolean
  readonly status: 'dry-run' | 'preview' | 'auth-required' | 'configured'
  readonly dryRun: boolean
  readonly role: BotRole
  readonly repo: string
  readonly appSlug: string
  readonly appId?: string | undefined
  readonly installationId?: number | undefined
  readonly appIdVariable: string
  readonly privateKeySecret: string
  readonly tab?: number | undefined
  readonly url?: string | undefined
  readonly nextStep?: string | undefined
  readonly plan: BotSetupPlan
  readonly actions: readonly string[]
}

export interface RepoMetadata {
  readonly id: number
  readonly full_name: string
  readonly owner: {
    readonly login: string
    readonly type: string
    readonly id?: number | undefined
  }
}

export interface BotSetupDeps {
  readonly runCommand?: (
    bin: string,
    args: readonly string[],
    options?: { input?: Buffer | string | undefined },
  ) => string
  readonly fetchApi?: (
    url: string,
    init: RequestInit,
  ) => Promise<{
    ok: boolean
    status: number
    json: () => Promise<unknown>
  }>
  readonly sleep?: (ms: number) => Promise<void>
  readonly nowSec?: () => number
  readonly exists?: (filePath: string) => boolean
  readonly readFile?: (filePath: string) => Buffer
  readonly listDir?: (dirPath: string) => string[]
  readonly realpath?: (dirPath: string) => string
  readonly isRegularFile?: (filePath: string) => boolean
  readonly chmod?: (filePath: string, mode: number) => void
  readonly removeFile?: (filePath: string) => void
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly homeDir?: string | undefined
}

export interface BotRoleCliDefaults {
  readonly defaultRepo: string
  readonly defaultPrefix: string
  readonly defaultOrganization: boolean
  readonly groupName: string
}

export interface ParsedBotCliArgs {
  readonly options: BotSetupOptions
  readonly json: boolean
}

const REPO_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9_.-]+$/i
const PREFIX_RE = /^[A-Z][A-Z0-9_]*$/
const APP_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i
const AUTH_URL_RE =
  /^https:\/\/github\.com\/(?:login|sessions|sudo|settings\/sudo|two-factor)(?:[/?#]|$)/i

export function parseRepoSlug(repo: string): {
  owner: string
  repoName: string
} {
  if (!REPO_RE.test(repo)) {
    throw new Error(`Invalid repository slug "${repo}". Expected OWNER/REPO.`)
  }
  const [owner, repoName] = repo.split('/')
  return { owner: owner!, repoName: repoName! }
}

export function parseEnvPrefix(prefix: string): string {
  if (!PREFIX_RE.test(prefix)) {
    throw new Error(
      `Invalid env prefix "${prefix}". Expected uppercase identifier like PULK or AIAH.`,
    )
  }
  return prefix
}

export function defaultAppSlug(owner: string, role: BotRole): string {
  return `${owner.toLowerCase()}-${BOT_ROLE_SPECS[role].slugSuffix}`
}

export function defaultAppName(owner: string, role: BotRole): string {
  return defaultAppSlug(owner, role)
}

export function slugifyAppName(appName: string): string {
  return appName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

export function buildAppSettingsBaseUrl(
  owner: string,
  organization: boolean,
): string {
  return organization
    ? `https://github.com/organizations/${owner}/settings/apps`
    : 'https://github.com/settings/apps'
}

export function buildAppRegistrationUrl(params: {
  owner: string
  repo: string
  role: BotRole
  organization: boolean
  appName?: string | undefined
}): string {
  const appName = params.appName ?? defaultAppName(params.owner, params.role)
  if (!appName.trim() || appName.length > 34) {
    throw new Error(
      `GitHub App name "${appName}" must be 1–34 characters long.`,
    )
  }
  const base = buildAppSettingsBaseUrl(params.owner, params.organization)
  const url = new URL(`${base}/new`)
  url.search = new URLSearchParams({
    name: appName,
    url: `https://github.com/${params.repo}`,
    public: 'false',
    webhook_active: 'false',
    ...BOT_ROLE_SPECS[params.role].queryPermissions,
  }).toString()
  return url.href
}

export function isGitHubAuthPromptUrl(url: string): boolean {
  return AUTH_URL_RE.test(url)
}

export function resolveBrowseBin(
  explicitBin?: string,
  exists: (filePath: string) => boolean = existsSync,
  homeDir = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (explicitBin) {
    return explicitBin
  }
  const envBin = env.OPENCODE_BROWSE_BIN?.trim()
  if (envBin) {
    return envBin
  }
  const localBin = path.join(homeDir, '.local', 'bin', 'browse')
  if (exists(localBin)) {
    return localBin
  }
  return 'browse'
}

export function verifyRegistrationFormData(
  entries: ReadonlyArray<readonly [string, string]>,
  expected: {
    appName: string
    repo: string
    role: BotRole
  },
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  const values = new Map<string, string>()
  const perms = new Map<string, string>()
  for (const [key, val] of entries) {
    values.set(key, val)
    const permMatch = /^integration\[default_permissions\]\[([^\]]+)\]$/.exec(
      key,
    )
    if (permMatch && val && val !== 'none') {
      perms.set(permMatch[1]!, val)
    }
  }
  if (values.get('integration[name]') !== expected.appName) {
    errors.push(
      `Expected integration[name]="${expected.appName}", got ${JSON.stringify(values.get('integration[name]'))}.`,
    )
  }
  const expectedUrl = `https://github.com/${expected.repo}`
  if (values.get('integration[url]') !== expectedUrl) {
    errors.push(
      `Expected integration[url]="${expectedUrl}", got ${JSON.stringify(values.get('integration[url]'))}.`,
    )
  }
  if (values.get('integration[hook_attributes][active]') !== '0') {
    errors.push('Expected webhooks to be disabled (active="0").')
  }
  if (values.get('integration[visibility]') !== 'private_visibility') {
    errors.push(
      `Expected private visibility ("private_visibility"), got ${JSON.stringify(values.get('integration[visibility]'))}.`,
    )
  }
  const spec = BOT_ROLE_SPECS[expected.role]
  const expectedPerms = perms.has('metadata')
    ? spec.installationPermissions
    : spec.queryPermissions
  const expectedKeys = Object.keys(expectedPerms).toSorted()
  const actualKeys = [...perms.keys()].toSorted()
  if (
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some(
      (key, idx) =>
        key !== actualKeys[idx] || perms.get(key) !== expectedPerms[key],
    )
  ) {
    errors.push(
      `Permission mismatch: expected ${JSON.stringify(expectedPerms)}, got ${JSON.stringify(Object.fromEntries(perms))}.`,
    )
  }
  return { ok: errors.length === 0, errors }
}

export function verifyInstallationFormData(
  entries: ReadonlyArray<readonly [string, string]>,
  expectedRepoId: number | string,
): { ok: boolean; errors: string[] } {
  const errors: string[] = []
  const ids = entries
    .filter(([key]) => /repository_ids/.test(key))
    .map(([, val]) => String(val))
  const hasSelected = entries.some(([, val]) => val === 'selected')
  if (!hasSelected) {
    errors.push('Expected "Only select repositories" (selected) mode.')
  }
  if (ids.length !== 1 || ids[0] !== String(expectedRepoId)) {
    errors.push(
      `Expected exactly repository ID ${expectedRepoId}, got ${JSON.stringify(ids)}.`,
    )
  }
  return { ok: errors.length === 0, errors }
}

export function verifyMintedInstallationPermissions(
  actual: Readonly<Record<string, string>>,
  role: BotRole,
): { ok: boolean; errors: string[] } {
  const expected = BOT_ROLE_SPECS[role].installationPermissions
  const expectedKeys = Object.keys(expected).toSorted()
  const actualKeys = Object.keys(actual).toSorted()
  const mismatch =
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some(
      (key, idx) => key !== actualKeys[idx] || actual[key] !== expected[key],
    )
  return mismatch
    ? {
        ok: false,
        errors: [
          `Minted token permissions ${JSON.stringify(actual)} do not match expected ${role}-bot permissions ${JSON.stringify(expected)}.`,
        ],
      }
    : { ok: true, errors: [] }
}

export function buildBotSetupPlan(options: BotSetupOptions): BotSetupPlan {
  const { owner, repoName } = parseRepoSlug(options.repo)
  const prefix = parseEnvPrefix(options.prefix)
  const organization = options.organization ?? true
  const spec = BOT_ROLE_SPECS[options.role]
  const appName = options.appName ?? defaultAppName(owner, options.role)
  const appSlug = options.appSlug ?? slugifyAppName(appName)
  if (!APP_SLUG_RE.test(appSlug)) {
    throw new Error(`Invalid GitHub App slug "${appSlug}".`)
  }
  const settingsBaseUrl = buildAppSettingsBaseUrl(owner, organization)
  const registrationUrl = buildAppRegistrationUrl({
    owner,
    repo: options.repo,
    role: options.role,
    organization,
    appName,
  })
  const appSettingsUrl = `${settingsBaseUrl}/${appSlug}`
  const keyPairsUrl = `${appSettingsUrl}/key_pairs`
  const installationsUrl = `${appSettingsUrl}/installations`
  const envBase = `${prefix}_${options.role.toUpperCase()}_BOT`
  const appIdVariable = `${envBase}_APP_ID`
  const privateKeySecret = `${envBase}_PRIVATE_KEY`
  const steps = [
    `Register private GitHub App "${appName}" (${spec.description}) via OpenCode browse at ${registrationUrl}`,
    `Verify FormData permissions (${JSON.stringify(spec.installationPermissions)}), private visibility, and disabled webhooks before clicking "Create GitHub App"`,
    `Record numeric App ID from ${appSettingsUrl}`,
    `Install "${appSlug}" on Only select repositories: ${options.repo} at ${installationsUrl}`,
    `Generate private key PEM under ${keyPairsUrl} (or use supplied --pem) and verify JWT + installation scope`,
    `Set repository secret ${privateKeySecret} and repository variable ${appIdVariable} on ${options.repo} via gh CLI and delete temporary PEM`,
  ]
  return {
    role: options.role,
    repo: options.repo,
    owner,
    repoName,
    organization,
    prefix,
    appName,
    appSlug,
    appIdVariable,
    privateKeySecret,
    settingsBaseUrl,
    registrationUrl,
    appSettingsUrl,
    keyPairsUrl,
    installationsUrl,
    queryPermissions: spec.queryPermissions,
    installationPermissions: spec.installationPermissions,
    zeroWritePermissions: spec.zeroWritePermissions,
    steps,
  }
}

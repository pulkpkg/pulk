/**
 * @file Shared browser-automation and GitHub environment provisioning helpers
 *   for Azure Artifact Signing and Apple Developer ID repository onboarding.
 *   Supports both OpenCode Browse (paired Chrome) and `agent-browser`.
 */

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import {
  browseHandoffContinued,
  openBrowseTask,
} from '../browser/browse/task.mts'
import type { BrowseTask } from '../browser/browse/task.mts'

export type BrowserDriverMode = 'browse' | 'agent-browser'

export interface SigningBrowserOptions {
  readonly driver: BrowserDriverMode
  readonly allowedOrigins: readonly string[]
  readonly group: string
  readonly targetUrl: string
  readonly session?: string | undefined
  readonly timeoutMs?: number | undefined
}

export interface SigningBrowserSession {
  readonly driver: BrowserDriverMode
  navigate(url: string): Promise<void>
  evaluate<T = unknown>(expression: string): Promise<T>
  click(selector: string): Promise<void>
  fill(selector: string, value: string): Promise<void>
  handoff(reason: string): Promise<boolean>
  close(): Promise<void>
}

export type ExecCommand = (
  cmd: string,
  args: readonly string[],
  opts?: { input?: string; encoding?: 'utf8' },
) => string

export function defaultExec(
  cmd: string,
  args: readonly string[],
  opts: { input?: string; encoding?: 'utf8' } = {},
): string {
  return execFileSync(cmd, [...args], {
    input: opts.input,
    encoding: 'utf8',
    stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
}

export function defaultReadTextFile(filePath: string): string {
  return readFileSync(filePath, 'utf8')
}

export function writeProtectedJsonFile(
  filePath: string,
  payload: Readonly<Record<string, string>>,
  cwd = process.cwd(),
): string {
  const resolved = path.resolve(filePath)
  const repoRoot = path.resolve(cwd)
  if (
    existsSync(path.join(repoRoot, '.git')) &&
    (resolved === repoRoot || resolved.startsWith(`${repoRoot}${path.sep}`))
  ) {
    throw new Error(
      `Refusing to write signing secret bundle inside repository tree: ${resolved}`,
    )
  }
  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 })
  writeFileSync(resolved, `${JSON.stringify(payload, null, 2)}\n`, {
    mode: 0o600,
  })
  chmodSync(resolved, 0o600)
  return resolved
}

export type GitHubSecretScope = 'env' | 'repo' | 'org'
export type GitHubOrgSecretVisibility = 'all' | 'private' | 'selected'

export interface ParsedGitHubScopeFlags {
  readonly scope: GitHubSecretScope
  readonly repoSlug: string
  readonly environment: string
  readonly org?: string | undefined
  readonly visibility: GitHubOrgSecretVisibility
  readonly selectedRepos: readonly string[]
}

function readCliFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  return idx >= 0 ? args[idx + 1] : undefined
}

function assertOrgSlug(org: string | undefined): string {
  const trimmed = org?.trim() ?? ''
  if (!/^[A-Za-z0-9._-]+$/u.test(trimmed)) {
    throw new TypeError(`Invalid GitHub organization: "${org ?? ''}".`)
  }
  return trimmed
}

function assertRepoSlug(repoSlug: string | undefined): string {
  const trimmed = repoSlug?.trim() ?? ''
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(trimmed)) {
    throw new TypeError(`Invalid GitHub repository slug: "${repoSlug ?? ''}".`)
  }
  return trimmed
}

export function parseGitHubScopeFlags(
  args: readonly string[],
  defaultEnvironment: string,
): ParsedGitHubScopeFlags {
  const org = readCliFlag(args, '--org')?.trim()
  const rawScope = readCliFlag(args, '--scope')?.trim()
  const scope = (rawScope || (org ? 'org' : 'env')) as GitHubSecretScope
  if (scope !== 'env' && scope !== 'repo' && scope !== 'org') {
    throw new TypeError(
      `Invalid --scope "${rawScope}". Expected env, repo, or org.`,
    )
  }

  const repoSlug = readCliFlag(args, '--repo')?.trim() || 'owner/repo'
  const environment =
    readCliFlag(args, '--environment')?.trim() || defaultEnvironment
  const rawRepos = readCliFlag(args, '--repos') ?? ''
  const selectedRepos = rawRepos
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)

  const rawVis = readCliFlag(args, '--visibility')?.trim()
  const visibility = (rawVis ||
    (selectedRepos.length > 0 ? 'selected' : 'private')) as GitHubOrgSecretVisibility
  if (
    visibility !== 'all' &&
    visibility !== 'private' &&
    visibility !== 'selected'
  ) {
    throw new TypeError(
      `Invalid --visibility "${rawVis}". Expected all, private, or selected.`,
    )
  }

  if (scope === 'org') {
    assertOrgSlug(org)
    if (visibility === 'selected' && selectedRepos.length === 0) {
      throw new TypeError(
        'Organization secrets with --visibility selected require --repos <repo1,repo2>.',
      )
    }
  }

  return {
    scope,
    repoSlug,
    environment,
    org,
    visibility,
    selectedRepos,
  }
}

export async function openSigningBrowserSession(
  options: SigningBrowserOptions,
  deps: {
    openBrowse?: typeof openBrowseTask | undefined
    exec?: ExecCommand | undefined
  } = {},
): Promise<SigningBrowserSession> {
  if (options.driver === 'agent-browser') {
    const exec = deps.exec ?? defaultExec
    const session = options.session?.trim() || `pulk-${options.group}`
    const runAb = (...args: string[]) =>
      exec('agent-browser', ['--session', session, ...args]).trim()
    runAb('open', options.targetUrl)
    return {
      driver: 'agent-browser',
      navigate: async url => {
        runAb('open', url)
      },
      evaluate: async <T = unknown,>(expression: string) => {
        const raw = runAb('eval', `(${expression})()`)
        return (raw ? JSON.parse(raw) : undefined) as T
      },
      click: async selector => {
        runAb('click', selector)
      },
      fill: async (selector, value) => {
        runAb('fill', selector, value)
      },
      handoff: async reason => {
        throw new Error(
          `Interactive sign-in required in agent-browser session "${session}": ${reason}`,
        )
      },
      close: async () => {
        runAb('close')
      },
    }
  }

  const openBrowse = deps.openBrowse ?? openBrowseTask
  const task: BrowseTask = await openBrowse({
    allowedOrigins: options.allowedOrigins,
    group: options.group,
    targetUrl: options.targetUrl,
    timeoutMs: options.timeoutMs,
  })
  return {
    driver: 'browse',
    navigate: async url => {
      await task.navigate(url)
    },
    evaluate: async <T = unknown,>(expression: string) => {
      return await task.call<T>('eval', { expression })
    },
    click: async selector => {
      await task.call('click', { selector })
    },
    fill: async (selector, value) => {
      await task.call('fill', { selector, value })
    },
    handoff: async reason => {
      const res = await task.handoff(reason)
      return browseHandoffContinued(res)
    },
    close: async () => {
      await task.close()
    },
  }
}

export interface GitHubRepoMetadata {
  readonly owner: string
  readonly ownerId: number
  readonly repo: string
  readonly repoId: number
  readonly isPrivate: boolean
}

export function resolveGitHubRepoMetadata(
  repoSlug: string,
  exec: ExecCommand = defaultExec,
): GitHubRepoMetadata {
  const trimmed = assertRepoSlug(repoSlug)
  const raw = exec('gh', [
    'api',
    `repos/${trimmed}`,
    '--jq',
    '{owner:.owner.login,ownerId:.owner.id,repo:.name,repoId:.id,isPrivate:.private}',
  ])
  const parsed = JSON.parse(raw) as GitHubRepoMetadata
  if (!parsed.ownerId || !parsed.repoId) {
    throw new Error(`Could not resolve GitHub metadata for ${trimmed}.`)
  }
  return parsed
}

export interface GitHubSecretsTarget {
  readonly scope: GitHubSecretScope
  readonly repoSlug?: string | undefined
  readonly environment?: string | undefined
  readonly org?: string | undefined
}

export function buildGitHubSecretsSettingsUrl(
  target: GitHubSecretsTarget,
): string {
  if (target.scope === 'org') {
    const org = assertOrgSlug(target.org)
    return `https://github.com/organizations/${org}/settings/secrets/actions`
  }
  const repoSlug = assertRepoSlug(target.repoSlug)
  if (target.scope === 'repo') {
    return `https://github.com/${repoSlug}/settings/secrets/actions`
  }
  return `https://github.com/${repoSlug}/settings/environments`
}

export function renderGitHubSecretCommands(
  target: GitHubSecretsTarget & {
    readonly visibility?: GitHubOrgSecretVisibility | undefined
    readonly selectedRepos?: readonly string[] | undefined
  },
  secretNames: readonly string[],
): string[] {
  if (target.scope === 'org') {
    const org = assertOrgSlug(target.org)
    const visibility = target.visibility ?? 'private'
    const selectedRepos = target.selectedRepos ?? []
    if (visibility === 'selected' && selectedRepos.length === 0) {
      throw new TypeError(
        'Organization secrets with --visibility selected require --repos <repo1,repo2>.',
      )
    }
    const reposFlag =
      visibility === 'selected' ? ` --repos ${selectedRepos.join(',')}` : ''
    return secretNames.map(
      name =>
        `gh secret set ${name} --org ${org} --visibility ${visibility}${reposFlag}`,
    )
  }
  const repoSlug = assertRepoSlug(target.repoSlug)
  if (target.scope === 'repo') {
    return secretNames.map(name => `gh secret set ${name} -R ${repoSlug}`)
  }
  const envName = target.environment?.trim() || 'default'
  return secretNames.map(
    name => `gh secret set ${name} -R ${repoSlug} --env ${envName}`,
  )
}

export function listGitHubSecretNames(
  target: GitHubSecretsTarget,
  exec: ExecCommand = defaultExec,
): string[] {
  const args =
    target.scope === 'org'
      ? ['secret', 'list', '--org', assertOrgSlug(target.org)]
      : target.scope === 'repo'
        ? ['secret', 'list', '-R', assertRepoSlug(target.repoSlug)]
        : [
            'secret',
            'list',
            '-R',
            assertRepoSlug(target.repoSlug),
            '--env',
            target.environment?.trim() || 'default',
          ]
  const raw = exec('gh', args)
  return raw
    .split(/\r?\n/u)
    .map(line => line.trim().split(/\s+/u)[0] ?? '')
    .filter(name => Boolean(name) && name !== 'NAME')
}

export type GitHubSecretsProvisionConfig =
  | {
      readonly scope: 'env'
      readonly repoSlug: string
      readonly isPrivate: boolean
      readonly environment: string
      readonly secrets: Readonly<Record<string, string>>
    }
  | {
      readonly scope: 'repo'
      readonly repoSlug: string
      readonly secrets: Readonly<Record<string, string>>
    }
  | {
      readonly scope: 'org'
      readonly org: string
      readonly visibility: GitHubOrgSecretVisibility
      readonly selectedRepos?: readonly string[] | undefined
      readonly secrets: Readonly<Record<string, string>>
    }

export function provisionGitHubSecrets(
  config: GitHubSecretsProvisionConfig,
  exec: ExecCommand = defaultExec,
): string[] {
  const names = Object.keys(config.secrets)

  if (config.scope === 'env') {
    const repoSlug = assertRepoSlug(config.repoSlug)
    const envUrl = `repos/${repoSlug}/environments/${config.environment}`
    if (!config.isPrivate) {
      exec('gh', ['api', '-X', 'PUT', envUrl, '--input', '-'], {
        input: JSON.stringify({
          deployment_branch_policy: {
            protected_branches: false,
            custom_branch_policies: true,
          },
        }),
      })
      try {
        exec('gh', [
          'api',
          '-X',
          'POST',
          `${envUrl}/deployment-branch-policies`,
          '-f',
          'name=main',
          '-f',
          'type=branch',
        ])
      } catch {
        // Policy may already exist on re-runs.
      }
    } else {
      exec('gh', ['api', '-X', 'PUT', envUrl, '--input', '-'], {
        input: '{}',
      })
    }
    for (const name of names) {
      exec('gh', [
        'secret',
        'set',
        name,
        '-R',
        repoSlug,
        '--env',
        config.environment,
        '--body',
        config.secrets[name]!,
      ])
    }
  } else if (config.scope === 'repo') {
    const repoSlug = assertRepoSlug(config.repoSlug)
    for (const name of names) {
      exec('gh', [
        'secret',
        'set',
        name,
        '-R',
        repoSlug,
        '--body',
        config.secrets[name]!,
      ])
    }
  } else {
    const org = assertOrgSlug(config.org)
    const selectedRepos = config.selectedRepos ?? []
    if (config.visibility === 'selected' && selectedRepos.length === 0) {
      throw new TypeError(
        'Organization secrets with --visibility selected require --repos <repo1,repo2>.',
      )
    }
    for (const name of names) {
      const args = [
        'secret',
        'set',
        name,
        '--org',
        org,
        '--visibility',
        config.visibility,
        ...(config.visibility === 'selected'
          ? ['--repos', selectedRepos.join(',')]
          : []),
        '--body',
        config.secrets[name]!,
      ]
      exec('gh', args)
    }
  }

  const configured = listGitHubSecretNames(config, exec)
  const targetLabel =
    config.scope === 'org'
      ? `org ${config.org}`
      : config.scope === 'repo'
        ? config.repoSlug
        : `${config.repoSlug} (${config.environment})`
  for (const name of names) {
    if (!configured.includes(name)) {
      throw new Error(`Secret ${name} was not found in ${targetLabel}.`)
    }
  }
  return names
}

export function provisionGitHubEnvironmentSecrets(
  config: {
    readonly repoSlug: string
    readonly isPrivate: boolean
    readonly environment: string
    readonly secrets: Readonly<Record<string, string>>
  },
  exec: ExecCommand = defaultExec,
): string[] {
  return provisionGitHubSecrets({ scope: 'env', ...config }, exec)
}

export interface GitHubSecretsPageStatus {
  readonly scope: GitHubSecretScope
  readonly settingsUrl: string
  readonly signedIn: boolean
  readonly configuredSecrets: readonly string[]
  readonly missingSecrets: readonly string[]
  readonly visibleOnPage: readonly string[]
  readonly driver: BrowserDriverMode
}

export async function inspectGitHubSecretsStatus(
  options: GitHubSecretsTarget & {
    readonly expectedSecrets: readonly string[]
    readonly driver: BrowserDriverMode
    readonly session?: string | undefined
  },
  deps: {
    readonly openSession?: typeof openSigningBrowserSession | undefined
    readonly exec?: ExecCommand | undefined
  } = {},
): Promise<GitHubSecretsPageStatus> {
  const settingsUrl = buildGitHubSecretsSettingsUrl(options)
  const configuredSecrets = listGitHubSecretNames(options, deps.exec)
  const missingSecrets = options.expectedSecrets.filter(
    name => !configuredSecrets.includes(name),
  )

  const openSession = deps.openSession ?? openSigningBrowserSession
  const browser = await openSession({
    driver: options.driver,
    allowedOrigins: ['https://github.com'],
    group: 'github-actions-secrets',
    targetUrl: settingsUrl,
    session: options.session,
  })
  try {
    const readSecretsPage = async () =>
      await browser.evaluate<{ signedIn: boolean; bodyText: string }>(
        `() => ({
          signedIn: !/^\\/(login|sessions)/.test(location.pathname),
          bodyText: document.body?.innerText || '',
        })`,
      )
    let page = await readSecretsPage()
    if (!page.signedIn) {
      const continued = await browser.handoff(
        'Sign in or confirm GitHub sudo access in Chrome so Pulk can inspect Actions secrets.',
      )
      if (continued) {
        await browser.navigate(settingsUrl)
        page = await readSecretsPage()
      }
    }
    const visibleOnPage = options.expectedSecrets.filter(name =>
      page.bodyText.includes(name),
    )
    return {
      scope: options.scope,
      settingsUrl,
      signedIn: page.signedIn,
      configuredSecrets,
      missingSecrets,
      visibleOnPage,
      driver: browser.driver,
    }
  } finally {
    await browser.close()
  }
}

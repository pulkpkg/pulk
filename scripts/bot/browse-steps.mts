/**
 * @file OpenCode `browse` CLI steps for registering, installing, key-generating,
 *   and wiring GitHub App bot credentials.
 */

import { execFileSync } from 'node:child_process'
import path from 'node:path'

import {
  isGitHubAuthPromptUrl,
  verifyInstallationFormData,
  verifyRegistrationFormData,
} from './plan.mts'
import type { BotSetupDeps, BotSetupPlan, RepoMetadata } from './plan.mts'

export interface BrowseClient {
  call(tool: string, args: Record<string, unknown>): unknown
  openTab(url: string, group: string): number
  currentUrl(tab: number): string
  closeTabs(tabs: readonly number[]): void
}

export function defaultRunCommand(
  bin: string,
  args: readonly string[],
  options?: { input?: Buffer | string | undefined },
): string {
  return execFileSync(bin, [...args], {
    encoding: 'utf8',
    input: options?.input,
    stdio: [options?.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  }).trim()
}

export function createBrowseClient(
  browseBin: string,
  runCommand: NonNullable<BotSetupDeps['runCommand']>,
): BrowseClient {
  const call = (tool: string, args: Record<string, unknown>): unknown => {
    const raw = runCommand(browseBin, [tool, '--json', JSON.stringify(args)])
    return raw ? JSON.parse(raw) : undefined
  }
  return {
    call,
    openTab(url: string, group: string): number {
      const result = call('navigate', {
        url,
        group,
        keepOpen: true,
      }) as { tab?: unknown }
      if (
        typeof result?.tab !== 'number' ||
        !Number.isSafeInteger(result.tab)
      ) {
        throw new Error('OpenCode browse did not return a valid tab ID.')
      }
      return result.tab
    },
    currentUrl(tab: number): string {
      const result = call('eval', { tab, expression: 'location.href' })
      return typeof result === 'string' ? result : ''
    },
    closeTabs(tabs: readonly number[]): void {
      if (tabs.length === 0) {
        return
      }
      call('tabs', { action: 'close', tabs: [...tabs] })
    },
  }
}

export function assertBrowseConnected(
  browseBin: string,
  runCommand: NonNullable<BotSetupDeps['runCommand']>,
): void {
  const status = JSON.parse(runCommand(browseBin, ['status', '--json'])) as {
    connected?: boolean
  }
  if (!status.connected) {
    throw new Error(
      'OpenCode browse extension is not connected to Chrome. Run `browse status` and connect the extension first.',
    )
  }
}

function readRegistrationFormEntries(
  client: BrowseClient,
  tab: number,
): Array<[string, string]> {
  const expression = `(() => {
    const form = document.querySelector('form[action*="/settings/apps"]') || document.querySelector('main form')
    if (!form) return null
    const entries = []
    for (const [k, v] of new FormData(form).entries()) {
      if (k !== 'authenticity_token' && typeof v === 'string' && v !== '' && v !== 'none') {
        entries.push([k, v])
      }
    }
    return entries
  })()`
  const raw = client.call('eval', { tab, expression })
  if (!Array.isArray(raw)) {
    throw new Error('Could not locate GitHub App registration form on page.')
  }
  return raw as Array<[string, string]>
}

export function ensureAppRegistered(
  client: BrowseClient,
  tab: number,
  plan: BotSetupPlan,
  actions: string[],
): { authUrl?: string } {
  const initial = client.currentUrl(tab)
  if (isGitHubAuthPromptUrl(initial)) {
    return { authUrl: initial }
  }
  if (initial !== plan.appSettingsUrl) {
    client.call('navigate', { tab, url: plan.appSettingsUrl })
    const landed = client.currentUrl(tab)
    if (isGitHubAuthPromptUrl(landed)) {
      return { authUrl: landed }
    }
  }
  const existingAppId = client.call('eval', {
    tab,
    expression:
      'document.body.innerText.match(/App ID:\\s*(\\d+)/)?.[1] ?? null',
  })
  if (typeof existingAppId === 'string' && /^\d+$/.test(existingAppId)) {
    actions.push(`App ${plan.appSlug} already exists (App ID ${existingAppId})`)
    return {}
  }
  client.call('navigate', { tab, url: plan.registrationUrl })
  const regUrl = client.currentUrl(tab)
  if (isGitHubAuthPromptUrl(regUrl)) {
    return { authUrl: regUrl }
  }
  const entries = readRegistrationFormEntries(client, tab)
  const check = verifyRegistrationFormData(entries, {
    appName: plan.appName,
    repo: plan.repo,
    role: plan.role,
  })
  if (!check.ok) {
    throw new Error(
      `Refusing to submit Create GitHub App form: ${check.errors.join(' ')}`,
    )
  }
  client.call('click', {
    tab,
    selector: 'role=button[name="Create GitHub App"]',
  })
  client.call('wait_for', { tab, text: 'App ID:' })
  actions.push(`Registered private GitHub App ${plan.appSlug}`)
  return {}
}

export function extractAppId(
  client: BrowseClient,
  tab: number,
  plan: BotSetupPlan,
): string {
  const id = client.call('eval', {
    tab,
    expression:
      'document.body.innerText.match(/App ID:\\s*(\\d+)/)?.[1] ?? null',
  })
  if (typeof id !== 'string' || !/^\d+$/.test(id)) {
    throw new Error(`Could not read numeric App ID for ${plan.appSlug}.`)
  }
  return id
}

export function ensureAppInstalled(
  client: BrowseClient,
  tab: number,
  plan: BotSetupPlan,
  metadata: RepoMetadata,
  runCommand: NonNullable<BotSetupDeps['runCommand']>,
  actions: string[],
): { authUrl?: string } {
  client.call('navigate', { tab, url: plan.installationsUrl })
  const landed = client.currentUrl(tab)
  if (isGitHubAuthPromptUrl(landed)) {
    return { authUrl: landed }
  }
  const existing = client.call('eval', {
    tab,
    expression: `Array.from(document.links).find(a => /^\\d+$/.test(a.pathname.split('/').pop() ?? '') && a.pathname.startsWith(${JSON.stringify(`/apps/${plan.appSlug}/installations/`)}))?.href ?? null`,
  })
  if (typeof existing === 'string') {
    actions.push(`App ${plan.appSlug} already installed (${existing})`)
    return {}
  }
  const ownerId =
    metadata.owner.id !== undefined
      ? String(metadata.owner.id)
      : runCommand('gh', ['api', `users/${plan.owner}`, '--jq', '.id'])
  const formPath = `/apps/${plan.appSlug}/installations/new/permissions`
  const installHref = client.call('eval', {
    tab,
    expression: `Array.from(document.links).find(a => a.pathname === ${JSON.stringify(formPath)} && new URL(a.href).searchParams.get('target_id') === ${JSON.stringify(ownerId)})?.href ?? null`,
  })
  if (typeof installHref !== 'string') {
    throw new Error(`No installation link found for ${plan.appSlug}.`)
  }
  const parsedInstall = new URL(installHref)
  if (
    parsedInstall.origin !== 'https://github.com' ||
    parsedInstall.pathname !== formPath
  ) {
    throw new Error(`Unexpected installation link for ${plan.appSlug}.`)
  }
  client.call('navigate', { tab, url: installHref })
  const formUrl = client.currentUrl(tab)
  if (isGitHubAuthPromptUrl(formUrl)) {
    return { authUrl: formUrl }
  }
  client.call('click', {
    tab,
    selector: 'role=radio[name="Only select repositories"]',
  })
  client.call('click', {
    tab,
    selector: 'role=button[name="Select repositories"]',
  })
  client.call('fill', {
    tab,
    selector: 'role=textbox[name="Search for a repository"]',
    value: plan.repoName,
  })
  const escaped = plan.repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const optionSelector = `role=menuitem[name=/^${escaped.replaceAll('/', '\\/')}(?:\\s|$)/i]`
  client.call('wait_for', {
    tab,
    selector: optionSelector,
    state: 'visible',
  })
  client.call('click', {
    tab,
    selector: optionSelector,
  })
  const entries = client.call('eval', {
    tab,
    expression: `(() => {
      const btn = [...document.querySelectorAll('button,input[type=submit]')].find(b => (b.textContent || b.value || '').trim() === 'Install')
      if (!btn?.form) return null
      return [...new FormData(btn.form)].map(([k, v]) => [k, String(v)])
    })()`,
  })
  if (!Array.isArray(entries)) {
    throw new Error('Could not read GitHub App installation form.')
  }
  const verified = verifyInstallationFormData(
    entries as Array<[string, string]>,
    metadata.id,
  )
  if (!verified.ok) {
    throw new Error(
      `Refusing to click Install for ${plan.appSlug}: ${verified.errors.join(' ')}`,
    )
  }
  client.call('click', { tab, selector: 'role=button[name="Install"]' })
  client.call('wait_for', {
    tab,
    urlRegex:
      '^https://github\\.com/(organizations/[^/]+/)?settings/installations/[0-9]+',
  })
  actions.push(`Installed ${plan.appSlug} exclusively on ${plan.repo}`)
  return {}
}

export async function generatePrivateKeyViaBrowse(
  client: BrowseClient,
  tab: number,
  plan: BotSetupPlan,
  downloadsDir: string,
  deps: {
    sleep: (ms: number) => Promise<void>
    listDir: (dirPath: string) => string[]
    realpath: (dirPath: string) => string
    isRegularFile: (filePath: string) => boolean
    chmod: (filePath: string, mode: number) => void
    readFile: (filePath: string) => Buffer
  },
): Promise<{ authUrl?: string; pemPath?: string }> {
  const dir = deps.realpath(downloadsDir)
  const before = new Set(deps.listDir(dir))
  client.call('navigate', { tab, url: plan.keyPairsUrl })
  const landed = client.currentUrl(tab)
  if (isGitHubAuthPromptUrl(landed)) {
    return { authUrl: landed }
  }
  client.call('click', { tab, selector: 'role=button[name="New key"]' })
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const current = client.currentUrl(tab)
    if (isGitHubAuthPromptUrl(current)) {
      return { authUrl: current }
    }
    const matches = deps
      .listDir(dir)
      .filter(
        name =>
          !before.has(name) &&
          name.startsWith(`${plan.appSlug}.`) &&
          name.endsWith('.pem'),
      )
    if (matches.length > 1) {
      throw new Error(
        'Multiple PEM downloads detected. Rerun with --pem pointing to the intended file.',
      )
    }
    if (matches.length === 1) {
      const candidate = path.join(dir, matches[0]!)
      if (!deps.isRegularFile(candidate)) {
        throw new Error('Expected downloaded PEM to be a regular file.')
      }
      deps.chmod(candidate, 0o600)
      if (
        deps.readFile(candidate).toString('utf8').includes('PRIVATE KEY-----')
      ) {
        return { pemPath: candidate }
      }
    }
    await deps.sleep(1000)
  }
  throw new Error(
    `Timed out waiting for downloaded PEM in ${dir}. Resume with --pem <file>.`,
  )
}

export function wireRepositoryCredentials(
  plan: BotSetupPlan,
  appId: string,
  pem: Buffer,
  runCommand: NonNullable<BotSetupDeps['runCommand']>,
): void {
  runCommand(
    'gh',
    ['secret', 'set', plan.privateKeySecret, '--repo', plan.repo],
    { input: pem },
  )
  runCommand('gh', [
    'variable',
    'set',
    plan.appIdVariable,
    '--repo',
    plan.repo,
    '--body',
    appId,
  ])
}

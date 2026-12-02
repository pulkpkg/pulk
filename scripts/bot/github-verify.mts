/**
 * @file RS256 GitHub App JWT signing and installation permission/scope
 *   verification against the GitHub REST API.
 */

import { sign } from 'node:crypto'

import { parseRepoSlug, verifyMintedInstallationPermissions } from './plan.mts'
import type { BotRole, BotSetupDeps } from './plan.mts'

export function signAppJwt(
  appId: string,
  pem: Buffer | string,
  nowSec = Math.floor(Date.now() / 1000),
): string {
  if (!/^\d+$/.test(appId)) {
    throw new Error(`Expected numeric GitHub App ID, got "${appId}".`)
  }
  const encode = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString('base64url')
  const payload = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
    iat: nowSec - 60,
    exp: nowSec + 300,
    iss: appId,
  })}`
  const signature = sign('RSA-SHA256', Buffer.from(payload), pem).toString(
    'base64url',
  )
  return `${payload}.${signature}`
}

async function githubApi(
  apiPath: string,
  token: string,
  method: 'GET' | 'POST' | 'DELETE',
  fetchApi: NonNullable<BotSetupDeps['fetchApi']>,
): Promise<unknown> {
  const response = await fetchApi(`https://api.github.com${apiPath}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'User-Agent': 'pulk-bot-app-setup',
    },
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    throw new Error(`${method} ${apiPath} returned HTTP ${response.status}`)
  }
  return response.status === 204 ? undefined : response.json()
}

export async function verifyAppInstallationAndPermissions(
  params: {
    repo: string
    role: BotRole
    appSlug: string
    appId: string
    pem: Buffer | string
  },
  deps: Pick<BotSetupDeps, 'fetchApi' | 'nowSec'> = {},
): Promise<{
  installationId: number
  permissions: Record<string, string>
}> {
  const fetchApi = deps.fetchApi ?? ((url, init) => fetch(url, init))
  const jwt = signAppJwt(params.appId, params.pem, deps.nowSec?.())
  const app = (await githubApi('/app', jwt, 'GET', fetchApi)) as {
    slug: string
    id: number
    owner: { login: string }
  }
  const { owner } = parseRepoSlug(params.repo)
  if (
    app.slug !== params.appSlug ||
    String(app.id) !== params.appId ||
    app.owner.login.toLowerCase() !== owner.toLowerCase()
  ) {
    throw new Error(
      `Key, App, or owner mismatch: expected ${params.appSlug}#${params.appId} under ${owner}.`,
    )
  }
  const installation = (await githubApi(
    `/repos/${params.repo}/installation`,
    jwt,
    'GET',
    fetchApi,
  )) as { id: number; repository_selection: string }
  const minted = (await githubApi(
    `/app/installations/${installation.id}/access_tokens`,
    jwt,
    'POST',
    fetchApi,
  )) as { token: string; permissions: Record<string, string> }
  try {
    const repos = (await githubApi(
      '/installation/repositories',
      minted.token,
      'GET',
      fetchApi,
    )) as { total_count: number; repositories: Array<{ full_name: string }> }
    if (
      installation.repository_selection !== 'selected' ||
      repos.total_count !== 1 ||
      repos.repositories[0]?.full_name.toLowerCase() !==
        params.repo.toLowerCase()
    ) {
      throw new Error(
        `Installation ${installation.id} must be scoped exclusively to ${params.repo}.`,
      )
    }
    const permCheck = verifyMintedInstallationPermissions(
      minted.permissions,
      params.role,
    )
    if (!permCheck.ok) {
      throw new Error(permCheck.errors.join(' '))
    }
    return {
      installationId: installation.id,
      permissions: minted.permissions,
    }
  } finally {
    await githubApi('/installation/token', minted.token, 'DELETE', fetchApi)
  }
}

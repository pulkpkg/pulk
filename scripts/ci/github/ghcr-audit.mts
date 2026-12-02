#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import process from 'node:process'

import {
  ghcrContainerPackageUrl,
  ghcrContainerSettingsUrl,
  ghcrOrgPackagesSettingsUrl,
} from '../../../.pulk/scripts/github/ghcr-package.mts'
import { isMainModule, runMain } from '../../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../../packages/check/codify/shared.mts'

export const scriptMeta: ScriptMeta = {
  describe:
    'Audit GHCR container packages, canonical visibility URLs, and anonymous OCI pull access',
  help: 'Usage: node scripts/github/ghcr-audit.mts [--org <owner>] [--owner-type <orgs|users>] [--verify-pull <image>] [--dry-run] [--json]',
  json: 'native',
  intents: [
    'audit ghcr package visibility and annotations',
    'check ghcr package visibility and links',
    'audit ghcr packages',
    'verify anonymous ghcr pull',
    'verify public ghcr image pull',
  ],
  mutates: false,
  recipes: [
    {
      intent: 'preview ghcr package audit dry run',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview GHCR package audit URLs without network calls',
    },
    {
      intent: 'verify anonymous ghcr pull',
      args: ['--verify-pull', 'pulkpkg/pulk/security-tools:latest', '--json'],
      mutates: false,
      describe:
        'Verify anonymous GHCR OCI token and manifest fetch with canonical visibility links',
    },
  ],
  replaces: [
    'gh api /users/*/packages*',
    'gh api /orgs/*/packages*',
    'gh api orgs/*/packages*',
    'gh api users/*/packages*',
    'curl *ghcr.io*',
  ],
}

export type GhcrOwnerType = 'org' | 'user'

function normalizeOwnerType(raw?: string): GhcrOwnerType {
  return raw === 'user' || raw === 'users' ? 'user' : 'org'
}

export interface ParsedGhcrImage {
  readonly owner: string
  readonly packageName: string
  readonly reference: string
  readonly image: string
}

export interface AnonymousGhcrPullResult {
  readonly ok: boolean
  readonly image: string
  readonly owner: string
  readonly packageName: string
  readonly reference: string
  readonly tokenStatus: number
  readonly manifestStatus?: number
  readonly url: string
  readonly settingsUrl: string
  readonly orgSettingsUrl?: string
  readonly error?: string
}

const MANIFEST_ACCEPT_HEADER = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ')

export function buildGhcrPackageUrl(
  owner: string,
  pkgName: string,
  ownerType: GhcrOwnerType = 'org',
): string {
  return ghcrContainerPackageUrl(owner, pkgName, ownerType)
}

const OCI_DIGEST_RE = /^[a-z0-9]+:[a-f0-9]+$/iu

export function parseGhcrImageRef(
  rawImage: string,
  defaultOwner = 'pulkpkg',
): ParsedGhcrImage {
  const cleaned = rawImage.trim().replace(/^ghcr\.io\//iu, '')
  let repoPart = cleaned
  let reference = 'latest'
  let isDigest = false
  const digestIdx = cleaned.indexOf('@')
  if (digestIdx !== -1) {
    repoPart = cleaned.slice(0, digestIdx)
    reference = cleaned.slice(digestIdx + 1)
    isDigest = true
    const lastSlash = repoPart.lastIndexOf('/')
    const tagColonIdx = repoPart.lastIndexOf(':')
    if (tagColonIdx > lastSlash) {
      repoPart = repoPart.slice(0, tagColonIdx)
    }
  } else {
    const lastSlash = cleaned.lastIndexOf('/')
    const colonIdx = cleaned.lastIndexOf(':')
    if (colonIdx > lastSlash) {
      repoPart = cleaned.slice(0, colonIdx)
      reference = cleaned.slice(colonIdx + 1) || 'latest'
    }
  }
  const segments = repoPart.split('/').filter(Boolean)
  const owner = segments.length >= 2 ? segments[0]! : defaultOwner
  const packageName =
    segments.length >= 2 ? segments.slice(1).join('/') : (segments[0] ?? '')
  const refSeparator = isDigest ? '@' : ':'
  return {
    owner,
    packageName,
    reference,
    image: `ghcr.io/${owner}/${packageName}${refSeparator}${reference}`,
  }
}

export async function verifyAnonymousGhcrPull(
  rawImage: string,
  options: {
    defaultOwner?: string
    ownerType?: GhcrOwnerType
    fetchFn?: typeof fetch
  } = {},
): Promise<AnonymousGhcrPullResult> {
  const ownerType = normalizeOwnerType(options.ownerType)
  const parsed = parseGhcrImageRef(rawImage, options.defaultOwner ?? 'pulkpkg')
  const url = ghcrContainerPackageUrl(
    parsed.owner,
    parsed.packageName,
    ownerType,
  )
  const settingsUrl = ghcrContainerSettingsUrl(
    parsed.owner,
    parsed.packageName,
    ownerType,
  )
  const orgSettingsUrl =
    ownerType === 'org' ? ghcrOrgPackagesSettingsUrl(parsed.owner) : undefined

  if (!parsed.packageName) {
    return {
      ok: false,
      ...parsed,
      tokenStatus: 0,
      url,
      settingsUrl,
      ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
      error: 'Missing GHCR package name in image reference',
    }
  }

  const doFetch = options.fetchFn ?? fetch
  const repo = `${parsed.owner}/${parsed.packageName}`
  const tokenUrl = `https://ghcr.io/token?scope=${encodeURIComponent(`repository:${repo}:pull`)}`
  let tokenRes: Response
  try {
    tokenRes = await doFetch(tokenUrl, {
      headers: { Accept: 'application/json' },
    })
  } catch (error) {
    return {
      ok: false,
      ...parsed,
      tokenStatus: 0,
      url,
      settingsUrl,
      ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
      error: `Anonymous GHCR token request threw: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!tokenRes.ok) {
    return {
      ok: false,
      ...parsed,
      tokenStatus: tokenRes.status,
      url,
      settingsUrl,
      ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
      error: `Anonymous GHCR token request failed (HTTP ${tokenRes.status}). Check visibility at ${settingsUrl}`,
    }
  }
  let tokenBody: { token?: string }
  try {
    tokenBody = (await tokenRes.json()) as { token?: string }
  } catch (error) {
    return {
      ok: false,
      ...parsed,
      tokenStatus: tokenRes.status,
      url,
      settingsUrl,
      ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
      error: `Invalid JSON from GHCR token endpoint: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!tokenBody.token) {
    return {
      ok: false,
      ...parsed,
      tokenStatus: tokenRes.status,
      url,
      settingsUrl,
      ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
      error: 'Anonymous GHCR token response did not include a bearer token',
    }
  }

  const encodedRef = OCI_DIGEST_RE.test(parsed.reference)
    ? parsed.reference
    : encodeURIComponent(parsed.reference)
  const manifestUrl = `https://ghcr.io/v2/${repo}/manifests/${encodedRef}`
  let manifestRes: Response
  try {
    manifestRes = await doFetch(manifestUrl, {
      method: 'HEAD',
      headers: {
        Authorization: `Bearer ${tokenBody.token}`,
        Accept: MANIFEST_ACCEPT_HEADER,
      },
    })
  } catch (error) {
    return {
      ok: false,
      ...parsed,
      tokenStatus: tokenRes.status,
      url,
      settingsUrl,
      ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
      error: `Anonymous GHCR manifest request threw: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const ok = manifestRes.ok
  return {
    ok,
    ...parsed,
    tokenStatus: tokenRes.status,
    manifestStatus: manifestRes.status,
    url,
    settingsUrl,
    ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
    ...(ok
      ? {}
      : {
          error: `Anonymous GHCR manifest pull failed (HTTP ${manifestRes.status}). Flip visibility to Public at ${settingsUrl}`,
        }),
  }
}

export function main(
  argv = process.argv.slice(2),
  fetchFn: typeof fetch = fetch,
): number | Promise<number> {
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const org = readFlagValue(argv, '--org') ?? 'pulkpkg'
  const ownerType = normalizeOwnerType(readFlagValue(argv, '--owner-type'))
  const apiScope = ownerType === 'user' ? 'users' : 'orgs'
  const verifyImage =
    readFlagValue(argv, '--verify-pull') ??
    readFlagValue(argv, '--verify-anonymous')
  const orgSettingsUrl =
    ownerType === 'org' ? ghcrOrgPackagesSettingsUrl(org) : undefined

  if (verifyImage) {
    const parsed = parseGhcrImageRef(verifyImage, org)
    const url = ghcrContainerPackageUrl(
      parsed.owner,
      parsed.packageName,
      ownerType,
    )
    const settingsUrl = ghcrContainerSettingsUrl(
      parsed.owner,
      parsed.packageName,
      ownerType,
    )
    const targetOrgSettingsUrl =
      ownerType === 'org' ? ghcrOrgPackagesSettingsUrl(parsed.owner) : undefined
    if (dryRun) {
      if (json) {
        console.log(
          JSON.stringify({
            ok: true,
            dryRun: true,
            mode: 'verify-pull',
            ...parsed,
            url,
            settingsUrl,
            ...(targetOrgSettingsUrl
              ? { orgSettingsUrl: targetOrgSettingsUrl }
              : {}),
          }),
        )
      } else {
        console.log(
          `DRY RUN: would verify anonymous GHCR pull for ${parsed.image} (${settingsUrl})`,
        )
      }
      return 0
    }
    return verifyAnonymousGhcrPull(verifyImage, {
      defaultOwner: org,
      ownerType,
      fetchFn,
    }).then(res => {
      if (json) {
        console.log(JSON.stringify(res))
      } else if (res.ok) {
        console.log(
          `Anonymous GHCR pull OK: ${res.image} (HTTP ${res.manifestStatus})\nPackage: ${res.url}\nSettings: ${res.settingsUrl}`,
        )
      } else {
        console.error(
          res.error ?? `Anonymous GHCR pull failed for ${res.image}`,
        )
      }
      return res.ok ? 0 : 1
    })
  }

  if (dryRun) {
    if (json) {
      console.log(
        JSON.stringify({
          ok: true,
          dryRun: true,
          org,
          ownerType,
          ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
          packages: [],
        }),
      )
    } else {
      console.log(
        `DRY RUN: would audit GHCR packages for ${org}${orgSettingsUrl ? ` (${orgSettingsUrl})` : ''}`,
      )
    }
    return 0
  }

  const apiEndpoint = `/${apiScope}/${encodeURIComponent(org)}/packages?package_type=container`
  const result = spawnSync('gh', ['api', apiEndpoint], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const status = result.status ?? 1
  if (status !== 0) {
    if (json) {
      console.log(
        JSON.stringify({
          ok: false,
          org,
          ownerType,
          ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
          error: (result.stderr || '').trim(),
        }),
      )
    } else if (result.stderr) {
      process.stderr.write(result.stderr)
    }
    return status
  }

  const rawPackages = JSON.parse(result.stdout || '[]') as Array<{
    name?: string
    visibility?: string
  }>
  const packages = rawPackages
    .filter(pkg => typeof pkg.name === 'string' && pkg.name.length > 0)
    .map(pkg => ({
      name: pkg.name!,
      visibility: pkg.visibility ?? 'unknown',
      url: ghcrContainerPackageUrl(org, pkg.name!, ownerType),
      settingsUrl: ghcrContainerSettingsUrl(org, pkg.name!, ownerType),
    }))

  if (json) {
    console.log(
      JSON.stringify({
        ok: true,
        org,
        ownerType,
        ...(orgSettingsUrl ? { orgSettingsUrl } : {}),
        packages,
      }),
    )
  } else {
    if (orgSettingsUrl) {
      console.log(`Org settings: ${orgSettingsUrl}`)
    }
    for (const pkg of packages) {
      console.log(
        `${pkg.name}\t${pkg.visibility}\t${pkg.url}\t${pkg.settingsUrl}`,
      )
    }
  }
  return 0
}

if (isMainModule(import.meta.url)) {
  runMain(main, scriptMeta)
}

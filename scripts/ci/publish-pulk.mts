#!/usr/bin/env node
/**
 * @file CI orchestration helpers for `.github/workflows/publish-pulk.yml`:
 *   enforce OIDC trusted-publishing posture, collect native build artifacts,
 *   normalize downloaded artifact directories, and create/verify immutable
 *   GitHub release tags.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../packages/check/codify/shared.mts'

const FORBIDDEN_TOKEN_VARS = [
  'NODE_AUTH_TOKEN',
  'NPM_TOKEN',
  'NPM_AUTH_TOKEN',
] as const

export interface PublishPulkCiDeps {
  env?: Readonly<Record<string, string | undefined>>
  fetchImpl?: typeof fetch
}

export function enforceTrustedPublishingPosture(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { ok: boolean; error?: string } {
  for (const name of FORBIDDEN_TOKEN_VARS) {
    if (env[name]) {
      return {
        ok: false,
        error: `Refusing publish with long-lived token ${name} set. CI must use OIDC trusted publishing only.`,
      }
    }
  }
  if (env['DRY_RUN'] !== 'true') {
    if (env['RUN_ATTEMPT'] !== '1') {
      return {
        ok: false,
        error:
          'Recover the original npm stage; workflow reruns cannot upload a version again.',
      }
    }
    if (
      env['REPO'] !== 'pulkpkg/pulk' ||
      env['REF'] !== 'refs/heads/main'
    ) {
      return {
        ok: false,
        error: `Refusing non-dry-run publish from ${env['REPO'] ?? ''} (${env['REF'] ?? ''}). Publish from pulkpkg/pulk main.`,
      }
    }
  }
  return { ok: true }
}

export function collectPlatformNativeBinaries(options: {
  platform: string
  rustTarget: string
  ext?: string
  tempDir?: string
  repoRoot?: string
}): { ok: true; outDir: string; copied: string[] } {
  const ext = options.ext ?? ''
  const tempDir = options.tempDir ?? process.env['RUNNER_TEMP'] ?? os.tmpdir()
  const root = options.repoRoot ?? process.cwd()
  const outDir = path.join(tempDir, 'native-artifacts', options.platform)
  mkdirSync(outDir, { recursive: true })
  const pairs: ReadonlyArray<readonly [string, string]> = [
    [
      path.join(
        root,
        'packages/guard/target',
        options.rustTarget,
        'release',
        `pulk-guard${ext}`,
      ),
      `pulk-guard${ext}`,
    ],
    [
      path.join(
        root,
        'packages/check/native/target',
        options.rustTarget,
        'release',
        `pulk-scan${ext}`,
      ),
      `pulk-scan${ext}`,
    ],
    [
      path.join(
        root,
        'packages/check/native/target',
        options.rustTarget,
        'release',
        `pulk-check${ext}`,
      ),
      `pulk-check${ext}`,
    ],
  ]
  const copied: string[] = []
  for (const [src, destName] of pairs) {
    copyFileSync(src, path.join(outDir, destName))
    copied.push(destName)
  }
  return { ok: true, outDir, copied }
}

export function normalizeDownloadedArtifacts(
  baseDir = '.cache/pulk/native-artifacts',
): { ok: boolean; renamed: string[]; error?: string } {
  if (!existsSync(baseDir)) {
    return {
      ok: false,
      renamed: [],
      error: `Artifact directory does not exist: ${baseDir}`,
    }
  }
  const entries = readdirSync(baseDir).filter(
    name => name.startsWith('pulk-native-') || name.startsWith('pulk-cli-native-'),
  )
  if (entries.length === 0) {
    return {
      ok: false,
      renamed: [],
      error: 'No pulk-native-* or pulk-cli-native-* artifacts downloaded.',
    }
  }
  const renamed = new Set<string>()
  for (const name of entries.toSorted()) {
    const slug = name.startsWith('pulk-cli-native-')
      ? name.slice('pulk-cli-native-'.length)
      : name.slice('pulk-native-'.length)
    const srcDir = path.join(baseDir, name)
    const destDir = path.join(baseDir, slug)
    mkdirSync(destDir, { recursive: true })
    for (const file of readdirSync(srcDir)) {
      renameSync(path.join(srcDir, file), path.join(destDir, file))
    }
    rmSync(srcDir, { recursive: true, force: true })
    renamed.add(slug)
  }
  return { ok: true, renamed: [...renamed].toSorted() }
}

export async function createOrVerifyReleaseTag(
  deps: PublishPulkCiDeps = {},
): Promise<{ ok: boolean; tag: string; action: 'verified' | 'created' | 'error'; error?: string }> {
  const env = deps.env ?? process.env
  const fetchFn = deps.fetchImpl ?? fetch
  const version = env['VERSION'] ?? ''
  const repo = env['GITHUB_REPOSITORY'] ?? ''
  const sha = env['GITHUB_SHA'] ?? ''
  const token = env['GH_TOKEN'] ?? ''
  const tag = `v${version}`

  if (!version || !repo || !sha || !token) {
    return {
      ok: false,
      tag,
      action: 'error',
      error: 'Missing required VERSION, GITHUB_REPOSITORY, GITHUB_SHA, or GH_TOKEN.',
    }
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
  }
  const checkRes = await fetchFn(
    `https://api.github.com/repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`,
    { headers },
  )
  if (checkRes.status === 200) {
    const body = (await checkRes.json()) as { object?: { sha?: string } }
    const existing = body.object?.sha ?? ''
    if (existing === sha) {
      return { ok: true, tag, action: 'verified' }
    }
    return {
      ok: false,
      tag,
      action: 'error',
      error: `Tag ${tag} points to ${existing}, expected ${sha}.`,
    }
  }
  if (checkRes.status !== 404) {
    return {
      ok: false,
      tag,
      action: 'error',
      error: `Unexpected GitHub API status ${checkRes.status} checking tag ${tag}.`,
    }
  }
  const createRes = await fetchFn(
    `https://api.github.com/repos/${repo}/git/refs`,
    {
      method: 'POST',
      headers,
      body: JSON.stringify({ ref: `refs/tags/${tag}`, sha }),
    },
  )
  if (!createRes.ok) {
    return {
      ok: false,
      tag,
      action: 'error',
      error: `Failed to create tag ${tag} (HTTP ${createRes.status}).`,
    }
  }
  return { ok: true, tag, action: 'created' }
}

export async function runPublishPulkCiCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: PublishPulkCiDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env
  const json = argv.includes('--json')
  const subcmd = argv[0]

  if (subcmd === 'enforce-oidc') {
    const runAttemptOverride = readFlagValue(argv, '--run-attempt')
    const res = enforceTrustedPublishingPosture(
      runAttemptOverride !== undefined
        ? { ...env, RUN_ATTEMPT: runAttemptOverride }
        : env,
    )
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else if (!res.ok) {
      console.error(`::error::${res.error}`)
    }
    return res.ok ? 0 : 1
  }

  if (subcmd === 'collect-native') {
    const platform = readFlagValue(argv, '--platform') ?? env['PLATFORM']
    const rustTarget = readFlagValue(argv, '--rust-target') ?? env['RUST_TARGET']
    const ext = readFlagValue(argv, '--ext') ?? env['EXT'] ?? ''
    if (!platform || !rustTarget) {
      console.error(SCRIPT_META.help)
      return 1
    }
    const res = collectPlatformNativeBinaries({ platform, rustTarget, ext })
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(`Collected ${res.copied.join(', ')} into ${res.outDir}`)
    }
    return 0
  }

  if (subcmd === 'normalize-artifacts') {
    const dir = readFlagValue(argv, '--dir') ?? '.cache/pulk/native-artifacts'
    const res = normalizeDownloadedArtifacts(dir)
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else if (!res.ok) {
      console.error(`::error::${res.error}`)
    } else {
      console.log(`Normalized ${res.renamed.length} platform artifact dir(s).`)
    }
    return res.ok ? 0 : 1
  }

  if (subcmd === 'tag-release') {
    const res = await createOrVerifyReleaseTag(deps)
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else if (!res.ok) {
      console.error(`::error::${res.error}`)
    } else {
      console.log(
        res.action === 'verified'
          ? `Tag ${res.tag} already points to ${env['GITHUB_SHA'] ?? ''}.`
          : `Created tag ${res.tag} -> ${env['GITHUB_SHA'] ?? ''}`,
      )
    }
    return res.ok ? 0 : 1
  }

  console.error(SCRIPT_META.help)
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'CI workflow helpers for publish-pulk (OIDC posture, native collection, artifact normalization, release tagging)',
  help: 'Usage: node scripts/ci/publish-pulk.mts <enforce-oidc|collect-native|normalize-artifacts|tag-release> [--json]',
  json: 'native',
  intents: [
    'enforce oidc trusted publishing posture in ci',
    'normalize downloaded native publish artifacts',
    'create or verify github release tag in ci',
  ],
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(runPublishPulkCiCli, SCRIPT_META)
}

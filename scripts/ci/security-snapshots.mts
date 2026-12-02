#!/usr/bin/env node
/**
 * @file CI helpers for `.github/workflows/security-tools-snapshots.yml`: build,
 *   verify, and publish pre-built security scanner snapshots (zizmor,
 *   jactionlint, AgentShield, SkillSpector) to GHCR via ORAS.
 */

import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { FULL_SHA_RE } from '../../packages/check/codify/patterns.mts'
import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../packages/check/codify/shared.mts'
import {
  LINUX_ORAS_ASSET,
  LINUX_ORAS_SHA,
  downloadFile,
  ensureOrasBinary,
  execOrThrow,
  orasLoginAndPush,
  sha256File,
} from './oras-helpers.mts'
import {
  buildSkillspectorSnapshot,
  publishAgentShield,
} from './security-snapshots-builders.mts'

export function checkZizmorSnapshotActive(repoRoot = process.cwd()): {
  enabled: boolean
  commit?: string
} {
  const ext = JSON.parse(
    readFileSync(
      path.join(repoRoot, '.pulk/scripts/setup/security/external-tools.json'),
      'utf8',
    ),
  ) as { tools?: { zizmor?: { version?: string } } }
  const snaps = JSON.parse(
    readFileSync(
      path.join(repoRoot, '.pulk/scripts/setup/security/snapshots.json'),
      'utf8',
    ),
  ) as { tools?: { zizmor?: { baseVersion?: string; commit?: string } } }
  const pinned = ext.tools?.zizmor?.version ?? ''
  const base = snaps.tools?.zizmor?.baseVersion ?? ''
  const commit = snaps.tools?.zizmor?.commit ?? ''
  if (pinned && pinned === base && FULL_SHA_RE.test(commit)) {
    return { enabled: true, commit }
  }
  return { enabled: false }
}

function buildZizmorSnapshot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { archive: string; sha256: string } {
  const tempDir = env['RUNNER_TEMP'] ?? os.tmpdir()
  const commit = env['COMMIT'] ?? ''
  const rustTarget = env['RUST_TARGET'] ?? ''
  const ext = env['EXT'] ?? ''
  const archive = env['ARCHIVE'] ?? ''
  const src = mkdtempSync(path.join(tempDir, 'zizmor-src-'))
  try {
    execOrThrow('git', ['init', '-q', src])
    execOrThrow('git', [
      '-C',
      src,
      'fetch',
      '--no-tags',
      '--depth=1',
      'https://github.com/zizmorcore/zizmor.git',
      commit,
    ])
    execOrThrow('git', ['-C', src, 'checkout', '-q', '--detach', commit])
    execOrThrow('rustup', ['target', 'add', rustTarget], { cwd: src })
    execOrThrow(
      'cargo',
      [
        'build',
        '--locked',
        '--release',
        '--target',
        rustTarget,
        '--bin',
        'zizmor',
      ],
      { cwd: src },
    )
    const outDir = path.join(tempDir, 'zizmor-pkg')
    mkdirSync(outDir, { recursive: true })
    copyFileSync(
      path.join(src, 'target', rustTarget, 'release', `zizmor${ext}`),
      path.join(outDir, `zizmor${ext}`),
    )
    if (archive.endsWith('.zip')) {
      execOrThrow(
        '7z',
        ['a', '-tzip', path.join(tempDir, archive), `zizmor${ext}`],
        {
          cwd: outDir,
        },
      )
    } else {
      execOrThrow(
        'tar',
        ['-C', 'zizmor-pkg', '-czf', archive, `zizmor${ext}`],
        {
          cwd: tempDir,
        },
      )
    }
    const sha256 = sha256File(path.join(tempDir, archive))
    console.log(`archive=${archive} sha256=${sha256}`)
    return { archive, sha256 }
  } finally {
    rmSync(src, { recursive: true, force: true })
  }
}

async function publishToolArchive(
  tool: 'zizmor' | 'skillspector',
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ skipped: boolean; tag: string }> {
  const tempDir = env['RUNNER_TEMP'] ?? os.tmpdir()
  const platform = env['PLATFORM'] ?? ''
  const archive = env['ARCHIVE'] ?? ''
  const repo = env['REPOSITORY'] ?? ''
  const sha = sha256File(path.join(tempDir, archive))
  const orasBin = await ensureOrasBinary(
    tempDir,
    env['ORAS_ASSET'] ?? LINUX_ORAS_ASSET,
    env['ORAS_SHA'] ?? LINUX_ORAS_SHA,
  )
  const mediaType =
    tool === 'zizmor' ? 'application/octet-stream' : 'application/gzip'
  return orasLoginAndPush({
    orasBin,
    tempDir,
    tag: `${repo}:${tool}-${platform}-${sha}`,
    archive,
    mediaType,
    env,
  })
}

async function publishJactionlintWheels(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ published: number }> {
  const tempDir = env['RUNNER_TEMP'] ?? os.tmpdir()
  const repo = env['REPOSITORY'] ?? ''
  const orasBin = await ensureOrasBinary(tempDir)
  const ext = JSON.parse(
    readFileSync('.pulk/scripts/setup/security/external-tools.json', 'utf8'),
  ) as { tools: { jactionlint: { version: string } } }
  const snaps = JSON.parse(
    readFileSync('.pulk/scripts/setup/security/snapshots.json', 'utf8'),
  ) as {
    tools: {
      jactionlint: {
        platforms: Record<string, { archive: string; sha256: string }>
      }
    }
  }
  const pypiRes = await fetch(
    `https://pypi.org/pypi/jactionlint/${ext.tools.jactionlint.version}/json`,
  )
  if (!pypiRes.ok) {
    throw new Error(`PyPI lookup failed (HTTP ${pypiRes.status})`)
  }
  const pypi = (await pypiRes.json()) as {
    urls: Array<{ filename: string; url: string }>
  }
  let published = 0
  for (const [platform, spec] of Object.entries(
    snaps.tools.jactionlint.platforms,
  )) {
    const tag = `${repo}:jactionlint-${platform}-${spec.sha256}`
    const wheel = pypi.urls.find(u => u.filename === spec.archive)
    if (!wheel) {
      throw new Error(`Wheel ${spec.archive} not found in PyPI response`)
    }
    const dest = path.join(tempDir, spec.archive)
    await downloadFile(wheel.url, dest)
    const actual = sha256File(dest)
    if (actual !== spec.sha256) {
      throw new Error(`Wheel SHA-256 mismatch for ${spec.archive}`)
    }
    const res = orasLoginAndPush({
      orasBin,
      tempDir,
      tag,
      archive: spec.archive,
      mediaType: 'application/zip',
      env,
    })
    if (!res.skipped) {
      published += 1
    }
  }
  return { published }
}

async function verifyPublicPull(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ ok: boolean; tag: string }> {
  const tempDir = env['RUNNER_TEMP'] ?? os.tmpdir()
  const repo = env['REPOSITORY'] ?? ''
  const orasBin = await ensureOrasBinary(tempDir)
  const snaps = JSON.parse(
    readFileSync('.pulk/scripts/setup/security/snapshots.json', 'utf8'),
  ) as {
    tools: { jactionlint: { platforms: { 'linux-x64': { sha256: string } } } }
  }
  const sha = snaps.tools.jactionlint.platforms['linux-x64'].sha256
  const tag = `${repo}:jactionlint-linux-x64-${sha}`
  const dockerCfg = mkdtempSync(path.join(os.tmpdir(), 'pulk-anon-docker-'))
  try {
    const res = spawnSync(orasBin, ['manifest', 'fetch', '--descriptor', tag], {
      env: { ...process.env, DOCKER_CONFIG: dockerCfg },
      stdio: 'ignore',
    })
    return { ok: res.status === 0, tag }
  } finally {
    rmSync(dockerCfg, { recursive: true, force: true })
  }
}

export async function runSecuritySnapshotsCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const json = argv.includes('--json')
  const subcmd = argv[0]

  if (subcmd === 'zizmor-active') {
    const res = checkZizmorSnapshotActive()
    const ghOut = process.env['GITHUB_OUTPUT']
    if (ghOut) {
      appendFileSync(
        ghOut,
        `enabled=${res.enabled}\n${res.commit ? `commit=${res.commit}\n` : ''}`,
      )
    }
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }
  if (subcmd === 'zizmor-build') {
    const res = buildZizmorSnapshot()
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }
  if (subcmd === 'publish-archive') {
    const tool = readFlagValue(argv, '--tool') as
      | 'zizmor'
      | 'skillspector'
      | undefined
    if (tool !== 'zizmor' && tool !== 'skillspector') {
      console.error(SCRIPT_META.help)
      return 1
    }
    const res = await publishToolArchive(tool)
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }
  if (subcmd === 'jactionlint-publish') {
    const res = await publishJactionlintWheels()
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }
  if (subcmd === 'agentshield-publish') {
    const res = await publishAgentShield()
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }
  if (subcmd === 'skillspector-build') {
    const res = await buildSkillspectorSnapshot()
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    }
    return 0
  }
  if (subcmd === 'verify-public') {
    const res = await verifyPublicPull()
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else if (!res.ok) {
      console.error(
        '::error::Anonymous GHCR pull failed. Open pulkpkg/pulk/security-tools -> Package settings -> Change visibility -> Public, then rerun.',
      )
    }
    return res.ok ? 0 : 1
  }
  console.error(SCRIPT_META.help)
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Build, verify, and publish security scanner snapshots (zizmor, jactionlint, AgentShield, SkillSpector) to GHCR',
  help: 'Usage: node scripts/ci/security-snapshots.mts <zizmor-active|zizmor-build|publish-archive|jactionlint-publish|agentshield-publish|skillspector-build|verify-public> [--tool zizmor|skillspector] [--json]',
  json: 'native',
  intents: [
    'build and publish security tool snapshots to ghcr',
    'verify public ghcr pull for security tools',
  ],
  mutates: true,
  replaces: ['oras push *agentshield*', 'oras push *zizmor*'],
  recipes: [
    {
      intent: 'check whether zizmor ghcr snapshot is active',
      args: ['zizmor-active', '--json'],
      mutates: false,
      describe: 'Inspect whether the pinned zizmor snapshot commit is active',
    },
    {
      intent: 'verify security tool snapshots anonymous ghcr pull',
      args: ['verify-public', '--json'],
      mutates: false,
      describe:
        'Verify anonymous ORAS manifest fetch of security tool snapshots',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runSecuritySnapshotsCli, SCRIPT_META)
}

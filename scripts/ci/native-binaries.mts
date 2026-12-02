#!/usr/bin/env node
/**
 * @file Package and publish native Rust binaries (check-native and guard)
 *   as immutable platform tarballs and GHCR ORAS OCI artifacts.
 */

import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../packages/check/codify/shared.mts'

export type NativeBinaryKind = 'check-native' | 'guard'

export const GUARD_PLATFORMS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64',
  'linux-arm64-musl',
  'linux-x64',
  'linux-x64-musl',
  'win32-arm64',
  'win32-x64',
] as const

const ARTIFACT_SPECS: Record<
  NativeBinaryKind,
  {
    archivePrefix: string
    artifactType: string
    mediaType: string
    title: string
    description: string
  }
> = {
  'check-native': {
    archivePrefix: 'pulk-check-native',
    artifactType: 'application/vnd.pulk.check-native.v1',
    mediaType: 'application/vnd.pulk.check-native.binary.v1+tar.gz',
    title: 'Pulk check native',
    description:
      'Pre-built native binaries for Pulk fast repository code-is-law checks.',
  },
  guard: {
    archivePrefix: 'pulk-guard',
    artifactType: 'application/vnd.pulk.guard.v1',
    mediaType: 'application/vnd.pulk.guard.binary.v1+tar.gz',
    title: 'Pulk Guard',
    description:
      'Pre-built native binaries for Pulk Guard, the package-manager supply-chain proxy.',
  },
}

export interface NativeBinariesDeps {
  env?: Readonly<Record<string, string | undefined>>
  exec?: (
    cmd: string,
    args: readonly string[],
    opts?: { cwd?: string; input?: string },
  ) => { status: number; stderr: string }
}

function defaultExec(
  cmd: string,
  args: readonly string[],
  opts: { cwd?: string; input?: string } = {},
) {
  const res = spawnSync(cmd, [...args], {
    cwd: opts.cwd,
    input: opts.input,
    encoding: 'utf8',
    stdio: [opts.input !== undefined ? 'pipe' : 'ignore', 'inherit', 'pipe'],
  })
  return { status: res.status ?? 1, stderr: res.stderr ?? '' }
}

function mustExec(
  exec: NonNullable<NativeBinariesDeps['exec']>,
  cmd: string,
  args: readonly string[],
  opts?: { cwd?: string; input?: string },
): void {
  const res = exec(cmd, args, opts)
  if (res.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed (exit ${res.status}): ${res.stderr.trim()}`,
    )
  }
}

export function packageNativeBinaries(
  options: {
    kind: NativeBinaryKind
    platform: string
    rustTarget: string
    ext?: string
    binary?: string
    tempDir?: string
    repoRoot?: string
  },
  deps: NativeBinariesDeps = {},
): { ok: true; archivePath: string; files: string[] } {
  const env = deps.env ?? process.env
  const exec = deps.exec ?? defaultExec
  const tempDir = options.tempDir ?? env['RUNNER_TEMP'] ?? os.tmpdir()
  const repoRoot = options.repoRoot ?? process.cwd()
  const ext = options.ext ?? ''

  if (options.kind === 'check-native') {
    const stageSubdir = 'check-native'
    const stageDir = path.join(tempDir, stageSubdir)
    mkdirSync(stageDir, { recursive: true })
    const names = [`pulk-scan${ext}`, `pulk-check-ctl${ext}`]
    for (const name of names) {
      const src = path.join(
        repoRoot,
        'packages/check/native/target',
        options.rustTarget,
        'release',
        name,
      )
      copyFileSync(src, path.join(stageDir, name))
    }
    const archiveName = `pulk-check-native-${options.platform}.tar.gz`
    const archivePath = path.join(tempDir, archiveName)
    mustExec(exec, 'tar', ['-C', stageSubdir, '-czf', archiveName, ...names], {
      cwd: tempDir,
    })
    return { ok: true, archivePath, files: names }
  }

  const binary = options.binary ?? 'pulk-guard'
  const stageSubdir = 'guard'
  const stageDir = path.join(tempDir, stageSubdir)
  mkdirSync(stageDir, { recursive: true })
  const src = path.join(
    repoRoot,
    'packages/guard/target',
    options.rustTarget,
    'release',
    binary,
  )
  copyFileSync(src, path.join(stageDir, binary))
  const archiveName = `pulk-guard-${options.platform}.tar.gz`
  const archivePath = path.join(tempDir, archiveName)
  mustExec(exec, 'tar', ['-C', stageSubdir, '-czf', archiveName, binary], {
    cwd: tempDir,
  })
  return { ok: true, archivePath, files: [binary] }
}

export function publishNativeArtifact(
  options: {
    kind: NativeBinaryKind
    platform: string
    repository: string
    tempDir?: string
    dryRun?: boolean
  },
  deps: NativeBinariesDeps = {},
): { ok: true; tags: string[] } {
  const env = deps.env ?? process.env
  const exec = deps.exec ?? defaultExec
  const tempDir = options.tempDir ?? env['RUNNER_TEMP'] ?? os.tmpdir()
  const token = env['GH_TOKEN'] ?? ''
  const actor = env['GH_ACTOR'] ?? ''
  const sha = env['GITHUB_SHA'] ?? ''
  const spec = ARTIFACT_SPECS[options.kind]
  const archiveName = `${spec.archivePrefix}-${options.platform}.tar.gz`
  const tags = [
    `${options.repository}:build-${sha}-${options.platform}`,
    `${options.repository}:latest-${options.platform}`,
  ]

  if (options.dryRun) {
    return { ok: true, tags }
  }
  mustExec(
    exec,
    'oras',
    ['login', 'ghcr.io', '--username', actor, '--password-stdin'],
    { input: token },
  )
  for (const tag of tags) {
    mustExec(
      exec,
      'oras',
      [
        'push',
        '--artifact-type',
        spec.artifactType,
        '--annotation',
        `org.opencontainers.image.title=${spec.title}`,
        '--annotation',
        `org.opencontainers.image.description=${spec.description}`,
        '--annotation',
        `org.opencontainers.image.revision=${sha}`,
        '--annotation',
        `org.pulk.platform=${options.platform}`,
        tag,
        `${archiveName}:${spec.mediaType}`,
      ],
      { cwd: tempDir },
    )
  }
  return { ok: true, tags }
}

export function publishGuardIndex(
  options: { repository: string; dryRun?: boolean },
  deps: NativeBinariesDeps = {},
): { ok: true; tag: string; members: string[] } {
  const env = deps.env ?? process.env
  const exec = deps.exec ?? defaultExec
  const token = env['GH_TOKEN'] ?? ''
  const actor = env['GH_ACTOR'] ?? ''
  const sha = env['GITHUB_SHA'] ?? ''
  const tag = `${options.repository}:build-${sha}`
  const members = GUARD_PLATFORMS.map(p => `build-${sha}-${p}`)
  if (!options.dryRun) {
    mustExec(
      exec,
      'oras',
      ['login', 'ghcr.io', '--username', actor, '--password-stdin'],
      { input: token },
    )
    mustExec(exec, 'oras', [
      'manifest',
      'index',
      'create',
      '--artifact-type',
      'application/vnd.pulk.guard.index.v1',
      tag,
      ...members,
    ])
  }
  return { ok: true, tag, members }
}

export function runNativeBinariesCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: NativeBinariesDeps = {},
): number {
  const env = deps.env ?? process.env
  const json = argv.includes('--json')
  const dryRun = argv.includes('--dry-run')
  const subcmd = argv[0]
  const kind = readFlagValue(argv, '--kind') as NativeBinaryKind | undefined
  const platform = readFlagValue(argv, '--platform') ?? env['PLATFORM']
  const rustTarget = readFlagValue(argv, '--rust-target') ?? env['RUST_TARGET']
  const ext = readFlagValue(argv, '--ext') ?? env['EXT'] ?? ''
  const binary = readFlagValue(argv, '--binary') ?? env['BINARY']
  const repository = readFlagValue(argv, '--repo') ?? env['REPOSITORY']

  if (subcmd === 'package' && kind && platform && rustTarget) {
    const res = packageNativeBinaries(
      { kind, platform, rustTarget, ext, binary },
      deps,
    )
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(`Packaged ${res.archivePath}`)
    }
    return 0
  }

  if (subcmd === 'publish' && kind && platform && repository) {
    const res = publishNativeArtifact(
      { kind, platform, repository, dryRun },
      deps,
    )
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(`Published ${res.tags.join(', ')}`)
    }
    return 0
  }

  if (subcmd === 'publish-index' && repository) {
    const res = publishGuardIndex({ repository, dryRun }, deps)
    if (json) {
      console.log(JSON.stringify(res, null, 2))
    } else {
      console.log(`Published index ${res.tag}`)
    }
    return 0
  }

  console.error(SCRIPT_META.help)
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Package and publish native Rust binaries (check-native, guard) to GHCR via ORAS',
  help: 'Usage: node scripts/ci/native-binaries.mts <package|publish|publish-index> --kind <check-native|guard> [--platform <p>] [--rust-target <t>] [--repo <ghcr>] [--dry-run] [--json]',
  json: 'native',
  intents: [
    'package native rust binaries for ci',
    'publish native binaries to ghcr with oras',
  ],
  mutates: true,
  replaces: ['oras push *check-native*', 'oras push *guard*'],
  recipes: [
    {
      intent: 'preview native guard binary publish dry run',
      args: ['publish', '--kind', 'guard', '--dry-run', '--json'],
      mutates: false,
      describe: 'Dry-run publishing pulk-guard native binaries to GHCR',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runNativeBinariesCli, SCRIPT_META)
}

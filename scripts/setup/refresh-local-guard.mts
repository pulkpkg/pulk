#!/usr/bin/env node
/**
 * @file Rebuild and install local `pulk-guard` and `pg` release binaries,
 *   reshim `~/.pulk/pg/shims`, and clean up legacy `~/.pulk/bin` guard
 *   remnants.
 */

import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import {
  REPO_ROOT,
  isMainModule,
  runMain,
} from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../packages/check/codify/shared.mts'

export interface RefreshGuardPlan {
  readonly binDir: string
  readonly shimsDir: string
  readonly guardHomeDir: string
  readonly guardManifest: string
  readonly pgManifest: string
  readonly guardSource: string
  readonly pgSource: string
  readonly guardDest: string
  readonly pgDest: string
  readonly legacyFiles: readonly string[]
  readonly skipBuild: boolean
}

export function buildRefreshGuardPlan(options: {
  readonly rootDir?: string
  readonly homeDir?: string
  readonly prefixDir?: string
  readonly skipBuild?: boolean
  readonly platform?: NodeJS.Platform
  readonly env?: NodeJS.ProcessEnv
}): RefreshGuardPlan {
  const rootDir = options.rootDir ?? REPO_ROOT
  const homeDir = options.homeDir ?? os.homedir()
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const ext = platform === 'win32' ? '.exe' : ''
  const pulkRoot = options.prefixDir ?? path.join(homeDir, '.pulk')
  // `pg` resolves its sibling `pulk-guard` in `exe.parent()` and writes shims
  // to `exe.parent().parent().join("shims")`, so both binaries must live in
  // `<pulkRoot>/pg/bin` for `pg reshim` to populate `<pulkRoot>/pg/shims`.
  const binDir = path.join(pulkRoot, 'pg', 'bin')
  const shimsDir = path.join(pulkRoot, 'pg', 'shims')
  const guardHomeDir = path.join(pulkRoot, 'guard')
  const guardManifest = path.join(rootDir, 'packages/guard/Cargo.toml')
  const pgManifest = path.join(rootDir, 'packages/guard/pg/Cargo.toml')
  const cargoTargetDir = env['CARGO_TARGET_DIR']?.trim()
  const guardTargetRelease = cargoTargetDir
    ? path.resolve(rootDir, cargoTargetDir, 'release')
    : path.join(rootDir, 'packages/guard/target/release')
  const pgTargetRelease = cargoTargetDir
    ? path.resolve(rootDir, cargoTargetDir, 'release')
    : path.join(rootDir, 'packages/guard/pg/target/release')
  const guardSource = path.join(guardTargetRelease, `pulk-guard${ext}`)
  const pgSource = path.join(pgTargetRelease, `pg${ext}`)
  const guardDest = path.join(binDir, `pulk-guard${ext}`)
  const pgDest = path.join(binDir, `pg${ext}`)
  const legacyDir = path.join(pulkRoot, 'bin')
  const legacyFiles = [
    path.join(legacyDir, `pulk-guard${ext}`),
    path.join(legacyDir, `pg${ext}`),
  ]
  return {
    binDir,
    shimsDir,
    guardHomeDir,
    guardManifest,
    pgManifest,
    guardSource,
    pgSource,
    guardDest,
    pgDest,
    legacyFiles,
    skipBuild: Boolean(options.skipBuild),
  }
}

function atomicInstallBinary(
  src: string,
  dest: string,
  platform: NodeJS.Platform = process.platform,
): void {
  // Atomic temp-file + rename prevents macOS Apple Silicon vnode code-signature
  // invalidation (SIGKILL) when replacing an already-executed Mach-O binary.
  const tmpDest = `${dest}.tmp.${process.pid}`
  copyFileSync(src, tmpDest)
  if (platform !== 'win32') {
    chmodSync(tmpDest, 0o755)
  }
  renameSync(tmpDest, dest)
}

export function refreshLocalGuard(
  argv: readonly string[] = process.argv.slice(2),
  options: {
    readonly rootDir?: string
    readonly homeDir?: string
    readonly env?: NodeJS.ProcessEnv
    readonly spawnFn?: typeof spawnSync
  } = {},
): number {
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const skipBuild = argv.includes('--skip-build')
  const prefixDir = readFlagValue(argv, '--prefix')
  const rootDir = options.rootDir ?? REPO_ROOT
  const baseEnv = options.env ?? process.env
  const spawnFn = options.spawnFn ?? spawnSync
  const plan = buildRefreshGuardPlan({
    rootDir,
    homeDir: options.homeDir,
    prefixDir,
    skipBuild,
    env: baseEnv,
  })

  if (dryRun) {
    if (json) {
      console.log(JSON.stringify({ ok: true, dryRun: true, plan }))
    } else {
      console.log(
        `DRY RUN: would ${skipBuild ? 'install existing' : 'build & install'} pulk-guard + pg into ${plan.binDir}, reshim ${plan.shimsDir}, and remove legacy remnants`,
      )
    }
    return 0
  }

  if (!skipBuild) {
    const cargoTargetDir = baseEnv['CARGO_TARGET_DIR']?.trim()
    const buildEnv: NodeJS.ProcessEnv = cargoTargetDir
      ? {
          ...baseEnv,
          CARGO_TARGET_DIR: path.resolve(rootDir, cargoTargetDir),
        }
      : baseEnv
    for (const manifest of [plan.guardManifest, plan.pgManifest]) {
      // Run cargo from the crate directory so rustup resolves
      // packages/guard/rust-toolchain.toml (1.101.0) rather than the default toolchain.
      const buildRes = spawnFn(
        'cargo',
        ['build', '--manifest-path', manifest, '--locked', '--release'],
        {
          cwd: path.dirname(manifest),
          env: buildEnv,
          encoding: 'utf8',
          stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        },
      )
      const status = buildRes.status ?? 1
      if (status !== 0) {
        const error = `cargo build failed for ${manifest} (exit ${status})`
        if (json) {
          console.log(JSON.stringify({ ok: false, error, plan }))
        } else {
          console.error(error)
        }
        return status
      }
    }
  }

  for (const src of [plan.guardSource, plan.pgSource]) {
    if (!existsSync(src)) {
      const error = `Expected built binary not found: ${src}`
      if (json) {
        console.log(JSON.stringify({ ok: false, error, plan }))
      } else {
        console.error(error)
      }
      return 1
    }
  }

  const pgEnv: NodeJS.ProcessEnv = {
    ...baseEnv,
    PULK_GUARD_HOME: plan.guardHomeDir,
  }

  // Stop any running daemon before replacing binaries so the new binary starts cleanly.
  if (existsSync(plan.pgDest)) {
    spawnFn(plan.pgDest, ['stop', '--quiet'], {
      cwd: rootDir,
      env: pgEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  }

  mkdirSync(plan.binDir, { recursive: true })
  atomicInstallBinary(plan.guardSource, plan.guardDest)
  atomicInstallBinary(plan.pgSource, plan.pgDest)

  const removedLegacy: string[] = []
  for (const legacy of plan.legacyFiles) {
    if (existsSync(legacy)) {
      rmSync(legacy, { force: true })
      removedLegacy.push(legacy)
    }
  }

  const reshimRes = spawnFn(plan.pgDest, ['reshim'], {
    cwd: rootDir,
    env: pgEnv,
    encoding: 'utf8',
    stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  const reshimStatus = reshimRes.status ?? 1
  if (reshimStatus !== 0) {
    const error = `pg reshim failed (exit ${reshimStatus}): ${(reshimRes.stderr || '').trim()}`
    if (json) {
      console.log(JSON.stringify({ ok: false, error, plan, removedLegacy }))
    } else {
      console.error(error)
    }
    return reshimStatus
  }

  if (json) {
    console.log(
      JSON.stringify({
        ok: true,
        installed: [plan.guardDest, plan.pgDest],
        shimsDir: plan.shimsDir,
        removedLegacy,
      }),
    )
  } else {
    console.log(
      `Refreshed local pulk-guard and pg in ${plan.binDir} (cleaned ${removedLegacy.length} legacy file(s)).`,
    )
  }
  return 0
}

export const scriptMeta: ScriptMeta = {
  describe:
    'Rebuild and install local pulk-guard and pg binaries, reshim, and clean legacy remnants',
  help: 'Usage: node scripts/setup/refresh-local-guard.mts [--prefix <dir>] [--skip-build] [--dry-run] [--json]',
  json: 'native',
  mutates: true,
  intents: [
    'rebuild local pulk-guard',
    'refresh local pulk-guard and pg binaries',
    'reinstall local pg shims and clean legacy guard',
  ],
  replaces: ['pg reshim'],
  recipes: [
    {
      intent: 'preview local pulk-guard refresh plan',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe:
        'Preview local pulk-guard + pg install paths and legacy cleanup without building',
    },
    {
      intent: 'reshim local pulk-guard without rebuilding',
      args: ['--skip-build'],
      mutates: true,
      describe:
        'Reinstall prebuilt pulk-guard + pg binaries, reshim, and clean legacy remnants',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(argv => refreshLocalGuard(argv), scriptMeta)
}

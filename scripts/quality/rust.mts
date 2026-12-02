#!/usr/bin/env node
/**
 * @file Canonical Rust crate quality runner: runs `cargo fmt`, `cargo clippy`,
 *   `cargo test`, `cargo build`, or composite `--check` across repository
 *   Cargo manifests.
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import {
  REPO_ROOT,
  isMainModule,
  runMain,
} from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../packages/check/codify/shared.mts'

export const DEFAULT_RUST_MANIFESTS = [
  'packages/guard/Cargo.toml',
  'packages/guard/pg/Cargo.toml',
  'packages/check/native/Cargo.toml',
] as const

export interface RustStep {
  readonly manifest: string
  readonly kind: 'fmt' | 'fmt-check' | 'clippy' | 'test' | 'build'
  readonly args: readonly string[]
}

export interface RustStepResult extends RustStep {
  readonly ok: boolean
  readonly status: number
  readonly stderr?: string
  readonly error?: string
}

export function discoverRustManifests(
  rootDir = REPO_ROOT,
  explicitManifest?: string,
): string[] {
  if (explicitManifest) {
    return [explicitManifest]
  }
  return DEFAULT_RUST_MANIFESTS.filter(rel =>
    existsSync(path.resolve(rootDir, rel)),
  )
}

export function planRustSteps(options: {
  readonly manifests: readonly string[]
  readonly fmt: boolean
  readonly clippy: boolean
  readonly test: boolean
  readonly build: boolean
  readonly check: boolean
  readonly release: boolean
}): RustStep[] {
  const { manifests, fmt, clippy, test, build, release } = options
  const compositeCheck = options.check || (!fmt && !clippy && !test && !build)
  const steps: RustStep[] = []
  for (const manifest of manifests) {
    if (fmt) {
      steps.push({
        manifest,
        kind: 'fmt',
        args: ['fmt', '--manifest-path', manifest],
      })
    } else if (compositeCheck) {
      steps.push({
        manifest,
        kind: 'fmt-check',
        args: ['fmt', '--manifest-path', manifest, '--check'],
      })
    }
    if (clippy || compositeCheck) {
      steps.push({
        manifest,
        kind: 'clippy',
        args: [
          'clippy',
          '--manifest-path',
          manifest,
          '--all-targets',
          '--',
          '-D',
          'warnings',
        ],
      })
    }
    if (test || compositeCheck) {
      steps.push({
        manifest,
        kind: 'test',
        args: ['test', '--manifest-path', manifest],
      })
    }
    if (build) {
      steps.push({
        manifest,
        kind: 'build',
        args: [
          'build',
          '--manifest-path',
          manifest,
          ...(release ? ['--release'] : []),
        ],
      })
    }
  }
  return steps
}

function executeRustStep(
  step: RustStep,
  rootDir: string,
  json: boolean,
  spawnFn: typeof spawnSync,
): { result: RustStepResult; spawnError: string } {
  const res = spawnFn('cargo', [...step.args], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  const status = res.status ?? 1
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : ''
  const spawnError = res.error ? res.error.message : ''
  const result: RustStepResult = {
    ...step,
    ok: status === 0,
    status,
    ...(status !== 0 && stderr ? { stderr } : {}),
    ...(status !== 0 && spawnError ? { error: spawnError } : {}),
  }
  return { result, spawnError }
}

export function runRustQuality(
  argv: readonly string[] = process.argv.slice(2),
  rootDir = REPO_ROOT,
  spawnFn: typeof spawnSync = spawnSync,
): number {
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const manifests = discoverRustManifests(
    rootDir,
    readFlagValue(argv, '--manifest'),
  )
  if (manifests.length === 0) {
    const err = 'No Cargo.toml manifests found in repository.'
    if (json) {
      console.log(JSON.stringify({ ok: false, error: err, steps: [] }))
    } else {
      console.error(err)
    }
    return 1
  }

  const steps = planRustSteps({
    manifests,
    fmt: argv.includes('--fmt'),
    clippy: argv.includes('--clippy'),
    test: argv.includes('--test'),
    build: argv.includes('--build'),
    check: argv.includes('--check'),
    release: argv.includes('--release'),
  })

  if (dryRun) {
    if (json) {
      console.log(JSON.stringify({ ok: true, dryRun: true, manifests, steps }))
    } else {
      for (const step of steps) {
        console.log(`DRY RUN: cargo ${step.args.join(' ')}`)
      }
    }
    return 0
  }

  const results: RustStepResult[] = []
  for (const step of steps) {
    const { result, spawnError } = executeRustStep(step, rootDir, json, spawnFn)
    results.push(result)
    if (!result.ok) {
      if (json) {
        console.log(JSON.stringify({ ok: false, manifests, results }))
      } else if (spawnError) {
        console.error(`cargo ${step.args[0] ?? ''} failed: ${spawnError}`)
      }
      return result.status
    }
  }

  if (json) {
    console.log(JSON.stringify({ ok: true, manifests, results }))
  } else {
    console.log(
      `Rust quality passed (${results.length} step(s) across ${manifests.length} crate(s)).`,
    )
  }
  return 0
}

export const scriptMeta: ScriptMeta = {
  describe:
    'Run Rust fmt, clippy, test, build, and check across repository Cargo crates',
  help: 'Usage: node scripts/quality/rust.mts [--fmt] [--clippy] [--test] [--build] [--check] [--manifest <Cargo.toml>] [--release] [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  intents: [
    'format rust crate',
    'run rust quality checks',
    'check rust crates',
  ],
  replaces: ['cargo fmt*', 'cargo clippy*', 'cargo test*'],
  recipes: [
    {
      intent: 'format rust crate with cargo fmt',
      args: ['--fmt'],
      mutates: true,
      describe: 'Format all repository Rust crates with cargo fmt',
    },
    {
      intent: 'lint rust crate with cargo clippy',
      args: ['--clippy'],
      mutates: false,
      describe: 'Run cargo clippy with -D warnings across repository crates',
    },
    {
      intent: 'run rust crate unit tests',
      args: ['--test'],
      mutates: false,
      describe: 'Run cargo test across repository Rust crates',
    },
    {
      intent: 'run full rust fmt clippy and test check',
      args: ['--check'],
      mutates: false,
      describe:
        'Run cargo fmt --check, clippy, and test across repository crates',
    },
    {
      intent: 'preview rust quality commands dry run',
      args: ['--check', '--dry-run', '--json'],
      mutates: false,
      describe: 'Preview planned cargo quality commands without executing them',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(argv => runRustQuality(argv), scriptMeta)
}

#!/usr/bin/env node
/**
 * @file CI runner for `packages/ship/github/workflows/publish-cargo.yml`:
 *   invokes `cargo publish` for a specific crate or workspace with optional
 *   `--dry-run` from workflow inputs passed via environment variables.
 */

import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const SCRIPT_META = {
  describe: 'Execute Cargo crate or workspace publish step in GitHub Actions',
  help: 'Usage: node .pulk/scripts/publish/cargo-step.mts',
  intents: ['run cargo publish ci workflow step'],
  json: 'none',
  mutates: true,
} as const

export function buildCargoPublishArgs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const args = ['publish']
  const crate = env['INPUT_CRATE']?.trim()
  if (crate) {
    args.push('-p', crate)
  } else {
    args.push('--workspace')
  }
  if (env['INPUT_DRY_RUN'] === 'true') {
    args.push('--dry-run')
  }
  return args
}

export function runPublishCargoStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const res = spawnSync('cargo', buildCargoPublishArgs(env), {
    cwd,
    env,
    stdio: 'inherit',
  })
  return res.status ?? 1
}

if (
  process.argv[1] &&
  pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url
) {
  const argv = process.argv.slice(2)
  if (argv.includes('--describe')) {
    console.log(
      argv.includes('--json')
        ? JSON.stringify(SCRIPT_META)
        : SCRIPT_META.describe,
    )
  } else if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`${SCRIPT_META.describe}\n\n${SCRIPT_META.help}`)
  } else {
    process.exitCode = runPublishCargoStep()
  }
}

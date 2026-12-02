#!/usr/bin/env node
/**
 * @file Run the full native test coverage pipeline and merge src, scripts, and
 *   .pulk coverage reports with structured JSON output and exit codes.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

export interface CoverStep {
  readonly name: string
  readonly args: readonly string[]
}

export interface CoverStepOutcome {
  readonly name: string
  readonly command: string
  readonly status: number
  readonly durationMs: number
}

export const COVER_ALL_STEPS: readonly CoverStep[] = [
  {
    name: 'test:cover:native',
    args: ['scripts/testing/with-test-tools.mts', 'scripts/cover/native.mts'],
  },
  {
    name: 'cover:src:merge',
    args: [
      'scripts/testing/with-test-tools.mts',
      'scripts/cover/merge.mts',
      '--src',
    ],
  },
  {
    name: 'cover:scripts:merge',
    args: [
      'scripts/testing/with-test-tools.mts',
      'scripts/cover/merge.mts',
      '--scripts',
    ],
  },
  {
    name: 'cover:dotpulk:merge',
    args: [
      'scripts/testing/with-test-tools.mts',
      'scripts/cover/merge.mts',
      '--dotpulk',
    ],
  },
]

export interface CoverAllDeps {
  exec?: (args: readonly string[], quiet: boolean) => number
}

function defaultExec(args: readonly string[], quiet: boolean): number {
  const res = spawnSync(process.execPath, [...args], {
    stdio: quiet ? ['inherit', 2, 2] : 'inherit',
  })
  return res.status ?? 1
}

export function runCoverAll(
  options: { dryRun?: boolean; json?: boolean } = {},
  deps: CoverAllDeps = {},
): {
  ok: boolean
  exitCode: number
  dryRun: boolean
  steps: CoverStepOutcome[]
} {
  const exec = deps.exec ?? defaultExec
  const dryRun = Boolean(options.dryRun)
  const quiet = Boolean(options.json)
  const steps: CoverStepOutcome[] = []

  for (const step of COVER_ALL_STEPS) {
    const command = `node ${step.args.join(' ')}`
    const start = performance.now()
    const status = dryRun ? 0 : exec(step.args, quiet)
    const durationMs = Math.round(performance.now() - start)
    steps.push({ name: step.name, command, status, durationMs })
    if (status !== 0) {
      return { ok: false, exitCode: status, dryRun, steps }
    }
  }
  return { ok: true, exitCode: 0, dryRun, steps }
}

export function runCoverAllCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: CoverAllDeps = {},
): number {
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const result = runCoverAll({ dryRun, json }, deps)
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  }
  return result.exitCode
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run native coverage suite and merge src, scripts, and .pulk coverage reports',
  help: 'Usage: node scripts/cover/all.mts [--dry-run] [--json]',
  json: 'native',
  heavyJob: 'coverage',
  intents: ['run full coverage pipeline and merge reports'],
  mutates: false,
  recipes: [
    {
      intent: 'preview full coverage pipeline dry run',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview full coverage pipeline commands without running tests',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverAllCli, SCRIPT_META)
}

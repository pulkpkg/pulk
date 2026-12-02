#!/usr/bin/env node
/**
 * @file Orchestrate repository linters (raster images, SVGs, and dogfood
 *   lint/format) in check or --fix mode with structured JSON output and exit
 *   codes.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

export interface LintStepOutcome {
  readonly name: string
  readonly command: string
  readonly status: number
  readonly durationMs: number
}

export interface LintOrchestratorDeps {
  exec?: (args: readonly string[], quiet: boolean) => number
}

function defaultExec(args: readonly string[], quiet: boolean): number {
  const res = spawnSync(process.execPath, [...args], {
    stdio: quiet ? ['inherit', 2, 2] : 'inherit',
  })
  return res.status ?? 1
}

export function buildLintSteps(
  fix: boolean,
): ReadonlyArray<{ readonly name: string; readonly args: readonly string[] }> {
  return [
    {
      name: 'lint:images',
      args: fix
        ? ['scripts/quality/image/optim/run.mts', '--fix']
        : ['scripts/quality/image/optim/run.mts'],
    },
    {
      name: 'lint:svgs',
      args: fix
        ? ['scripts/quality/image/optim/svg.mts', '--fix']
        : ['scripts/quality/image/optim/svg.mts'],
    },
    {
      name: 'dogfood:lint',
      args: fix
        ? ['scripts/quality/dogfood.mts', '--lint-only', '--fix']
        : ['scripts/quality/dogfood.mts', '--lint-only'],
    },
  ]
}

export function runLintOrchestrator(
  options: { fix?: boolean; dryRun?: boolean; json?: boolean } = {},
  deps: LintOrchestratorDeps = {},
): {
  ok: boolean
  exitCode: number
  fix: boolean
  dryRun: boolean
  steps: LintStepOutcome[]
} {
  const exec = deps.exec ?? defaultExec
  const fix = Boolean(options.fix)
  const dryRun = Boolean(options.dryRun)
  const quiet = Boolean(options.json)
  const steps: LintStepOutcome[] = []

  for (const step of buildLintSteps(fix)) {
    const command = `node ${step.args.join(' ')}`
    const start = performance.now()
    const status = dryRun ? 0 : exec(step.args, quiet)
    const durationMs = Math.round(performance.now() - start)
    steps.push({ name: step.name, command, status, durationMs })
    if (status !== 0) {
      return { ok: false, exitCode: status, fix, dryRun, steps }
    }
  }
  return { ok: true, exitCode: 0, fix, dryRun, steps }
}

export function runLintOrchestratorCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: LintOrchestratorDeps = {},
): number {
  const fix = argv.includes('--fix')
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const result = runLintOrchestrator({ fix, dryRun, json }, deps)
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  }
  return result.exitCode
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run repository linters (raster images, SVGs, and dogfood oxlint/oxfmt) with optional --fix and --json',
  help: 'Usage: node scripts/quality/lint.mts [--fix] [--dry-run] [--json]',
  json: 'native',
  intents: ['run repository image svg and code linters'],
  mutates: false,
  recipes: [
    {
      intent: 'run all repository linters json',
      args: ['--json'],
      mutates: false,
      describe:
        'Run image, SVG, and dogfood linters with structured JSON output',
    },
    {
      intent: 'autofix repository linters json',
      args: ['--fix', '--json'],
      mutates: true,
      describe:
        'Autofix image, SVG, and dogfood lint issues with structured JSON output',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runLintOrchestratorCli, SCRIPT_META)
}

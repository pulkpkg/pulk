#!/usr/bin/env node
/**
 * @file Build primitive bundles and regenerate the catalog index in a single
 *   typed orchestrator with structured JSON output and exit-code propagation.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

export interface OrchestratorStep {
  readonly name: string
  readonly args: readonly string[]
}

export interface StepOutcome {
  readonly name: string
  readonly command: string
  readonly status: number
  readonly durationMs: number
}

export const PRIM_BUILD_STEPS: readonly OrchestratorStep[] = [
  { name: 'build-prim', args: ['scripts/catalog/build-prim.mts'] },
  { name: 'catalog-index', args: ['scripts/catalog/index/cli.mts'] },
]

export interface BuildPrimDeps {
  exec?: (args: readonly string[], quiet: boolean) => number
}

function defaultExec(args: readonly string[], quiet: boolean): number {
  const res = spawnSync(process.execPath, [...args], {
    stdio: quiet ? ['inherit', 2, 2] : 'inherit',
  })
  return res.status ?? 1
}

export function runBuildPrim(
  options: {
    dryRun?: boolean
    json?: boolean
    forwardArgs?: readonly string[]
  } = {},
  deps: BuildPrimDeps = {},
): { ok: boolean; exitCode: number; dryRun: boolean; steps: StepOutcome[] } {
  const exec = deps.exec ?? defaultExec
  const dryRun = Boolean(options.dryRun)
  const quiet = Boolean(options.json)
  const forward = options.forwardArgs ?? []
  const steps: StepOutcome[] = []

  for (const step of PRIM_BUILD_STEPS) {
    const argv =
      step.name === 'build-prim' ? [...step.args, ...forward] : [...step.args]
    const command = `node ${argv.join(' ')}`
    const start = performance.now()
    const status = dryRun ? 0 : exec(argv, quiet)
    const durationMs = Math.round(performance.now() - start)
    steps.push({ name: step.name, command, status, durationMs })
    if (status !== 0) {
      return { ok: false, exitCode: status, dryRun, steps }
    }
  }
  return { ok: true, exitCode: 0, dryRun, steps }
}

export function runBuildPrimCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: BuildPrimDeps = {},
): number {
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const forwardArgs = argv.filter(a => a !== '--dry-run' && a !== '--json')
  const result = runBuildPrim({ dryRun, json, forwardArgs }, deps)
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  }
  return result.exitCode
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Build primitive catalog bundles and regenerate the catalog index with structured JSON reporting',
  help: 'Usage: node scripts/build/prim.mts [--dry-run] [--json]',
  json: 'native',
  mutates: true,
  intents: ['build prim and regenerate catalog index'],
  recipes: [
    {
      intent: 'preview prim catalog build dry run',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview prim catalog bundle build without writing outputs',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runBuildPrimCli, SCRIPT_META)
}

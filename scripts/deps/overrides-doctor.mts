#!/usr/bin/env node
/**
 * @file Audit package.json overrides and appendix consistency via Pastoralist
 *   doctor.
 */

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
)

function resolvePastoralistBin(rootDir: string): string {
  return path.join(
    rootDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'pastoralist.cmd' : 'pastoralist',
  )
}

export function runOverridesDoctorCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const forwarded = args.filter(a => a !== '--dry-run' && a !== '--json')
  const cmdArgs = ['doctor', ...forwarded]
  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      command: `pastoralist ${cmdArgs.join(' ')}`,
    }
    if (json) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log(payload.command)
    }
    return 0
  }
  const res = spawnSync(resolvePastoralistBin(rootDir), cmdArgs, {
    cwd: rootDir,
    stdio: json ? ['inherit', 2, 2] : 'inherit',
  })
  const exitCode = res.status ?? 1
  if (json) {
    console.log(JSON.stringify({ ok: exitCode === 0, exitCode }, null, 2))
  }
  return exitCode
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Audit package.json overrides and pastoralist appendix consistency without mutating',
  help: 'Usage: node scripts/deps/overrides-doctor.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  intents: [
    'audit dependency overrides with pastoralist doctor',
    'check package overrides drift',
  ],
  replaces: ['pastoralist doctor'],
  recipes: [
    {
      intent: 'audit dependency overrides as json',
      args: ['--json'],
      mutates: false,
      describe: 'Run pastoralist overrides audit with structured JSON output',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runOverridesDoctorCli, SCRIPT_META)
}

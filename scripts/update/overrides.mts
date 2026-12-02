#!/usr/bin/env node
/**
 * @file Sync, prune, or audit package.json overrides and appendix metadata via
 *   Pastoralist.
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

export function runOverridesCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const check = args.includes('--check')
  const json = args.includes('--json')
  const rootIdx = args.indexOf('--root')
  const targetRoot =
    rootIdx !== -1 && args[rootIdx + 1]
      ? path.resolve(args[rootIdx + 1]!)
      : rootDir
  const bin = resolvePastoralistBin(rootDir)
  const cmdArgs = check ? ['--check', '--root', targetRoot] : ['--root', targetRoot]
  const res = spawnSync(bin, cmdArgs, {
    cwd: targetRoot,
    encoding: 'utf8',
    stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  const status = res.status ?? 1
  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: status === 0,
          mode: check ? 'check' : 'sync',
          root: targetRoot,
          stdout: (res.stdout ?? '').trim(),
          stderr: (res.stderr ?? '').trim(),
        },
        null,
        2,
      ),
    )
  }
  return status
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'Sync, prune, or audit package.json overrides and appendix metadata via Pastoralist',
  help: 'Usage: node scripts/update/overrides.mts [--check] [--root <dir>] [--json]',
  json: 'result',
  intents: [
    'sync and prune dependency overrides',
    'audit dependency overrides',
  ],
  replaces: ['pastoralist'],
  recipes: [{ args: ['--check'], intent: 'audit dependency overrides' }],
  mutates: true,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runOverridesCli, SCRIPT_META)
}

#!/usr/bin/env node
/**
 * @file Run the Vitest catalog suite covering AI skills, shared hook helpers,
 *   Vitest-based hook guards, and repo unit tests.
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

export const VITEST_CATALOG_TARGETS: readonly string[] = [
  'test/packages/ai/catalog/skills',
  'test/packages/ai/catalog/hooks/pulk/no-non-pulk-push-guard/test/index.test.mts',
  'test/packages/ai/catalog/hooks/pulk/prefer-async-spawn-guard/test/index.test.mts',
  'test/packages/ai/catalog/hooks/pulk/shared/test/child-process.test.mts',
  'test/packages/ai/catalog/hooks/pulk/shared/test/package-url.test.mts',
  'test/packages/ai/catalog/hooks/pulk/shared/test/positional-args.test.mts',
  'test/packages/ai/catalog/hooks/pulk/shared/test/runtime-util.test.mts',
  'test/packages/ai/catalog/hooks/pulk/shared/test/safe-read-file.test.mts',
  'test/repo/unit',
]

function resolveVitestBin(rootDir: string): string {
  return path.join(
    rootDir,
    'node_modules',
    '.bin',
    process.platform === 'win32' ? 'vitest.cmd' : 'vitest',
  )
}

export function runVitestCatalogCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const forwarded = args.filter(a => a !== '--dry-run' && a !== '--json')
  const cmdArgs = ['run', ...VITEST_CATALOG_TARGETS, ...forwarded]
  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      targets: VITEST_CATALOG_TARGETS,
      command: `vitest ${cmdArgs.join(' ')}`,
    }
    if (json) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log(payload.command)
    }
    return 0
  }
  const res = spawnSync(resolveVitestBin(rootDir), cmdArgs, {
    cwd: rootDir,
    env: { ...process.env, NODE_V8_COVERAGE: '' },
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
    'Run Vitest catalog tests for AI skills, hook guards, shared hook helpers, and repo unit tests',
  help: 'Usage: node scripts/testing/vitest-catalog.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'test',
  intents: [
    'run vitest catalog tests',
    'test ai catalog skills and hooks with vitest',
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runVitestCatalogCli, SCRIPT_META)
}

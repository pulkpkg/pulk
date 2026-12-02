#!/usr/bin/env node
/**
 * @file CI runner for `template/base/conditional/github-action/.github/workflows/check-dist.yml`:
 *   verifies that committed `dist/` matches a clean rebuild of `src/` via
 *   `git status --porcelain -- dist`.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

export function runCheckDistDiff(cwd = process.cwd()): number {
  const status = spawnSync('git', ['status', '--porcelain', '--', 'dist'], {
    cwd,
    encoding: 'utf8',
  })
  if ((status.status ?? 1) !== 0) {
    process.stderr.write(status.stderr ?? '')
    return status.status ?? 1
  }
  const changed = (status.stdout ?? '').trim()
  if (changed) {
    console.log('The committed dist/ does not match a clean rebuild of src/.')
    console.log(
      "Run 'pnpm run build' and commit dist/ in the same change as its sources.",
    )
    console.log('')
    console.log('Changed paths:')
    console.log(changed)
    console.log('')
    console.log('Diff of tracked files:')
    spawnSync('git', ['diff', '--ignore-space-at-eol', '--', 'dist'], {
      cwd,
      stdio: 'inherit',
    })
    return 1
  }
  console.log('dist/ matches a clean rebuild.')
  return 0
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Verify committed dist/ directory matches a clean rebuild in check-dist.yml',
  help: 'Usage: node .pulk/scripts/ci/check-dist-diff.mts',
  intents: ['verify committed dist matches rebuild in ci'],
  json: 'none',
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => runCheckDistDiff(), SCRIPT_META)
}

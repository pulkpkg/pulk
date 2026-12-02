#!/usr/bin/env node
/**
 * @file CI runner for `packages/ship/github/workflows/github-code-coverage.yml`:
 *   collects cumulative Pulk coverage, writes `.cache/coverage/ci-plan.json`,
 *   and enforces the coverage gate.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const SCRIPT_META = {
  describe:
    'Run cumulative Pulk CI coverage collection, write ci-plan.json, and enforce coverage gate',
  help: 'Usage: COVERAGE_RUN=<id> node .pulk/scripts/cover/github-code-coverage-steps.mts',
  intents: ['run github code coverage ci step'],
  json: 'none',
  mutates: true,
} as const

export function runGithubCodeCoverageStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runId = env['COVERAGE_RUN']?.trim()
  if (!runId) {
    console.error('COVERAGE_RUN environment variable is required.')
    return 1
  }
  const collect = spawnSync(
    process.execPath,
    [
      '.config/coverage/collect.mts',
      `--run=${runId}`,
      '--suite=all',
      '--',
      'bash',
      '-e',
      '-o',
      'pipefail',
      '-c',
      'pnpm run check && pnpm run test:integration',
    ],
    { cwd, stdio: 'inherit', env },
  )
  if ((collect.status ?? 1) !== 0) {
    return collect.status ?? 1
  }
  const planPath = path.join(cwd, '.cache/coverage/ci-plan.json')
  mkdirSync(path.dirname(planPath), { recursive: true })
  const receipt = `.cache/coverage/linux-x64/${runId}/all/1/receipt.json`
  writeFileSync(
    planPath,
    JSON.stringify({ receipts: [receipt], expected: [`${runId}/all/1`] }),
    'utf8',
  )
  const gate = spawnSync(
    process.execPath,
    ['.config/coverage/gate.mts', '.cache/coverage/ci-plan.json'],
    { cwd, stdio: 'inherit', env },
  )
  return gate.status ?? 1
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
    process.exitCode = runGithubCodeCoverageStep()
  }
}

#!/usr/bin/env node
/**
 * @file CI step runners for `packages/ship/github/workflows/aiah-bot.yml`:
 *   unpacks cached tool tarballs + executes bot checks, downloads check
 *   artifacts, and invokes `scripts/bot/reply.mts` with optional results dir.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const SCRIPT_META = {
  describe:
    'Run aiah-bot.yml CI steps (unpack & run check, download check artifacts, or post reply)',
  help: 'Usage: node scripts/bot/ci-steps.mts <run-check|download-results|reply>',
  intents: ['run aiah bot ci workflow steps'],
  json: 'none',
  mutates: true,
} as const

export function runAiahBotCheckStep(
  outName: string,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runnerTemp = env['RUNNER_TEMP'] ?? '/tmp'
  const workspace = env['GITHUB_WORKSPACE'] ?? cwd
  for (const [tarFile, dest] of [
    [path.join(runnerTemp, 'deps/aiah-bot-pnpm-tool.tar'), runnerTemp],
    [path.join(runnerTemp, 'deps/aiah-bot-node-modules.tar'), '.'],
  ]) {
    const res = spawnSync('tar', ['-xf', tarFile!, '-C', dest!], {
      cwd,
      env,
      stdio: 'inherit',
    })
    if ((res.status ?? 1) !== 0) {
      return res.status ?? 1
    }
  }
  const nextEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: `${path.join(runnerTemp, 'pnpm-tool/node_modules/.bin')}:${env['PATH'] ?? ''}`,
  }
  const res = spawnSync(
    process.execPath,
    [
      path.join(workspace, 'scripts/bot/run-check.mts'),
      '--config',
      path.join(workspace, '.config/aiah-bot.json'),
      '--spec',
      env['CHECK_SPEC_JSON'] ?? '',
      '--head-sha',
      env['AIAH_BOT_HEAD_SHA'] ?? '',
      '--out',
      path.join(runnerTemp, outName),
    ],
    { cwd, env: nextEnv, stdio: 'inherit' },
  )
  return res.status ?? 1
}

export function runAiahBotDownloadResultsStep(
  indices: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runnerTemp = env['RUNNER_TEMP'] ?? '/tmp'
  const runId = env['GITHUB_RUN_ID'] ?? ''
  const baseDir = path.join(runnerTemp, 'check-results')
  mkdirSync(baseDir, { recursive: true })
  for (const idx of indices) {
    spawnSync(
      process.execPath,
      [
        '.pulk/scripts/artifact/download.mts',
        '--name',
        `aiah-bot-check-${idx}-${runId}`,
        '--path',
        path.join(baseDir, idx),
      ],
      { cwd, env, stdio: 'ignore' },
    )
  }
  return 0
}

export function runAiahBotReplyStep(
  failMode: boolean,
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runnerTemp = env['RUNNER_TEMP'] ?? '/tmp'
  const resultsDir = path.join(runnerTemp, 'check-results')
  const argv = ['scripts/bot/reply.mts']
  if (failMode) {
    argv.push('--fail')
  }
  if (existsSync(resultsDir)) {
    argv.push('--results', resultsDir)
  }
  const res = spawnSync(process.execPath, argv, {
    cwd,
    env,
    stdio: 'inherit',
  })
  return res.status ?? 1
}

export function runAiahBotStepsCli(args: readonly string[]): number {
  const mode = args[0]
  if (mode === 'run-check') {
    const idx = process.env['CHECK_INDEX'] ?? '0'
    const outName =
      args[1] === '--followup'
        ? 'check-result-followup.json'
        : `check-result-${idx}.json`
    return runAiahBotCheckStep(outName)
  }
  if (mode === 'download-results') {
    const indices =
      args[1] === '--with-followup'
        ? ['0', '1', '2', '3', '4', 'followup']
        : ['0', '1', '2', '3', '4']
    return runAiahBotDownloadResultsStep(indices)
  }
  if (mode === 'reply') {
    return runAiahBotReplyStep(args.includes('--fail'))
  }
  console.error(SCRIPT_META.help)
  return 1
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
    process.exitCode = runAiahBotStepsCli(argv)
  }
}

import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { collectTestFiles } from './hooks.mts'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

const SETUP_TEST_ROOTS: readonly string[] = Object.freeze([
  'test/scripts/setup',
  'test/.pulk/scripts/setup',
  'test/src/pulk/wizard',
])

export interface RunSetupCoverageOptions {
  readonly args?: readonly string[] | undefined
  readonly dryRun?: boolean | undefined
  readonly json?: boolean | undefined
  readonly spawn?: typeof spawnSync | undefined
}

export function buildSetupCoverageArgv(
  minLines = 99,
  extraArgs: readonly string[] = [],
): string[] {
  const tests = collectTestFiles(SETUP_TEST_ROOTS)
  const forwarded: string[] = []
  for (let i = 0, { length } = extraArgs; i < length; i += 1) {
    const arg = extraArgs[i]!
    if (arg !== '--dry-run' && arg !== '--json') {
      forwarded.push(arg)
    }
  }
  return [
    '--experimental-ffi',
    '--experimental-test-coverage',
    `--test-coverage-lines=${minLines}`,
    '--test-coverage-include=scripts/setup/**',
    '--test-coverage-include=.pulk/scripts/setup/**',
    '--test-coverage-include=src/pulk/wizard/**',
    '--test',
    ...forwarded,
    ...tests,
  ]
}

export function runSetupCoverage(
  minLines = 99,
  options?: RunSetupCoverageOptions | undefined,
): number {
  const args = options?.args ?? []
  const dryRun = options?.dryRun ?? args.includes('--dry-run')
  const json = options?.json ?? args.includes('--json')
  const argv = buildSetupCoverageArgv(minLines, args)
  if (dryRun) {
    const payload = {
      ok: true,
      lane: 'cover:setup',
      dryRun: true,
      command: `node ${argv.join(' ')}`,
    }
    if (json) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log(payload.command)
    }
    return 0
  }
  const spawn = options?.spawn ?? spawnSync
  const result = spawn(process.execPath, argv, {
    cwd: ROOT,
    stdio: json ? ['inherit', 2, 2] : 'inherit',
  })
  const exitCode = result.status ?? 1
  if (json) {
    console.log(
      JSON.stringify(
        { ok: exitCode === 0, lane: 'cover:setup', exitCode },
        null,
        2,
      ),
    )
  }
  return exitCode
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run Node test coverage over Pulk setup and wizard modules with a 99% line threshold',
  help: 'Usage: node scripts/cover/setup.mts [--dry-run] [--json]',
  json: 'native',
  intents: ['run setup coverage', 'check setup wizard coverage'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(
    () => runSetupCoverage(99, { args: process.argv.slice(2) }),
    SCRIPT_META,
  )
}

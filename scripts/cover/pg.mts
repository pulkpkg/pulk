import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { parseLlvmCovTotalLinePct } from './guard.mts'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function resolveCargo(): string {
  const homeCargo = path.join(os.homedir(), '.cargo', 'bin', 'cargo')
  return existsSync(homeCargo) ? homeCargo : 'cargo'
}

export function runPgCoverage(minLines = 99): number {
  const result = spawnSync(
    resolveCargo(),
    [
      'llvm-cov',
      '--manifest-path',
      'packages/guard/pg/Cargo.toml',
      '--summary-only',
    ],
    { cwd: ROOT, encoding: 'utf8' },
  )
  if (result.stdout) {
    process.stdout.write(result.stdout)
  }
  if (result.stderr) {
    process.stderr.write(result.stderr)
  }
  if (result.status !== 0) {
    throw new Error(`cargo llvm-cov exited with status ${result.status ?? 1}`)
  }
  const linePct = parseLlvmCovTotalLinePct(result.stdout)
  if (linePct < minLines) {
    throw new Error(
      `pg line coverage ${linePct}% is below minimum ${minLines}%`,
    )
  }
  return linePct
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run cargo llvm-cov coverage over the Rust pg launcher with a 99% line threshold',
  help: 'Usage: node scripts/cover/pg.mts [--json]',
  json: 'result',
  intents: ['run pg rust coverage', 'check pg llvm-cov coverage'],
  mutates: false,
  replaces: ['cargo llvm-cov'],
  recipes: [
    {
      intent: 'run pg rust llvm-cov coverage report json',
      args: ['--json'],
      mutates: false,
      describe: 'Run cargo llvm-cov over Rust pg launcher with JSON summary',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(() => {
    runPgCoverage()
    return 0
  }, SCRIPT_META)
}

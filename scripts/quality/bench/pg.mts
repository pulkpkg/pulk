import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { isMainModule } from '../../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../../.pulk/scripts/process/main/run.mts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function resolvePgBinary(): string {
  const candidates = [
    path.join(os.homedir(), '.pulk/pg/bin/pg'),
    path.join(ROOT, 'packages/guard/pg/target/aarch64-apple-darwin/release/pg'),
    path.join(ROOT, 'packages/guard/pg/target/release/pg'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  throw new Error('Could not locate release pg binary.')
}

function measure(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  iterations = 20,
) {
  const times: number[] = []
  for (let i = 0; i < iterations; i += 1) {
    const t0 = performance.now()
    execFileSync(command, args, { env, stdio: 'ignore' })
    times.push(performance.now() - t0)
  }
  const sorted = times.toSorted((a, b) => a - b)
  return {
    minMs: Number(sorted[0]!.toFixed(2)),
    medianMs: Number(sorted[Math.floor(iterations / 2)]!.toFixed(2)),
    p95Ms: Number(sorted[Math.floor(iterations * 0.95)]!.toFixed(2)),
  }
}

export function runPgLauncherBench(): void {
  const pg = resolvePgBinary()
  const cleanEnv = {
    HOME: process.env['HOME'],
    PATH: process.env['PATH'],
  }
  // Warm up the background daemon before measuring warm attach.
  execFileSync(pg, ['--', '/usr/bin/true'], {
    env: cleanEnv,
    stdio: 'ignore',
  })

  const baseline = measure('/usr/bin/true', [], cleanEnv)
  const passthrough = measure(pg, ['--', '/usr/bin/true'], {
    ...cleanEnv,
    PULK_GUARD_ACTIVE: '1',
  })
  const warmAttach = measure(pg, ['--', '/usr/bin/true'], cleanEnv)

  console.log('pg binary:', pg)
  console.log('baseline (/usr/bin/true):', baseline)
  console.log('pg passthrough:        ', passthrough)
  console.log('pg warm daemon attach: ', warmAttach)
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Benchmark the Pulk Guard (pg) launcher overhead vs baseline',
  help: 'Usage: node scripts/quality/bench/pg.mts [--json]',
  json: 'result',
  intents: ['benchmark pg launcher', 'bench pulk guard overhead'],
  recipes: [{ args: ['--json'], intent: 'benchmark pulk guard json' }],
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => {
    runPgLauncherBench()
    return 0
  }, SCRIPT_META)
}

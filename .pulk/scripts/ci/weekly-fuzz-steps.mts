#!/usr/bin/env node
/**
 * @file CI runners for `template/base/universal/.github/workflows/cron-weekly-fuzz.yml`:
 *   detects toolchain markers, discovers Rust fuzz targets, installs cargo-fuzz,
 *   resolves JS/Bun fuzz runtime, runs JS/Go/C++ fuzz legs, and files crash issues.
 */

import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

function hasJsFuzzHarness(dir: string): boolean {
  if (!existsSync(dir)) return false
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (hasJsFuzzHarness(full)) return true
    } else if (entry.name.includes('.fuzz.')) {
      return true
    }
  }
  return false
}

export function runDetectMarkers(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const hasRust = existsSync(path.join(cwd, 'fuzz/Cargo.toml'))
  const hasJs = hasJsFuzzHarness(path.join(cwd, 'test'))
  const hasGo = existsSync(path.join(cwd, 'go.mod'))
  const hasCpp = existsSync(path.join(cwd, '.clang-tidy')) || existsSync(path.join(cwd, 'CMakeLists.txt'))
  const lines = `hasRust=${hasRust}\nhasJs=${hasJs}\nhasGo=${hasGo}\nhasCpp=${hasCpp}\n`
  if (env['GITHUB_OUTPUT']) appendFileSync(env['GITHUB_OUTPUT'], lines, 'utf8')
  return 0
}

export function runReadRustTargets(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const text = readFileSync(path.join(cwd, 'fuzz/Cargo.toml'), 'utf8')
  const names = new Set<string>()
  for (const match of text.matchAll(/\[\[bin\]\][^[]*?name\s*=\s*"([^"]+)"/gsu)) {
    if (match[1]) names.add(match[1])
  }
  if (names.size === 0) {
    console.error('no [[bin]] targets found in fuzz/Cargo.toml')
    return 1
  }
  const encoded = JSON.stringify([...names].sort())
  if (env['GITHUB_OUTPUT']) appendFileSync(env['GITHUB_OUTPUT'], `targets=${encoded}\n`, 'utf8')
  console.log(`Discovered rust targets: ${encoded}`)
  return 0
}

export function runInstallCargoFuzz(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const shared = '.github/actions/pulk/_shared'
  const toolsFile = '.github/actions/pulk/setup/external-tools.generated.json'
  const platformKey = spawnSync(process.execPath, [`${shared}/platform-key.mjs`], { cwd, env, encoding: 'utf8' }).stdout.trim()
  const resolved = spawnSync(
    process.execPath,
    [`${shared}/resolve-external-tool-asset.generated.mjs`, '--tool', 'cargo-fuzz', '--tools-file', toolsFile, '--platform-key', platformKey],
    { cwd, env, encoding: 'utf8' },
  )
  if ((resolved.status ?? 1) !== 0) {
    if (resolved.status !== 42) return resolved.status ?? 1
    console.log(`cargo-fuzz has no verified ${platformKey} asset; building from source.`)
    return spawnSync('cargo', ['install', 'cargo-fuzz', '--locked', '--version', env['CARGO_FUZZ_VERSION'] ?? '0.13.2'], { cwd, env, stdio: 'inherit' }).status ?? 1
  }
  const plan = JSON.parse(resolved.stdout) as { asset: string; integrity: string; src?: string; date?: string }
  const dest = path.join(env['HOME'] ?? os.homedir(), '.cargo', 'bin')
  mkdirSync(dest, { recursive: true })
  const args = [`${shared}/install-tool.mjs`, plan.asset, plan.integrity, dest]
  if (plan.src) args.push('--src', plan.src)
  if (plan.date) args.push('--date', plan.date)
  const inst = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' })
  if ((inst.status ?? 1) !== 0) return inst.status ?? 1
  if (env['GITHUB_PATH']) appendFileSync(env['GITHUB_PATH'], `${dest}\n`, 'utf8')
  return 0
}

export function runResolveJsRuntime(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const configPath = path.join(cwd, '.config/repo/pulk.json')
  const config = existsSync(configPath) ? (JSON.parse(readFileSync(configPath, 'utf8')) as { cover?: { runner?: string } }) : {}
  const runner = config.cover?.runner === 'bun' ? 'bun' : 'vitest'
  let version = ''
  if (runner === 'bun') {
    const tools = JSON.parse(readFileSync(path.join(cwd, '.config/repo/external-tools.json'), 'utf8')) as { tools?: { bun?: { version?: string } } }
    version = tools.tools?.bun?.version ?? ''
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) {
      throw new Error('Bun fuzz runtime requires an exact pin in .config/repo/external-tools.json')
    }
  }
  if (env['GITHUB_OUTPUT']) appendFileSync(env['GITHUB_OUTPUT'], `runner=${runner}\nbun-version=${version}\n`, 'utf8')
  return 0
}

export async function runSetupBunRuntime(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { ensureTool } = await import('../external-tools/manager.mts')
  const result = await ensureTool('bun')
  if (!result.available || !result.binPath) {
    throw new Error(`Bun fuzz runtime installation failed: ${result.error ?? 'no executable returned'}`)
  }
  if (env['GITHUB_PATH']) appendFileSync(env['GITHUB_PATH'], `${path.dirname(result.binPath)}\n`, 'utf8')
  return 0
}

export function runJsFuzzCampaign(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8')) as { scripts?: Record<string, string> }
  if (!pkg.scripts?.['test:fuzz']) {
    console.log('No test:fuzz script — no vitiate lane in this repo; the vitest harnesses above are the whole JS tier.')
    return 0
  }
  return spawnSync('pnpm', ['run', 'test:fuzz'], { cwd, env, stdio: 'inherit' }).status ?? 1
}

export function runPrepareGoDeps(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const dl = spawnSync('go', ['mod', 'download', 'all'], { cwd, env, stdio: 'inherit' })
  if ((dl.status ?? 1) !== 0) return dl.status ?? 1
  const list = spawnSync('go', ['list', './...'], { cwd, env, encoding: 'utf8' })
  if ((list.status ?? 1) !== 0) return list.status ?? 1
  const outFile = path.join(env['RUNNER_TEMP'] ?? os.tmpdir(), 'pulk-go-fuzz-packages.txt')
  writeFileSync(outFile, list.stdout, 'utf8')
  if (env['GITHUB_ENV']) appendFileSync(env['GITHUB_ENV'], `GO_FUZZ_PACKAGES=${outFile}\n`, 'utf8')
  return 0
}

export function runGoFuzzFunctions(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const listFile = env['GO_FUZZ_PACKAGES'] ?? ''
  const packages = readFileSync(listFile, 'utf8').split('\n').map(l => l.trim()).filter(Boolean)
  for (const pkg of packages) {
    const listed = spawnSync('go', ['test', '-list', '^Fuzz', pkg], { cwd, env, encoding: 'utf8' })
    if ((listed.status ?? 1) !== 0) return listed.status ?? 1
    for (const fn of listed.stdout.split('\n').map(l => l.trim())) {
      if (/^Fuzz\S*$/u.test(fn)) {
        const res = spawnSync('go', ['test', '-run', '^$', `-fuzz=^${fn}$`, '-fuzztime=600s', pkg], { cwd, env, stdio: 'inherit' })
        if ((res.status ?? 1) !== 0) return res.status ?? 1
      }
    }
  }
  return 0
}

export function runCppFuzz(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const fuzzDir = path.join(cwd, 'fuzz')
  if (!existsSync(fuzzDir)) return 0
  for (const entry of readdirSync(fuzzDir).filter(f => f.endsWith('.cpp')).sort()) {
    const src = path.join('fuzz', entry)
    const bin = path.join(os.tmpdir(), entry.replace(/\.cpp$/u, ''))
    const comp = spawnSync('clang++', ['-std=c++17', '-g', '-fsanitize=fuzzer,address', src, '-o', bin], { cwd, env, stdio: 'inherit' })
    if ((comp.status ?? 1) !== 0) return comp.status ?? 1
    const run = spawnSync(bin, ['-max_total_time=600'], { cwd, env, stdio: 'inherit' })
    if ((run.status ?? 1) !== 0) return run.status ?? 1
  }
  return 0
}

export function runReportCrashes(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const runUrl = env['RUN_URL'] ?? ''
  const sha = env['COMMIT_SHA'] ?? ''
  for (const leg of ['rust', 'js', 'go', 'cpp']) {
    if (env[`RESULT_${leg.toUpperCase()}`] === 'failure') {
      const res = spawnSync(
        process.execPath,
        ['.pulk/scripts/fuzz/report-crash.mts', '--leg', `fuzz-${leg}`, '--run-url', runUrl, '--sha', sha],
        { cwd, env, stdio: 'inherit' },
      )
      if ((res.status ?? 1) !== 0) return res.status ?? 1
    }
  }
  return 0
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  const mode = args[0]
  if (mode === 'detect-markers') return runDetectMarkers()
  if (mode === 'read-rust-targets') return runReadRustTargets()
  if (mode === 'install-cargo-fuzz') return runInstallCargoFuzz()
  if (mode === 'resolve-js-runtime') return runResolveJsRuntime()
  if (mode === 'setup-bun-runtime') return runSetupBunRuntime()
  if (mode === 'run-js-campaign') return runJsFuzzCampaign()
  if (mode === 'prepare-go-deps') return runPrepareGoDeps()
  if (mode === 'run-go-fuzz') return runGoFuzzFunctions()
  if (mode === 'run-cpp-fuzz') return runCppFuzz()
  if (mode === 'report-crashes') return runReportCrashes()
  console.error('Usage: node .pulk/scripts/ci/weekly-fuzz-steps.mts <detect-markers|read-rust-targets|install-cargo-fuzz|resolve-js-runtime|setup-bun-runtime|run-js-campaign|prepare-go-deps|run-go-fuzz|run-cpp-fuzz|report-crashes>')
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run cron-weekly-fuzz.yml CI discovery, setup, campaign, and crash-reporting steps',
  help: 'Usage: node .pulk/scripts/ci/weekly-fuzz-steps.mts <detect-markers|read-rust-targets|install-cargo-fuzz|resolve-js-runtime|setup-bun-runtime|run-js-campaign|prepare-go-deps|run-go-fuzz|run-cpp-fuzz|report-crashes>',
  intents: ['run weekly fuzz ci workflow steps'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

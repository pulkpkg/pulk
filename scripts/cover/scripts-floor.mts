#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate across all `scripts/**` automation modules
 *   using native Node test coverage (excluding Vitest-only test files).
 */

import { spawnSync } from 'node:child_process'
import { globSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { REPO_ROOT } from '../../.pulk/scripts/paths.mts'
import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { MIN_COVERAGE_PCT, parseAllFilesLineCoverage } from './badges.mts'

const VITEST_IMPORT_RE = /^\s*import\b[^\n]*\bfrom\s*['"]vitest['"]/mu

export function collectScriptsNodeTests(rootDir = REPO_ROOT): string[] {
  const candidates = globSync('test/scripts/**/*.test.mts', { cwd: rootDir })
    .map(p => p.replaceAll('\\', '/'))
    .toSorted()
  const nodeTests: string[] = []
  for (let i = 0, { length } = candidates; i < length; i += 1) {
    const rel = candidates[i]!
    const source = readFileSync(path.join(rootDir, rel), 'utf8')
    if (!VITEST_IMPORT_RE.test(source)) {
      nodeTests.push(rel)
    }
  }
  return nodeTests
}

export function runScriptsFloorCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const tests = collectScriptsNodeTests(rootDir)
  const argv = [
    'scripts/testing/with-test-tools.mts',
    '--experimental-test-coverage',
    `--test-coverage-lines=${MIN_COVERAGE_PCT}`,
    '--test-coverage-include=scripts/**',
    '--test',
    ...tests,
  ]
  if (dryRun) {
    const payload = {
      ok: true,
      scope: 'scripts/**',
      minCoveragePct: MIN_COVERAGE_PCT,
      testCount: tests.length,
      dryRun: true,
    }
    if (json) {
      console.log(JSON.stringify(payload, null, 2))
    } else {
      console.log(
        `cover:scripts:floor [dry-run]: ${tests.length} test file(s), floor ${MIN_COVERAGE_PCT}%`,
      )
    }
    return 0
  }
  const res = spawnSync(process.execPath, argv, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`
  const pct = parseAllFilesLineCoverage(combined)
  const ok = res.status === 0 && pct !== undefined && pct >= MIN_COVERAGE_PCT
  if (json) {
    console.log(
      JSON.stringify(
        {
          ok,
          scope: 'scripts/**',
          minCoveragePct: MIN_COVERAGE_PCT,
          pct: pct ?? 0,
          testCount: tests.length,
          exitCode: res.status ?? 1,
        },
        null,
        2,
      ),
    )
  } else {
    if (res.stdout) {
      process.stdout.write(res.stdout)
    }
    if (res.stderr) {
      process.stderr.write(res.stderr)
    }
  }
  return ok ? 0 : 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run native Node 99% line coverage floor check across all scripts/** automation modules',
  help: 'Usage: node scripts/cover/scripts-floor.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: [
    'check scripts 99 percent line coverage floor',
    'audit scripts automation coverage',
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runScriptsFloorCli, SCRIPT_META)
}

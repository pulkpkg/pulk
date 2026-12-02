import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export function parseLlvmCovTotalLinePct(report: string): number {
  const match = report.match(
    /^TOTAL\s+\d+\s+\d+\s+[0-9.]+%\s+\d+\s+\d+\s+[0-9.]+%\s+\d+\s+\d+\s+([0-9.]+)%/mu,
  )
  if (!match) {
    throw new Error('Could not parse TOTAL line coverage from llvm-cov report.')
  }
  return Number(match[1])
}

export function findExecutableBinaries(dir: string): string[] {
  const results: string[] = []
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (
        entry.isFile() &&
        (entry.name === 'pulk-guard' || entry.name.startsWith('pulk_guard-')) &&
        !entry.name.endsWith('.d') &&
        !entry.name.endsWith('.rmeta') &&
        (statSync(full).mode & 0o111) !== 0
      ) {
        results.push(full)
      }
    }
  }
  return results.toSorted()
}

export function runGuardCoverage(minLines = 99): {
  jsPassed: boolean
  rustLinePct: number
} {
  const js = spawnSync(
    process.execPath,
    [
      '--experimental-test-coverage',
      `--test-coverage-lines=${minLines}`,
      '--test-coverage-include=packages/guard/shims.mts',
      '--test-coverage-include=packages/guard/action/setup.mts',
      '--test',
      'test/pulk/pg/shims.test.mts',
      'test/pulk/pg/action-setup.test.mts',
    ],
    { cwd: ROOT, stdio: 'inherit' },
  )
  if (js.status !== 0) {
    throw new Error(`guard JS coverage failed (exit ${js.status ?? 1}).`)
  }

  const cargo =
    process.env['CARGO'] || path.join(os.homedir(), '.cargo/bin/cargo')
  const rustc =
    process.env['RUSTC'] || path.join(os.homedir(), '.cargo/bin/rustc')
  const sysroot = spawnSync(rustc, ['--print', 'sysroot'], {
    cwd: path.join(ROOT, 'packages/guard'),
    encoding: 'utf8',
  })
  if (sysroot.status !== 0) {
    throw new Error('Could not resolve rustc sysroot for llvm-cov.')
  }
  const hostLine = spawnSync(rustc, ['-vV'], {
    cwd: path.join(ROOT, 'packages/guard'),
    encoding: 'utf8',
  })
    .stdout.match(/^host:\s*(.+)$/mu)?.[1]
    ?.trim()
  if (!hostLine) {
    throw new Error('Could not resolve rustc host triple for llvm-cov.')
  }
  const llvmBin = path.join(
    sysroot.stdout.trim(),
    'lib/rustlib',
    hostLine,
    'bin',
  )
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'pg-cover-'))
  try {
    const targetDir = path.join(tmpDir, 'target')
    const profPattern = path.join(tmpDir, 'cov-%p-%m.profraw')
    const testRun = spawnSync(cargo, ['test', '--target-dir', targetDir], {
      cwd: path.join(ROOT, 'packages/guard'),
      env: {
        ...process.env,
        LLVM_PROFILE_FILE: profPattern,
        RUSTFLAGS: '-C instrument-coverage',
      },
      stdio: 'inherit',
    })
    if (testRun.status !== 0) {
      throw new Error(`guard Rust tests failed (exit ${testRun.status ?? 1}).`)
    }
    const profraws = readdirSync(tmpDir)
      .filter(name => name.endsWith('.profraw'))
      .map(name => path.join(tmpDir, name))
    const profdata = path.join(tmpDir, 'merged.profdata')
    const merge = spawnSync(
      path.join(llvmBin, 'llvm-profdata'),
      ['merge', '-sparse', ...profraws, '-o', profdata],
      { stdio: 'inherit' },
    )
    if (merge.status !== 0) {
      throw new Error('llvm-profdata merge failed.')
    }
    const objects = findExecutableBinaries(
      path.join(targetDir, 'debug'),
    ).flatMap(bin => ['--object', bin])
    const report = spawnSync(
      path.join(llvmBin, 'llvm-cov'),
      [
        'report',
        `--instr-profile=${profdata}`,
        '--ignore-filename-regex=/.cargo/|/rustc/|/target/',
        ...objects,
      ],
      { encoding: 'utf8' },
    )
    if (report.status !== 0) {
      throw new Error(`llvm-cov report failed: ${report.stderr}`)
    }
    process.stdout.write(report.stdout)
    const rustLinePct = parseLlvmCovTotalLinePct(report.stdout)
    if (rustLinePct < minLines) {
      throw new Error(
        `guard Rust line coverage ${rustLinePct}% is below ${minLines}%.`,
      )
    }
    return { jsPassed: true, rustLinePct }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run JS and Rust llvm-cov coverage over packages/guard with a 99% line threshold',
  help: 'Usage: node scripts/cover/guard.mts [--json]',
  json: 'result',
  intents: ['run pulk-guard coverage', 'check pulk guard coverage'],
  mutates: false,
  recipes: [
    {
      intent: 'run pulk-guard coverage report json',
      args: ['--json'],
      mutates: false,
      describe: 'Run packages/guard JS and Rust coverage with JSON summary',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(() => {
    runGuardCoverage()
    return 0
  }, SCRIPT_META)
}

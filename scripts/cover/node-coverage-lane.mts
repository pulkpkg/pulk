/**
 * @file Shared runner for focused `node --experimental-test-coverage` lanes
 *   so every `cover:*` package.json script is a typed, cataloged `.mts` CLI.
 */

import { spawnSync } from 'node:child_process'
import { globSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
)

export interface NodeCoverageLaneSpec {
  readonly name: string
  readonly lineThreshold: number
  readonly includes: readonly string[]
  readonly testPatterns: readonly string[]
  readonly conditions?: readonly string[]
  readonly withTestTools?: boolean
}

function expandTestTargets(
  rootDir: string,
  patterns: readonly string[],
): string[] {
  const expanded: string[] = []
  for (const pattern of patterns) {
    if (/[*?[{]/u.test(pattern)) {
      const matches = globSync(pattern, { cwd: rootDir })
        .map(p => p.replaceAll('\\', '/'))
        .toSorted()
      if (matches.length > 0) {
        expanded.push(...matches)
      } else {
        expanded.push(pattern)
      }
    } else {
      expanded.push(pattern)
    }
  }
  return expanded
}

export function buildCoverageLaneArgv(
  spec: NodeCoverageLaneSpec,
  extraArgs: readonly string[] = [],
  rootDir = REPO_ROOT,
): string[] {
  const argv: string[] = []
  if (spec.withTestTools) {
    argv.push('scripts/testing/with-test-tools.mts')
  }
  for (const cond of spec.conditions ?? []) {
    argv.push(`--conditions=${cond}`)
  }
  argv.push(
    '--experimental-test-coverage',
    `--test-coverage-lines=${spec.lineThreshold}`,
  )
  for (const inc of spec.includes) {
    argv.push(`--test-coverage-include=${inc}`)
  }
  const forwarded: string[] = []
  for (let i = 0, { length } = extraArgs; i < length; i += 1) {
    const arg = extraArgs[i]!
    if (arg !== '--dry-run' && arg !== '--json') {
      forwarded.push(arg)
    }
  }
  argv.push(
    '--test',
    ...forwarded,
    ...expandTestTargets(rootDir, spec.testPatterns),
  )
  return argv
}

export function runNodeCoverageLaneCli(
  spec: NodeCoverageLaneSpec,
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const dryRun = args.includes('--dry-run')
  const json = args.includes('--json')
  const argv = buildCoverageLaneArgv(spec, args, rootDir)
  if (dryRun) {
    const payload = {
      ok: true,
      lane: spec.name,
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
  const res = spawnSync(process.execPath, argv, {
    cwd: rootDir,
    stdio: json ? ['inherit', 2, 2] : 'inherit',
  })
  const exitCode = res.status ?? 1
  if (json) {
    console.log(
      JSON.stringify(
        { ok: exitCode === 0, lane: spec.name, exitCode },
        null,
        2,
      ),
    )
  }
  return exitCode
}

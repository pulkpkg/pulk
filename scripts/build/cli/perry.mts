#!/usr/bin/env node
/**
 * @file Build a standalone native `pulk` binary using `perry`.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { REPO_ROOT } from '../../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../../.pulk/scripts/process/main/run.mts'
import { getScriptArgs } from '../../../.pulk/scripts/process/script-output.mts'

function resolveFlag(args: readonly string[], name: string): string | undefined {
  const prefix = `${name}=`
  for (let i = 0, { length } = args; i < length; i += 1) {
    const arg = args[i]!
    if (arg === name) {
      return args[i + 1]
    }
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length)
    }
  }
  return undefined
}

export function buildPerryBinary(args: readonly string[] = []): number {
  const entryArg = resolveFlag(args, '--entry')
  const out = resolveFlag(args, '--out') ?? '.cache/pulk/bin/pulk'
  const target = resolveFlag(args, '--target')
  const libc = resolveFlag(args, '--libc')
  const march = resolveFlag(args, '--march') ?? 'generic'
  const localPerry = path.join(
    REPO_ROOT,
    'node_modules/.bin',
    process.platform === 'win32' ? 'perry.cmd' : 'perry',
  )
  const perryBin =
    resolveFlag(args, '--perry') ??
    process.env['PERRY_BIN'] ??
    (existsSync(localPerry) ? localPerry : 'perry')

  mkdirSync(path.dirname(path.resolve(REPO_ROOT, out)), { recursive: true })

  let entry = entryArg ?? 'bin/pulk.mts'
  if (entryArg === undefined) {
    const wrapperRel = '.cache/pulk/perry-entry.mts'
    const wrapperAbs = path.resolve(REPO_ROOT, wrapperRel)
    mkdirSync(path.dirname(wrapperAbs), { recursive: true })
    writeFileSync(
      wrapperAbs,
      [
        "import { main } from '../../src/pulk/cli.mts'",
        "import { registerPerryRuntime } from '../../src/pulk/runtime/perry.mts'",
        'registerPerryRuntime()',
        'void (async () => {',
        '  try {',
        '    await main()',
        '  } catch (error) {',
        '    console.error(`Pulk: ${error instanceof Error ? error.message : String(error)}`)',
        '    process.exitCode = 1',
        '  }',
        '})()',
        '',
      ].join('\n'),
      'utf8',
    )
    entry = wrapperRel
  }

  const cmdArgs = ['compile', '--march', march]
  if (target) {
    cmdArgs.push('--target', target)
  }
  if (libc) {
    cmdArgs.push('--libc', libc)
  }
  cmdArgs.push(entry, '-o', out)

  const env = { ...process.env, PERRY_NO_TELEMETRY: '1' }
  const res = spawnSync(perryBin, cmdArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  })
  return res.status ?? 1
}

function main(): void {
  process.exitCode = buildPerryBinary(getScriptArgs())
}

const SCRIPT_META: ScriptMeta = {
  describe: 'Build a standalone native pulk binary using perry',
  help: 'Usage: node scripts/build/cli/perry.mts [--entry <path>] [--out <path>] [--target <target>] [--libc <libc>] [--march <march>] [--perry <bin>]',
  intents: ['build native pulk binary with perry'],
  json: 'none',
  mutates: true,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

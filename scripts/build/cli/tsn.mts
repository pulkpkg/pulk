#!/usr/bin/env node
/**
 * @file Build a standalone native `pulk` binary using `tsn`.
 */

import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { REPO_ROOT } from '../../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../../.pulk/scripts/process/main/run.mts'
import {
  getScriptArgs,
  getScriptLogger,
} from '../../../.pulk/scripts/process/script-output.mts'

const logger = getScriptLogger()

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

function resolveMacOsSdkRoot(): string | undefined {
  if (process.platform !== 'darwin') {
    return undefined
  }
  const res = spawnSync('xcrun', ['--show-sdk-path'], { encoding: 'utf8' })
  if (res.status !== 0) {
    return undefined
  }
  const sdk = res.stdout.trim()
  return sdk || undefined
}

export function buildTsnBinary(args: readonly string[] = []): number {
  const entryArg = resolveFlag(args, '--entry')
  const out = resolveFlag(args, '--out') ?? '.cache/pulk/bin/pulk'
  const tsnBin = resolveFlag(args, '--tsn') ?? process.env['TSN_BIN'] ?? 'tsn'

  mkdirSync(path.dirname(path.resolve(REPO_ROOT, out)), { recursive: true })

  let entry = entryArg ?? 'bin/pulk.mts'
  if (entryArg === undefined) {
    const wrapperRel = '.cache/pulk/tsn-entry.mts'
    const wrapperAbs = path.resolve(REPO_ROOT, wrapperRel)
    mkdirSync(path.dirname(wrapperAbs), { recursive: true })
    writeFileSync(
      wrapperAbs,
      [
        "import { main } from '../../src/pulk/cli.mts'",
        "import { registerTsnRuntime } from '../../src/pulk/runtime/tsn.mts'",
        'registerTsnRuntime()',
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

  const cmdArgs = ['build', '--release', '--strip']
  const env = { ...process.env }
  if (process.platform === 'darwin') {
    const sdk = resolveMacOsSdkRoot()
    if (!sdk) {
      logger.fail(
        'Missing macOS SDK (xcrun --show-sdk-path failed). Run `xcode-select --install`.',
      )
      return 1
    }
    env['CC'] = '/usr/bin/clang'
    env['PATH'] = `/usr/bin:${env['PATH'] ?? ''}`
    env['SDKROOT'] = sdk
    cmdArgs.push('--cc-flag', `-L${sdk}/usr/lib`)
  }
  cmdArgs.push(entry, '-o', out)

  const res = spawnSync(tsnBin, cmdArgs, {
    cwd: REPO_ROOT,
    env,
    stdio: 'inherit',
  })
  return res.status ?? 1
}

function main(): void {
  process.exitCode = buildTsnBinary(getScriptArgs())
}

const SCRIPT_META: ScriptMeta = {
  describe: 'Build a standalone native pulk binary using tsn',
  help: 'Usage: node scripts/build/cli/tsn.mts [--entry <path>] [--out <path>] [--tsn <bin>]',
  intents: ['build native pulk binary with tsn'],
  json: 'none',
  mutates: true,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

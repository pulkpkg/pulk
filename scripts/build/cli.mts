#!/usr/bin/env node
/**
 * @file Build a standalone native `pulk` binary, favoring `tsn` on supported
 *   platforms and falling back to `perry` for the remaining platform tails.
 */

import process from 'node:process'

import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'
import {
  getScriptArgs,
  getScriptLogger,
} from '../../.pulk/scripts/process/script-output.mts'
import { buildPerryBinary } from './cli/perry.mts'
import { buildTsnBinary } from './cli/tsn.mts'

export type CliCompiler = 'tsn' | 'perry'

export const CLI_COMPILER_BY_PLATFORM: Readonly<Record<string, CliCompiler>> =
  {
    'darwin-arm64': 'tsn',
    'darwin-x64': 'perry',
    'linux-arm64': 'tsn',
    'linux-arm64-musl': 'perry',
    'linux-x64': 'tsn',
    'linux-x64-musl': 'perry',
    'win32-arm64': 'perry',
    'win32-x64': 'perry',
  }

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

function stripFlag(args: readonly string[], name: string): string[] {
  const prefix = `${name}=`
  const out: string[] = []
  for (let i = 0, { length } = args; i < length; i += 1) {
    const arg = args[i]!
    if (arg === name) {
      i += 1
      continue
    }
    if (arg.startsWith(prefix)) {
      continue
    }
    out.push(arg)
  }
  return out
}

export function detectHostPlatformTail(): string {
  const { arch, platform } = process
  if (platform === 'linux') {
    const report = process.report?.getReport() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined
    const isMusl = !report?.header?.glibcVersionRuntime
    return isMusl ? `linux-${arch}-musl` : `linux-${arch}`
  }
  return `${platform}-${arch}`
}

export function selectCliCompiler(platformTail: string): CliCompiler {
  const compiler = CLI_COMPILER_BY_PLATFORM[platformTail]
  if (!compiler) {
    throw new Error(`Unsupported CLI platform tail: ${platformTail}`)
  }
  return compiler
}

export function buildCliBinary(args: readonly string[] = []): number {
  const platformTail =
    resolveFlag(args, '--platform') ?? detectHostPlatformTail()
  const compilerOverride = resolveFlag(args, '--compiler')
  let compiler: CliCompiler
  if (compilerOverride === 'tsn' || compilerOverride === 'perry') {
    compiler = compilerOverride
  } else if (compilerOverride !== undefined) {
    logger.fail(
      `--compiler must be 'tsn' or 'perry' (saw ${compilerOverride}).`,
    )
    return 1
  } else {
    compiler = selectCliCompiler(platformTail)
  }

  const forwarded = stripFlag(stripFlag(args, '--platform'), '--compiler')
  return compiler === 'tsn'
    ? buildTsnBinary(forwarded)
    : buildPerryBinary(forwarded)
}

function main(): void {
  process.exitCode = buildCliBinary(getScriptArgs())
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'Build a standalone native pulk binary (tsn where supported, perry otherwise)',
  help: 'Usage: node scripts/build/cli.mts [--platform <tail>] [--compiler tsn|perry] [...compiler flags]',
  intents: ['build native pulk binary'],
  json: 'none',
  mutates: true,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

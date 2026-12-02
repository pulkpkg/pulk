#!/usr/bin/env node
/**
 * @file Execute a command in a clean environment: unsets proxy and pulk-guard
 *   env vars, strips `~/.vowen/*`, `~/.pulk/_pulk/bin`, and `~/.pulk/pg/shims`
 *   from `PATH`, and prepends `~/.pulk/_pulk/rack/pnpm` and `~/.cargo/bin`.
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'

export const UNSET_ENV_KEYS = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'NODE_USE_ENV_PROXY',
  'PULK_PURL_GUARD_ACTIVE',
  'PULK_PURL_GUARD_URL',
  'PULK_GUARD_ACTIVE',
] as const

const STRIP_PATH_RE =
  /(?:^|[/\\])(?:\.vowen(?:[/\\]|$)|\.pulk[/\\]_pulk[/\\]bin(?:[/\\]|$)|\.pulk[/\\]pg[/\\]shims(?:[/\\]|$))/u

export interface CleanEnvResult {
  readonly env: NodeJS.ProcessEnv
  readonly unsetKeys: string[]
  readonly strippedPathEntries: string[]
  readonly prependedPathEntries: string[]
}

const UNSET_ENV_SET: ReadonlySet<string> = new Set(UNSET_ENV_KEYS)

export function buildCleanEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: {
    readonly homeDir?: string
    readonly checkExists?: (p: string) => boolean
    readonly pathSep?: string
  } = {},
): CleanEnvResult {
  const homeDir = options.homeDir ?? os.homedir()
  const checkExists = options.checkExists ?? existsSync
  const pathSep = options.pathSep ?? path.delimiter
  const env: NodeJS.ProcessEnv = {}
  const unsetKeys: string[] = []
  for (const [key, value] of Object.entries(baseEnv)) {
    if (UNSET_ENV_SET.has(key)) {
      unsetKeys.push(key)
    } else if (value !== undefined) {
      env[key] = value
    }
  }

  const rawPath = env['PATH'] ?? ''
  const parts = rawPath.split(pathSep).filter(Boolean)
  const kept: string[] = []
  const strippedPathEntries: string[] = []
  for (const entry of parts) {
    if (STRIP_PATH_RE.test(entry)) {
      strippedPathEntries.push(entry)
    } else {
      kept.push(entry)
    }
  }

  const preferred = [
    path.join(homeDir, '.pulk', '_pulk', 'rack', 'pnpm'),
    path.join(homeDir, '.cargo', 'bin'),
  ]
  const prependedPathEntries: string[] = []
  const keptSet = new Set(kept)
  for (const dir of preferred) {
    if (checkExists(dir)) {
      prependedPathEntries.push(dir)
      keptSet.delete(dir)
    }
  }
  const finalParts = [
    ...prependedPathEntries,
    ...kept.filter(entry => keptSet.has(entry)),
  ]
  env['PATH'] = finalParts.join(pathSep)
  return {
    env,
    unsetKeys,
    strippedPathEntries,
    prependedPathEntries,
  }
}

export function runCleanExec(
  argv: readonly string[] = process.argv.slice(2),
  options: {
    readonly baseEnv?: NodeJS.ProcessEnv
    readonly homeDir?: string
    readonly spawnFn?: typeof spawnSync
  } = {},
): number {
  let dryRun = false
  let json = false
  let cmdIndex = -1
  for (let i = 0, { length } = argv; i < length; i += 1) {
    const arg = argv[i]!
    if (arg === '--') {
      cmdIndex = i + 1
      break
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    cmdIndex = i
    break
  }

  const cmd = cmdIndex >= 0 ? argv[cmdIndex] : undefined
  const cmdArgs = cmdIndex >= 0 ? argv.slice(cmdIndex + 1) : []
  const clean = buildCleanEnv(options.baseEnv ?? process.env, {
    homeDir: options.homeDir,
  })

  if (dryRun) {
    const payload = {
      ok: true,
      dryRun: true,
      ...(cmd ? { command: cmd, args: cmdArgs } : {}),
      unsetKeys: clean.unsetKeys,
      strippedPathEntries: clean.strippedPathEntries,
      prependedPathEntries: clean.prependedPathEntries,
      path: clean.env['PATH'] ?? '',
    }
    if (json) {
      console.log(JSON.stringify(payload))
    } else {
      console.log(
        `DRY RUN: clean-exec${cmd ? ` ${[cmd, ...cmdArgs].join(' ')}` : ''} (unset ${clean.unsetKeys.length} var(s), stripped ${clean.strippedPathEntries.length} PATH entry(ies))`,
      )
    }
    return 0
  }

  if (!cmd) {
    if (json) {
      console.log(
        JSON.stringify({ ok: false, error: 'Missing command to execute' }),
      )
    } else {
      console.error(scriptMeta.help)
    }
    return 1
  }

  const spawnFn = options.spawnFn ?? spawnSync
  const res = spawnFn(cmd, [...cmdArgs], {
    env: clean.env,
    stdio: 'inherit',
  })
  if (res.error) {
    console.error(`clean-exec: failed to spawn ${cmd}: ${res.error.message}`)
  }
  return res.status ?? 1
}

export const scriptMeta: ScriptMeta = {
  describe:
    'Run a command with proxy/guard env vars unset and clean PATH (no vowen/pg shims)',
  help: 'Usage: node scripts/env/clean-exec.mts [--dry-run] [--json] [--] <command> [args...]',
  json: 'native',
  mutates: false,
  intents: [
    'run command in clean environment without proxy or shims',
    'exec command with clean path and unset proxy env',
    'clean env exec',
  ],
  replaces: [
    'env -u HTTP_PROXY*',
    'env -u HTTPS_PROXY*',
    'env -u PULK_PURL_GUARD_ACTIVE*',
  ],
  recipes: [
    {
      intent: 'inspect clean environment variables and path',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe:
        'Preview sanitized PATH and unset proxy/guard variables without running a command',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(argv => runCleanExec(argv), scriptMeta)
}

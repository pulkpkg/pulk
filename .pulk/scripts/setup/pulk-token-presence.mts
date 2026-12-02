import process from 'node:process'

import { safeProcessEnv } from '../process/safe-env.mts'
import { spawn } from '../process/child-process.mts'

import { isPulkTokenValue } from '../auth/one-password.mts'
import { resolvePulkApiToken } from '../auth/socket/token.mts'
import { probeApiTokenResolution } from './security/lib/api-token.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

const SCRIPT_META: ScriptMeta = {
  describe:
    'Check inherited Pulk credentials or launch a command with the selected credential.',
  help: 'Usage: pulk-token-presence.generated.mjs [--json | --exec command [arguments...] | --exec-optional command [arguments...]]\nStatus: 0 inherited; 3 not inherited; 2 unavailable. Status and --exec-optional do not read credential stores.',
  intents: [
    'setup pulk token presence',
    'check inherited pulk credentials or launch a command with the selected credential',
  ],
  json: 'native',
  mutates: true,
}

const NO_CHILD_SIGNAL: NodeJS.Signals | null = null

export type PulkCredentialSpawn = (
  command: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv
    stdio: 'inherit'
    throws: false
  },
) => ReturnType<typeof spawn>

async function launchPulkChild(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  launch: PulkCredentialSpawn,
): Promise<{ code: number; signal: NodeJS.Signals | null }> {
  if (!command) {
    return { code: 2, signal: NO_CHILD_SIGNAL }
  }
  const child = launch(command, args, {
    env,
    stdio: 'inherit',
    throws: false,
  })
  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const listeners = signals.map(signal => {
    function forwardSignal() {
      child.process.kill(signal)
    }
    process.on(signal, forwardSignal)
    return { __proto__: null, signal, forwardSignal }
  })
  try {
    const outcome = await child
    return { code: outcome.code, signal: outcome.signal }
  } finally {
    for (const { signal, forwardSignal } of listeners) {
      process.off(signal, forwardSignal)
    }
  }
}

export async function socketTokenPresenceStatus(
  options: {
    probe?: typeof probeApiTokenResolution | undefined
  } = {},
): Promise<number> {
  try {
    const cached = await (options.probe ?? probeApiTokenResolution)()
    return isPulkTokenValue(cached.token) ? 0 : 3
  } catch {
    return 2
  }
}

export async function launchPulkCredentialCommand(
  command: string,
  args: string[],
  options: {
    resolve?: typeof resolvePulkApiToken | undefined
    spawn?: PulkCredentialSpawn | undefined
    env?: NodeJS.ProcessEnv | undefined
  } = {},
): Promise<{ code: number; signal: NodeJS.Signals | null }> {
  const resolve = options.resolve ?? resolvePulkApiToken
  const launch = options.spawn ?? spawn
  try {
    const result = await resolve({ allowOnePassword: false })
    if (!isPulkTokenValue(result.token)) {
      return { code: 2, signal: NO_CHILD_SIGNAL }
    }
    return await launchPulkChild(
      command,
      args,
      {
        ...(options.env ?? safeProcessEnv()),
        SOCKET_API_TOKEN: result.token,
        SOCKET_API_KEY: result.token,
      },
      launch,
    )
  } catch {
    return { code: 2, signal: NO_CHILD_SIGNAL }
  }
}

export async function launchPulkCommandWithoutRequiredCredential(
  command: string,
  args: string[],
  options: {
    probe?: typeof probeApiTokenResolution | undefined
    spawn?: PulkCredentialSpawn | undefined
    env?: NodeJS.ProcessEnv | undefined
  } = {},
): Promise<{ code: number; signal: NodeJS.Signals | null }> {
  if (!command) {
    return { code: 2, signal: NO_CHILD_SIGNAL }
  }
  const launch = options.spawn ?? spawn
  const env = { ...(options.env ?? safeProcessEnv()) }
  let token: string | undefined
  try {
    const cached = await (options.probe ?? probeApiTokenResolution)(env)
    token = isPulkTokenValue(cached.token) ? cached.token : undefined
  } catch {
    token = undefined
  }
  // pulk-api-token-env: bootstrap -- normalize both tool environment aliases.
  for (const key of ['SOCKET_API_TOKEN', 'SOCKET_API_KEY']) {
    if (token) {
      env[key] = token
    } else {
      env[key] = undefined
    }
  }
  try {
    return await launchPulkChild(command, args, env, launch)
  } catch {
    return { code: 2, signal: NO_CHILD_SIGNAL }
  }
}

export async function socketTokenPresenceMain(): Promise<number> {
  const code = await socketTokenPresenceStatus()
  if (process.argv.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ exitCode: code, present: code === 0 })}\n`,
    )
  }
  return code
}

export async function socketCredentialExecMain(): Promise<void> {
  const launch =
    process.argv[2] === '--exec-optional'
      ? launchPulkCommandWithoutRequiredCredential
      : launchPulkCredentialCommand
  const outcome = await launch(process.argv[3] ?? '', process.argv.slice(4))
  if (outcome.signal) {
    process.kill(process.pid, outcome.signal)
  } else {
    process.exitCode = outcome.code
  }
}

if (
  isMainModule(import.meta.url) &&
  ['--exec', '--exec-optional'].includes(process.argv[2] ?? '')
) {
  void socketCredentialExecMain()
}

if (
  isMainModule(import.meta.url) &&
  !['--exec', '--exec-optional'].includes(process.argv[2] ?? '')
) {
  runMain(socketTokenPresenceMain, SCRIPT_META)
}

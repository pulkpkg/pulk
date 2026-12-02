import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { SOURCE } from './catalog.mts'
import { discoverRepositoryContexts } from './context.mts'

export const LOGIN_TARGETS = ['npm', 'gh', 'cargo'] as const

export type LoginTarget = (typeof LOGIN_TARGETS)[number]

export interface LoginOptions {
  readonly target?: LoginTarget | undefined
  readonly npm?: boolean | undefined
}

export interface LoginCommand {
  readonly target: LoginTarget
  readonly script: string
  readonly args: readonly string[]
  readonly cwd: string
}

export type LoginRunner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly stdio: 'inherit' },
) => {
  readonly error?: Error | undefined
  readonly signal?: NodeJS.Signals | null | undefined
  readonly status?: number | null | undefined
}

type DiscoveredContexts = ReturnType<typeof discoverRepositoryContexts>

const LOGIN_SCRIPTS: Readonly<Record<LoginTarget, string>> = Object.freeze({
  npm: '.pulk/scripts/npm/auth/run.mts',
  gh: '.pulk/scripts/gh/auth.mts',
  cargo: '.pulk/scripts/registry/cargo/auth.mts',
})

const PROFILE_TO_LOGIN_TARGET: ReadonlyMap<string, LoginTarget> = new Map([
  ['javascript', 'npm'],
  ['rust', 'cargo'],
])

function targetsForContexts(
  contexts: DiscoveredContexts['contexts'],
): LoginTarget[] {
  const found = new Set<LoginTarget>()
  for (const context of contexts) {
    const mapped = PROFILE_TO_LOGIN_TARGET.get(context.profile)
    if (mapped) {
      found.add(mapped)
    }
  }
  return [...found].toSorted()
}

export function resolveLoginTarget(
  root: string,
  options: LoginOptions,
  discovered?: DiscoveredContexts | undefined,
): LoginTarget {
  if (options.target) {
    if (options.npm && options.target !== 'npm') {
      throw new Error('The --npm flag is only valid for "pulk login npm".')
    }
    return options.target
  }
  if (options.npm) {
    return 'npm'
  }

  const contexts = (discovered ?? discoverRepositoryContexts(root)).contexts
  const rootTargets = targetsForContexts(
    contexts.filter(context => context.path === '.'),
  )
  if (rootTargets.length === 1) {
    return rootTargets[0]!
  }
  if (rootTargets.length > 1) {
    throw new Error(
      `Multiple ecosystems detected (${rootTargets.join(', ')}). Run "pulk login <target>" with one of: ${LOGIN_TARGETS.join(', ')}.`,
    )
  }

  const allTargets = targetsForContexts(contexts)
  if (allTargets.length === 1) {
    return allTargets[0]!
  }
  if (allTargets.length > 1) {
    throw new Error(
      `Multiple ecosystems detected (${allTargets.join(', ')}). Run "pulk login <target>" with one of: ${LOGIN_TARGETS.join(', ')}.`,
    )
  }

  throw new Error(
    `No npm or Cargo context detected. Run "pulk login <target>" with one of: ${LOGIN_TARGETS.join(', ')}.`,
  )
}

function resolveLoginScript(
  target: LoginTarget,
  root: string,
  sourceRoot: string,
): string {
  const relative = LOGIN_SCRIPTS[target]
  const bases = [
    root,
    sourceRoot,
    ...(path.basename(sourceRoot) === 'dist' ? [path.dirname(sourceRoot)] : []),
  ]
  for (const base of bases) {
    const candidate = path.join(base, relative)
    if (existsSync(candidate)) {
      return candidate
    }
  }
  throw new Error(`Login script for "${target}" is not available: ${relative}`)
}

function loginScriptArgs(
  target: LoginTarget,
  options: LoginOptions,
): readonly string[] {
  if (target === 'npm') {
    return ['login', ...(options.npm ? ['--npm'] : [])]
  }
  if (target === 'gh') {
    return ['login']
  }
  return []
}

export function buildLoginCommand(
  options: LoginOptions,
  root: string,
  config: {
    readonly discovered?: DiscoveredContexts | undefined
    readonly sourceRoot?: string | undefined
  } = {},
): LoginCommand {
  const target = resolveLoginTarget(root, options, config.discovered)
  const script = resolveLoginScript(target, root, config.sourceRoot ?? SOURCE)
  const args = loginScriptArgs(target, options)
  return { target, script, args, cwd: root }
}

export function runLogin(
  options: LoginOptions,
  root: string,
  config: {
    readonly discovered?: DiscoveredContexts | undefined
    readonly runner?: LoginRunner | undefined
    readonly sourceRoot?: string | undefined
  } = {},
): LoginCommand {
  const command = buildLoginCommand(options, root, config)
  const runner = config.runner ?? spawnSync
  const result = runner(process.execPath, [command.script, ...command.args], {
    cwd: command.cwd,
    stdio: 'inherit',
  })
  if (result.error) {
    throw result.error
  }
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1
  }
  return command
}

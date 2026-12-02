import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { SOURCE } from './catalog.mts'

export type DirectSkillOptions =
  | {
      readonly task: 'tidy'
      readonly dryRun?: boolean | undefined
      readonly json: boolean
      readonly repo?: string | undefined
    }
  | {
      readonly task: 'spend'
      readonly action: 'forecast' | 'report' | 'usage'
      readonly harness?: 'claude' | 'codex' | 'unknown' | undefined
      readonly json: boolean
    }
  | {
      readonly task: 'map'
      readonly json: boolean
      readonly targets: readonly string[]
    }
  | {
      readonly task: 'audit'
      readonly json: boolean
      readonly kind: 'gha'
      readonly targets: readonly string[]
      readonly pulk: boolean
    }

export interface DirectSkillCommand {
  readonly args: readonly string[]
  readonly cwd: string
  readonly script: string
}

export type DirectSkillRunner = (
  command: string,
  args: readonly string[],
  options: { readonly cwd: string; readonly stdio: 'inherit' },
) => {
  readonly error?: Error | undefined
  readonly signal?: NodeJS.Signals | null | undefined
  readonly status?: number | null | undefined
}

export const DIRECT_SKILL_TASKS: ReadonlySet<string> = new Set([
  'audit',
  'map',
  'spend',
  'tidy',
])

const SKILL_CANDIDATES: ReadonlyMap<string, readonly string[]> = new Map([
  [
    'audit:gha',
    [
      '.claude/skills/pulk/auditing-gha/run.mts',
      'packages/ai/catalog/skills/pulk/auditing-gha/run.mts',
      'packages/ai/dist/skills/pulk/auditing-gha/run.mjs',
    ],
  ],
  ['map', ['.pulk/scripts/gen/repo-map.mts']],
  ['spend:forecast', ['.pulk/scripts/spend/forecast.mts']],
  ['spend:report', ['.pulk/scripts/spend/report.mts']],
  ['spend:usage', ['.pulk/scripts/spend/usage.mts']],
  [
    'tidy',
    [
      '.claude/skills/pulk/tidying-files/lib/tidy-files.mts',
      'packages/ai/catalog/skills/pulk/tidying-files/lib/tidy-files.mts',
      'packages/ai/dist/skills/pulk/tidying-files/lib/tidy-files.mjs',
    ],
  ],
])

function resolveSkillScript(
  key: string,
  root: string,
  sourceRoot: string,
): string {
  const candidates = SKILL_CANDIDATES.get(key) ?? []
  for (const base of [root, sourceRoot]) {
    for (const rel of candidates) {
      const candidate = path.join(base, rel)
      if (existsSync(candidate)) {
        return candidate
      }
    }
  }
  throw new Error(
    `Direct skill script not found for ${key} (checked ${candidates.join(', ')})`,
  )
}

/**
 * Resolve a zero-LLM CLI subcommand (`tidy`, `spend`, `map`, `audit gha`) into
 * its backing `.mts` script path and forwarded argv so routine runs execute
 * directly with `$0.00` model spend and zero context tokens.
 */
export function resolveDirectSkillCommand(
  options: DirectSkillOptions,
  root: string,
  sourceRoot: string = SOURCE,
): DirectSkillCommand {
  if (options.task === 'tidy') {
    const args: string[] = []
    if (options.dryRun) {
      args.push('--dry-run')
    }
    if (options.repo) {
      args.push('--repo', options.repo)
    }
    if (options.json) {
      args.push('--json')
    }
    return {
      args,
      cwd: root,
      script: resolveSkillScript('tidy', root, sourceRoot),
    }
  }
  if (options.task === 'spend') {
    const args: string[] = []
    if (options.harness) {
      args.push('--harness', options.harness)
    }
    if (options.json) {
      args.push('--json')
    }
    return {
      args,
      cwd: root,
      script: resolveSkillScript(`spend:${options.action}`, root, sourceRoot),
    }
  }
  if (options.task === 'map') {
    const args = [...options.targets]
    if (options.json) {
      args.push('--json')
    }
    return {
      args,
      cwd: root,
      script: resolveSkillScript('map', root, sourceRoot),
    }
  }
  const args: string[] = []
  if (options.pulk) {
    args.push('--pulk')
  }
  if (options.json) {
    args.push('--json')
  }
  args.push(...options.targets)
  return {
    args,
    cwd: root,
    script: resolveSkillScript(`audit:${options.kind}`, root, sourceRoot),
  }
}

export function runDirectSkill(
  options: DirectSkillOptions,
  root: string,
  runner: DirectSkillRunner = spawnSync,
  sourceRoot: string = SOURCE,
): void {
  const command = resolveDirectSkillCommand(options, root, sourceRoot)
  const result = runner(process.execPath, [command.script, ...command.args], {
    cwd: command.cwd,
    stdio: 'inherit',
  })
  if (result.error) {
    throw new Error(
      `Direct skill ${options.task} failed: ${result.error.message}`,
    )
  }
  if (typeof result.status === 'number' && result.status !== 0) {
    process.exitCode = result.status
  } else if (result.signal) {
    process.exitCode = 1
  }
}

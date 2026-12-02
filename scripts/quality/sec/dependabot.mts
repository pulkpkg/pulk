#!/usr/bin/env node
/**
 * @file Resolve the current repository's GitHub owner/name slug from git
 *   origin and fetch Dependabot security alerts via the `gh` CLI.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

import {
  isMainModule,
  runMain,
} from '../../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../../packages/check/codify/shared.mts'

export interface DependabotAlertsDeps {
  exec?: (
    cmd: string,
    args: readonly string[],
  ) => { status: number; stdout: string; stderr: string }
}

const GITHUB_REMOTE_RE = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/u

export function parseOriginSlug(remoteUrl: string): string | undefined {
  const match = GITHUB_REMOTE_RE.exec(remoteUrl.trim())
  return match?.[1]
}

function defaultExec(cmd: string, args: readonly string[]) {
  const res = spawnSync(cmd, [...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function resolveRepoSlug(
  explicitRepo: string | undefined,
  exec: NonNullable<DependabotAlertsDeps['exec']>,
): { repo?: string; error?: string } {
  let repo = explicitRepo
  if (!repo) {
    const remote = exec('git', ['config', 'remote.origin.url'])
    if (remote.status !== 0) {
      return {
        error: remote.stderr.trim() || 'Could not read git remote.origin.url',
      }
    }
    repo = parseOriginSlug(remote.stdout)
  }
  if (!repo || !/^[\w.-]+\/[\w.-]+$/u.test(repo)) {
    return {
      error: `Could not resolve GitHub owner/repo slug: ${repo ?? '(empty)'}`,
    }
  }
  return { repo }
}

export function fetchDependabotAlerts(
  options: { repo?: string; state?: string; perPage?: number } = {},
  deps: DependabotAlertsDeps = {},
): {
  ok: boolean
  repo?: string
  count: number
  alerts: unknown[]
  error?: string
} {
  const exec = deps.exec ?? defaultExec
  const resolved = resolveRepoSlug(options.repo, exec)
  if (!resolved.repo) {
    return { ok: false, count: 0, alerts: [], error: resolved.error }
  }
  const repo = resolved.repo
  const state = options.state ?? 'open'
  const perPage = options.perPage ?? 100
  const apiRes = exec('gh', [
    'api',
    `repos/${repo}/dependabot/alerts?state=${encodeURIComponent(state)}&per_page=${perPage}`,
  ])
  if (apiRes.status !== 0) {
    return {
      ok: false,
      repo,
      count: 0,
      alerts: [],
      error: apiRes.stderr.trim() || `gh api exited ${apiRes.status}`,
    }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(apiRes.stdout || '[]') as unknown
  } catch (error) {
    return {
      ok: false,
      repo,
      count: 0,
      alerts: [],
      error: `Invalid JSON from gh api: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const alerts = Array.isArray(parsed) ? parsed : []
  return { ok: true, repo, count: alerts.length, alerts }
}

export function runDependabotAlertsCli(
  argv: readonly string[] = process.argv.slice(2),
  deps: DependabotAlertsDeps = {},
): number {
  const json = argv.includes('--json')
  const repo = readFlagValue(argv, '--repo')
  const state = readFlagValue(argv, '--state') ?? 'open'
  const perPageRaw = readFlagValue(argv, '--per-page')
  let perPage = 100
  if (perPageRaw !== undefined) {
    if (!/^\d+$/u.test(perPageRaw)) {
      const msg = `Invalid --per-page value "${perPageRaw}"; expected integer 1..100.`
      if (json) {
        console.log(
          JSON.stringify(
            { ok: false, count: 0, alerts: [], error: msg },
            null,
            2,
          ),
        )
      } else {
        console.error(msg)
      }
      return 1
    }
    perPage = Number.parseInt(perPageRaw, 10)
    if (perPage < 1 || perPage > 100) {
      const msg = `Invalid --per-page value "${perPageRaw}"; expected integer 1..100.`
      if (json) {
        console.log(
          JSON.stringify(
            { ok: false, count: 0, alerts: [], error: msg },
            null,
            2,
          ),
        )
      } else {
        console.error(msg)
      }
      return 1
    }
  }
  const result = fetchDependabotAlerts({ repo, state, perPage }, deps)
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else if (result.ok) {
    console.log(`${result.repo}: ${result.count} ${state} Dependabot alert(s)`)
  } else {
    console.error(result.error ?? 'Failed to fetch Dependabot alerts')
  }
  return result.ok ? 0 : 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Fetch open Dependabot security alerts for the current or specified GitHub repository',
  help: 'Usage: node scripts/sec/dependabot-alerts.mts [--repo owner/name] [--state open|dismissed|fixed] [--per-page 100] [--json]',
  json: 'native',
  intents: [
    'list open dependabot alerts',
    'fetch dependabot security alerts',
    'discover repository dependabot vulnerabilities',
  ],
  mutates: false,
  replaces: ['gh api *dependabot/alerts*'],
  recipes: [
    {
      intent: 'fetch open dependabot security alerts json',
      args: ['--state', 'open', '--json'],
      mutates: false,
      describe: 'List open Dependabot security alerts as JSON',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runDependabotAlertsCli, SCRIPT_META)
}

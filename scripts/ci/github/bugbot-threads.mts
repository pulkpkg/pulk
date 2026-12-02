#!/usr/bin/env node
/**
 * @file Canonical CLI for Cursor Bugbot PR review threads: list findings,
 *   detect already-fixed findings, post threaded replies, and resolve GraphQL
 *   review threads.
 */

import process from 'node:process'

import {
  inventory,
  replyToFinding,
  resolveRepliedThreads,
  scanAlreadyFixed,
} from '../../../packages/ai/catalog/skills/pulk/driving-cursor-bugbot/lib/bugbot.mts'
import type { FindingState } from '../../../packages/ai/catalog/skills/pulk/driving-cursor-bugbot/lib/bugbot.mts'
import { isMainModule, runMain } from '../../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../../packages/check/codify/runtime.mts'

const VALID_STATES = new Set<FindingState>([
  'fixed',
  'already-fixed',
  'false-positive',
  'wont-fix',
])

export const SCRIPT_META: ScriptMeta = {
  describe:
    'List, reply to, and resolve Cursor Bugbot inline PR review threads via GitHub GraphQL API',
  help: 'Usage: node scripts/github/bugbot-threads.mts <inventory|already-fixed|resolve> <pr> [--json] | reply <comment-id> <fixed|already-fixed|false-positive|wont-fix> "<body>" [--json]',
  json: 'native',
  intents: [
    'resolve bugbot review threads',
    'list cursor bugbot findings on pull request',
    'reply to bugbot inline comment',
    'check already fixed bugbot findings',
  ],
  mutates: false,
  replaces: ['gh api graphql'],
  recipes: [
    {
      intent: 'inventory bugbot findings on pr',
      args: ['inventory'],
      mutates: false,
      describe:
        'List open Cursor Bugbot inline findings on a pull request as JSON',
    },
    {
      intent: 'resolve replied bugbot threads on pr',
      args: ['resolve'],
      mutates: true,
      describe:
        'Resolve every Cursor Bugbot review thread that already has an author reply',
    },
  ],
}

function parsePositiveInt(raw: string): number | undefined {
  if (!/^\d+$/u.test(raw)) {
    return undefined
  }
  const n = Number.parseInt(raw, 10)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

export async function runBugbotThreadsCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const args = argv.filter(arg => arg !== '--json')
  const [subcmd, target, stateArg, ...bodyParts] = args

  if (subcmd === 'inventory' && target) {
    const pr = parsePositiveInt(target)
    if (pr === undefined) {
      console.error(`Invalid PR number: ${target}`)
      return 1
    }
    const findings = await inventory(pr)
    console.log(JSON.stringify(findings, null, 2))
    return 0
  }

  if (subcmd === 'already-fixed' && target) {
    const pr = parsePositiveInt(target)
    if (pr === undefined) {
      console.error(`Invalid PR number: ${target}`)
      return 1
    }
    const candidates = await scanAlreadyFixed(pr)
    console.log(JSON.stringify(candidates, null, 2))
    return 0
  }

  if (subcmd === 'resolve' && target) {
    const pr = parsePositiveInt(target)
    if (pr === undefined) {
      console.error(`Invalid PR number: ${target}`)
      return 1
    }
    const resolved = await resolveRepliedThreads(pr)
    console.log(JSON.stringify(resolved, null, 2))
    return 0
  }

  if (subcmd === 'reply' && target && stateArg) {
    const commentId = parsePositiveInt(target)
    if (commentId === undefined) {
      console.error(`Invalid comment ID: ${target}`)
      return 1
    }
    if (!VALID_STATES.has(stateArg as FindingState)) {
      console.error(
        `Invalid state "${stateArg}"; expected fixed | already-fixed | false-positive | wont-fix.`,
      )
      return 1
    }
    const body = bodyParts.join(' ').trim()
    const result = await replyToFinding({
      body,
      comment: commentId,
      state: stateArg as FindingState,
    })
    console.log(JSON.stringify(result, null, 2))
    return 0
  }

  console.error(SCRIPT_META.help)
  return 1
}

if (isMainModule(import.meta.url)) {
  runMain(runBugbotThreadsCli, SCRIPT_META)
}

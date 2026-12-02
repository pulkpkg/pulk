#!/usr/bin/env node
// Claude Code UserPromptSubmit hook — codify-route-nudge.
//
// Surfaces high-confidence matched scripts/tasks from data/actions-registry.generated.json
// without adding noise to ordinary prompts.

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import {
  CONFIDENT_MATCH_MIN_SCORE,
  routeIntentWithScores,
  selectConfidentMatch,
} from '../../../../../check/codify/route/run.mts'
import type { ActionsRegistry } from '../../../../../check/codify/route/run.mts'
import { defineHook, notify, runHook } from '../shared/guard.mts'
import type { GuardResult } from '../shared/guard.mts'
import type { ToolCallPayload } from '../shared/payload.mts'

export const ROUTE_NUDGE_ENV = 'PULK_ROUTE_NUDGE'
export const CONFIDENCE_THRESHOLD = CONFIDENT_MATCH_MIN_SCORE
const MIN_PROMPT_LENGTH = 10

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../../..',
)

export function nudgeIsOff(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[ROUTE_NUDGE_ENV] === 'off'
}

function loadRegistry(repoRoot = REPO_ROOT): ActionsRegistry | undefined {
  const registryPath = path.join(
    repoRoot,
    'data/actions-registry.generated.json',
  )
  try {
    const raw = fs.readFileSync(registryPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<ActionsRegistry>
    if (!Array.isArray(parsed.actions)) {
      return undefined
    }
    return parsed as ActionsRegistry
  } catch {
    return undefined
  }
}

export function check(
  payload: ToolCallPayload,
  repoRoot = REPO_ROOT,
): GuardResult {
  if (nudgeIsOff()) {
    return undefined
  }
  const prompt = payload?.prompt
  if (typeof prompt !== 'string') {
    return undefined
  }
  const trimmed = prompt.trim()
  if (trimmed.length < MIN_PROMPT_LENGTH || trimmed.startsWith('/')) {
    return undefined
  }

  const registry = loadRegistry(repoRoot)
  if (!registry) {
    return undefined
  }

  const matches = routeIntentWithScores(registry, trimmed, 5)
  const top = selectConfidentMatch(matches, CONFIDENCE_THRESHOLD)
  if (!top) {
    return undefined
  }

  const runHint = top.action.command
  const flags: string[] = []
  if (top.action.mutates === true) {
    flags.push('mutates: true')
  } else if (top.action.mutates === false) {
    flags.push('mutates: false (read-only)')
  }
  if (top.action.supportsDryRun) {
    flags.push('supportsDryRun: true (--dry-run)')
  }
  const flagSuffix = flags.length > 0 ? ` [${flags.join(', ')}]` : ''
  const kindLabel =
    top.action.kind === 'recipe' ? 'Matched recipe' : 'High-confidence match'

  const lines = [
    `codify-route-nudge: ${kindLabel} \`${top.action.id}\` — ${top.action.describe}${flagSuffix}`,
    `Run: \`${runHint}\``,
  ]

  const seenRecipeCmds = new Set<string>()
  const relatedRecipes: Array<{
    command: string
    intent: string
    mutates?: boolean
  }> = []
  for (const m of matches.slice(1)) {
    if (m.action.kind === 'recipe' && m.action.parentId === top.action.id) {
      if (!seenRecipeCmds.has(m.action.command)) {
        seenRecipeCmds.add(m.action.command)
        relatedRecipes.push({
          command: m.action.command,
          intent: m.action.intents?.[0] ?? m.action.describe,
          mutates: m.action.mutates,
        })
      }
    }
  }

  if (relatedRecipes.length < 2 && top.action.recipes?.length) {
    for (const recipe of top.action.recipes) {
      if (relatedRecipes.length >= 2) {
        break
      }
      const argsStr = recipe.args.join(' ').trim()
      const cmd = argsStr
        ? `${top.action.command} ${argsStr}`
        : top.action.command
      if (!seenRecipeCmds.has(cmd)) {
        seenRecipeCmds.add(cmd)
        relatedRecipes.push({
          command: cmd,
          intent: recipe.intent,
          mutates: recipe.mutates,
        })
      }
    }
  }

  if (relatedRecipes.length > 0) {
    const rendered = relatedRecipes
      .slice(0, 2)
      .map(r => {
        const mode =
          r.mutates === true
            ? 'mutates'
            : r.mutates === false
              ? 'read-only'
              : ''
        return `\`${r.command}\` (${r.intent}${mode ? `, ${mode}` : ''})`
      })
      .join('; ')
    lines.push(`Recipes: ${rendered}`)
  }

  return notify(lines.join('\n'))
}

export const hook = defineHook({
  check: payload => check(payload),
  event: 'UserPromptSubmit',
  type: 'nudge',
})

void runHook(hook, import.meta.url)

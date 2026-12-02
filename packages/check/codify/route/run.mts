#!/usr/bin/env node
// max-file-lines: router-table: curated task metadata and intent routing
/**
 * @file Compact CLI-only Action Registry (`data/actions-registry.generated.json`)
 *   and deterministic intent router (`route.mts`) unifying `scripts/`,
 *   `.pulk/scripts/`, `packages/check/codify/`, and root `package.json`
 *   scripts.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import type { ScriptRecipeEntry } from '../catalog/inspect.mts'
import { buildScriptCatalog, isCatalogCurrent } from '../catalog/run.mts'
import type { ScriptCatalog, ScriptCatalogEntry } from '../catalog/run.mts'
import { readJsonCached } from '../cache/json.mts'
import { resolveTaskMeta } from './tasks.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { hasRepoFile, readFlagValue } from '../shared.mts'

export interface ActionEntry {
  id: string
  kind: 'cli' | 'recipe' | 'script' | 'task'
  parentId?: string
  command: string
  describe: string
  help?: string
  json?: boolean | string
  intents?: string[]
  replaces?: string[]
  recipes?: ScriptRecipeEntry[]
  mutates?: boolean
  supportsDryRun?: boolean
}

export interface ActionRedirect {
  pattern: string
  actionId: string
  command: string
  describe: string
}

export interface ActionsRegistry {
  schemaVersion: 1
  actionCount: number
  actions: ActionEntry[]
  redirects: ActionRedirect[]
}

export const DEFAULT_ACTIONS_REGISTRY = 'data/codify/actions.generated.json'

export function buildActionsRegistry(
  rootDir = REPO_ROOT,
  catalog?: ScriptCatalog,
): ActionsRegistry {
  const cat = catalog ?? buildScriptCatalog(rootDir)
  const actions: ActionEntry[] = []
  const redirects: ActionRedirect[] = []
  const cliByPath = new Map<string, ScriptCatalogEntry>()

  for (const entry of cat.scripts) {
    if (!entry.isCli) {
      continue
    }
    cliByPath.set(entry.path, entry)
    const command = `node ${entry.path}`
    const supportsDryRun = entry.help?.includes('--dry-run') ? true : undefined
    actions.push({
      id: entry.path,
      kind: 'cli',
      command,
      describe: entry.describe,
      ...(entry.help ? { help: entry.help } : {}),
      ...(entry.json !== undefined ? { json: entry.json } : {}),
      ...(entry.intents?.length ? { intents: entry.intents } : {}),
      ...(entry.replaces?.length ? { replaces: entry.replaces } : {}),
      ...(entry.recipes?.length ? { recipes: entry.recipes } : {}),
      ...(entry.mutates !== undefined ? { mutates: entry.mutates } : {}),
      ...(supportsDryRun ? { supportsDryRun } : {}),
    })
    if (entry.recipes?.length) {
      for (const recipe of entry.recipes) {
        const argsStr = recipe.args.join(' ').trim()
        const recipeCommand = argsStr ? `${command} ${argsStr}` : command
        const recipeId = argsStr
          ? `${entry.path} ${argsStr}`
          : `${entry.path}#default`
        actions.push({
          id: recipeId,
          kind: 'recipe',
          parentId: entry.path,
          command: recipeCommand,
          describe: recipe.describe ?? entry.describe,
          ...(entry.json !== undefined ? { json: entry.json } : {}),
          intents: [recipe.intent],
          ...(recipe.mutates !== undefined
            ? { mutates: recipe.mutates }
            : entry.mutates !== undefined
              ? { mutates: entry.mutates }
              : {}),
          ...(supportsDryRun ? { supportsDryRun } : {}),
        })
      }
    }
    if (entry.replaces?.length) {
      for (const pattern of entry.replaces) {
        redirects.push({
          pattern,
          actionId: entry.path,
          command,
          describe: entry.describe,
        })
      }
    }
  }

  const seenScripts = new Set(actions.map(a => a.id))
  if (!seenScripts.has('.pulk/scripts/github/pr/run.mts')) {
    const prEntry = cat.scripts.find(
      entry => entry.path === '.pulk/scripts/github/pr/run.mts',
    )
    const prDescribe =
      prEntry?.describe || 'Open, update, and manage GitHub pull requests'
    const prReplaces = prEntry?.replaces ?? ['gh pr create', 'gh pr edit']
    actions.push({
      id: '.pulk/scripts/github/pr/run.mts',
      kind: 'script',
      command: 'node .pulk/scripts/github/pr/run.mts',
      describe: prDescribe,
      intents: prEntry?.intents ?? [
        'open pull request',
        'create pull request',
        'open pr',
        'create pr',
        'ship pr',
      ],
      replaces: prReplaces,
    })
    for (const pattern of prReplaces) {
      redirects.push({
        pattern,
        actionId: '.pulk/scripts/github/pr/run.mts',
        command: 'node .pulk/scripts/github/pr/run.mts',
        describe: prDescribe,
      })
    }
  }

  const seenTasks = new Set<string>()
  if (hasRepoFile(rootDir, 'package.json')) {
    const pkg = readJsonCached(rootDir, 'package.json') as {
      scripts?: Record<string, string>
    }
    for (const [name, script] of Object.entries(pkg.scripts ?? {})) {
      seenTasks.add(name)
      const resolved = resolveTaskMeta(name, String(script), cliByPath)
      actions.push({
        id: `pnpm:${name}`,
        kind: 'task',
        command: `pnpm run ${name}`,
        describe: resolved.describe,
        ...(resolved.intents?.length ? { intents: [...resolved.intents] } : {}),
        ...(/^(?:fix|lint:fix|publish|release|clean)/u.test(name)
          ? { mutates: true }
          : {}),
      })
    }
  }

  for (const taskName of cat.tasks) {
    if (seenTasks.has(taskName)) {
      continue
    }
    const resolved = resolveTaskMeta(
      taskName,
      `pnpm run ${taskName}`,
      cliByPath,
    )
    actions.push({
      id: `pnpm:${taskName}`,
      kind: 'task',
      command: `pnpm run ${taskName}`,
      describe: resolved.describe,
      ...(resolved.intents?.length ? { intents: [...resolved.intents] } : {}),
      ...(/^(?:fix|lint:fix|publish|release|clean)/u.test(taskName)
        ? { mutates: true }
        : {}),
    })
  }

  const sortedActions = actions.toSorted((a, b) => a.id.localeCompare(b.id))
  const sortedRedirects = redirects.toSorted(
    (a, b) =>
      a.pattern.localeCompare(b.pattern) ||
      a.actionId.localeCompare(b.actionId),
  )
  return {
    schemaVersion: 1,
    actionCount: sortedActions.length,
    actions: sortedActions,
    redirects: sortedRedirects,
  }
}

const STOP_WORDS = new Set([
  'a',
  'about',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'but',
  'by',
  'can',
  'could',
  'did',
  'do',
  'does',
  'for',
  'from',
  'had',
  'has',
  'have',
  'here',
  'how',
  'in',
  'into',
  'is',
  'it',
  'just',
  'me',
  'my',
  'new',
  'of',
  'on',
  'or',
  'our',
  'please',
  'should',
  'some',
  'tell',
  'that',
  'the',
  'their',
  'them',
  'there',
  'they',
  'this',
  'to',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'who',
  'will',
  'with',
  'would',
  'you',
  'your',
])

const AI_INTENT_TERMS = new Set([
  'ai',
  'agent',
  'claude',
  'codex',
  'copilot',
  'gemini',
  'llm',
  'mcp',
  'model',
  'prompt',
])

const CHECK_INTENT_TERMS = new Set([
  'audit',
  'check',
  'checks',
  'lint',
  'scan',
  'validate',
  'verify',
])

const MUTATION_INTENT_TERMS = new Set([
  'add',
  'apply',
  'approve',
  'autofix',
  'build',
  'bump',
  'clean',
  'commit',
  'create',
  'cut',
  'delete',
  'dismiss',
  'edit',
  'fix',
  'format',
  'generate',
  'grant',
  'init',
  'install',
  'land',
  'migrate',
  'open',
  'optimize',
  'pin',
  'prune',
  'publish',
  'push',
  'rebuild',
  'refresh',
  'regenerate',
  'release',
  'remove',
  'revoke',
  'scaffold',
  'set',
  'setup',
  'ship',
  'squash',
  'sweep',
  'sync',
  'update',
  'vendor',
  'write',
])

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(term => term.length > 1 && !STOP_WORDS.has(term))
    .map(term =>
      term.length > 3 && term.endsWith('s') && !term.endsWith('ss')
        ? term.slice(0, -1)
        : term,
    )
}

export function isInternalRepoChecker(action: ActionEntry): boolean {
  const target = action.parentId ?? action.id
  return target.startsWith('.pulk/scripts/check/')
}

function isReadOnlyChecker(action: ActionEntry): boolean {
  if (action.kind !== 'cli' && action.kind !== 'recipe') {
    return false
  }
  const target = action.parentId ?? action.id
  return (
    path.basename(target).startsWith('check-') || isInternalRepoChecker(action)
  )
}

function isOperatorCli(action: ActionEntry): boolean {
  if (
    action.kind !== 'cli' &&
    action.kind !== 'recipe' &&
    action.kind !== 'script'
  ) {
    return false
  }
  const target = action.parentId ?? action.id
  return (
    target.startsWith('scripts/') || target.startsWith('packages/ship/scripts/')
  )
}

export interface ScoredAction {
  action: ActionEntry
  score: number
  matchedTerms?: number
  queryTerms?: number
  coverage?: number
  exactIntent?: boolean
  replacesMatch?: boolean
}

export const CONFIDENT_MATCH_MIN_SCORE = 220
export const CONFIDENT_MATCH_MIN_MARGIN = 1.15
export const CONFIDENT_MATCH_MIN_COVERAGE = 0.65

function actionRootId(action: ActionEntry): string {
  return action.parentId ?? action.id
}

export function selectConfidentMatch(
  matches: readonly ScoredAction[],
  minScore = CONFIDENT_MATCH_MIN_SCORE,
): ScoredAction | undefined {
  const top = matches[0]
  if (!top) {
    return undefined
  }
  if (top.exactIntent || top.replacesMatch) {
    return top
  }
  const queryTerms = top.queryTerms ?? 0
  const matchedTerms = top.matchedTerms ?? 0
  const coverage = top.coverage ?? 0
  if (
    queryTerms < 2 ||
    matchedTerms < 2 ||
    coverage < CONFIDENT_MATCH_MIN_COVERAGE
  ) {
    return undefined
  }
  if (top.score < minScore) {
    return undefined
  }
  if (isInternalRepoChecker(top.action) && coverage < 0.8) {
    return undefined
  }
  const topRoot = actionRootId(top.action)
  const competitor = matches.find(m => actionRootId(m.action) !== topRoot)
  if (
    competitor &&
    competitor.score > 0 &&
    top.score < competitor.score * CONFIDENT_MATCH_MIN_MARGIN &&
    coverage < 0.85
  ) {
    return undefined
  }
  return top
}

export function routeIntent(
  registry: ActionsRegistry,
  intent: string,
  limit = 8,
): ActionEntry[] {
  return routeIntentWithScores(registry, intent, limit).map(item => item.action)
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function scoreReplacesPattern(
  normalizedIntent: string,
  pattern: string,
): number {
  const cleaned = pattern.toLowerCase().trim()
  if (cleaned.length < 4) {
    return 0
  }
  const hasLeadingWild = cleaned.startsWith('*')
  const hasTrailingWild = cleaned.endsWith('*')
  const parts = cleaned
    .split('*')
    .map(part => part.trim())
    .filter(Boolean)
  if (parts.length === 0) {
    return 0
  }
  const body = parts
    .map((part, idx) => {
      const escaped = escapeRegexLiteral(part)
      const lead =
        idx === 0 && !hasLeadingWild && /^[a-z0-9]/u.test(part)
          ? '(?:^|[^a-z0-9_-])'
          : ''
      const trail =
        idx === parts.length - 1 && !hasTrailingWild && /[a-z0-9]$/u.test(part)
          ? '(?=$|[^a-z0-9_-])'
          : ''
      return `${lead}${escaped}${trail}`
    })
    .join('.*')
  if (!new RegExp(body, 'u').test(normalizedIntent)) {
    return 0
  }
  const literalChars = parts.reduce((sum, part) => sum + part.length, 0)
  if (cleaned === normalizedIntent) {
    return 1200 + Math.min(400, literalChars * 25)
  }
  return 600 + Math.min(400, literalChars * 25)
}

export function routeIntentWithScores(
  registry: ActionsRegistry,
  intent: string,
  limit = 8,
): ScoredAction[] {
  const normalizedIntent = intent.toLowerCase().trim()
  const terms = [...new Set(tokenize(normalizedIntent))]
  if (terms.length === 0) {
    return []
  }

  const wantsChecker = terms.some(t => CHECK_INTENT_TERMS.has(t))
  const wantsAi = terms.some(t => AI_INTENT_TERMS.has(t))
  const wantsMutation = terms.some(t => MUTATION_INTENT_TERMS.has(t))
  const termSet = new Set(terms)
  const totalDocs = Math.max(registry.actions.length, 1)

  // Precompute token sets and document frequencies for IDF weighting
  const docTokens = registry.actions.map(action => {
    const idTokens = new Set(tokenize(action.id))
    const descTokens = new Set(tokenize(action.describe))
    const helpTokens = new Set(tokenize(action.help ?? ''))
    const intentTokens = new Set(
      (action.intents ?? []).flatMap(item => tokenize(item)),
    )
    const allTokens = new Set([
      ...idTokens,
      ...descTokens,
      ...helpTokens,
      ...intentTokens,
    ])
    return { action, idTokens, descTokens, helpTokens, intentTokens, allTokens }
  })

  const df = new Map<string, number>()
  for (const term of terms) {
    let count = 0
    for (const doc of docTokens) {
      if (doc.allTokens.has(term)) {
        count += 1
      }
    }
    df.set(term, count)
  }

  const scored: ScoredAction[] = []
  for (const doc of docTokens) {
    const { action, idTokens, descTokens, helpTokens, intentTokens } = doc
    let score = 0
    let matchedTerms = 0

    for (const term of terms) {
      const idf = Math.log(1 + totalDocs / (1 + (df.get(term) ?? 0)))
      let termScore = 0
      if (intentTokens.has(term)) {
        termScore += 18 * idf
      }
      if (idTokens.has(term)) {
        termScore += 14 * idf
      }
      if (descTokens.has(term)) {
        termScore += 7 * idf
      }
      if (helpTokens.has(term)) {
        termScore += 3 * idf
      }
      if (termScore > 0) {
        matchedTerms += 1
        score += termScore
      }
    }

    let bestReplacesBonus = 0
    if (action.replaces) {
      for (const pattern of action.replaces) {
        const bonus = scoreReplacesPattern(normalizedIntent, pattern)
        if (bonus > bestReplacesBonus) {
          bestReplacesBonus = bonus
        }
      }
    }
    if (score === 0 && bestReplacesBonus === 0) {
      continue
    }

    // Exact or substring match on declared ScriptMeta.intents
    let bestExactIntentBonus = 0
    if (action.intents) {
      for (const declared of action.intents) {
        const normDeclared = declared.toLowerCase().trim()
        if (normDeclared === normalizedIntent) {
          bestExactIntentBonus = Math.max(bestExactIntentBonus, 1100)
        } else {
          const declaredTerms = [...new Set(tokenize(normDeclared))]
          if (
            terms.length >= 2 &&
            declaredTerms.length === terms.length &&
            declaredTerms.every(t => termSet.has(t))
          ) {
            bestExactIntentBonus = Math.max(bestExactIntentBonus, 350)
          } else if (normDeclared.includes(normalizedIntent)) {
            score += 50
          } else if (normalizedIntent.includes(normDeclared)) {
            const ratio = Math.min(
              1,
              normDeclared.length / Math.max(normalizedIntent.length, 1),
            )
            score += Math.round(50 * ratio)
          }
        }
      }
    }

    const coverage = matchedTerms / terms.length

    // Coverage bonus for matching multiple query terms; penalize noisy 1-term
    // accidental hits on multi-word prompts.
    if (terms.length > 1) {
      score *= 1 + coverage * 0.5
    }
    if (
      terms.length >= 3 &&
      matchedTerms === 1 &&
      bestExactIntentBonus === 0 &&
      bestReplacesBonus === 0
    ) {
      score *= 0.25
    }

    if (action.kind === 'task') {
      score += 4
    } else if (action.kind === 'recipe' && matchedTerms >= 2) {
      score += 24
    }

    if (!wantsAi && action.id.startsWith('.pulk/scripts/ai/')) {
      score *= 0.25
    }

    const internalChecker = isInternalRepoChecker(action)
    if (
      internalChecker &&
      bestReplacesBonus === 0 &&
      bestExactIntentBonus === 0
    ) {
      score *= wantsChecker ? 0.55 : 0.25
    } else if (
      !wantsChecker &&
      bestReplacesBonus === 0 &&
      bestExactIntentBonus === 0 &&
      isReadOnlyChecker(action)
    ) {
      score *= 0.45
    } else if (action.id.startsWith('packages/check/codify/')) {
      score *= wantsChecker ? 1.35 : 1.15
    } else if (isOperatorCli(action)) {
      score *= 1.15
    }

    // Add exact-intent and explicit `replaces:` bonuses after TF-IDF/directory
    // multipliers so exact declared intents and specific CLI replacements are
    // never penalized by directory weights.
    score += bestExactIntentBonus + bestReplacesBonus

    // Read-only preference when the prompt does not request mutation.
    if (!wantsMutation && bestReplacesBonus === 0) {
      if (action.mutates === false) {
        score += 2
      } else if (action.mutates === true) {
        score -= 2
      }
    }

    scored.push({
      action,
      score,
      matchedTerms,
      queryTerms: terms.length,
      coverage: Number(coverage.toFixed(3)),
      exactIntent: bestExactIntentBonus > 0,
      replacesMatch: bestReplacesBonus > 0,
    })
  }

  const mutatesTieRank = (action: ActionEntry): number => {
    if (wantsMutation) {
      return action.mutates === true ? 0 : action.mutates === undefined ? 1 : 2
    }
    return action.mutates === false ? 0 : action.mutates === undefined ? 1 : 2
  }

  return scored
    .toSorted(
      (a, b) =>
        (Math.abs(b.score - a.score) > 1e-6
          ? b.score - a.score
          : mutatesTieRank(a.action) - mutatesTieRank(b.action)) ||
        a.action.id.localeCompare(b.action.id),
    )
    .slice(0, limit)
}

export function canExecAction(
  action: ActionEntry,
  opts: { yes?: boolean; dryRun?: boolean },
): boolean {
  if (!action.mutates) {
    return true
  }
  return Boolean(opts.yes || opts.dryRun)
}

export function main(argv: readonly string[] = process.argv.slice(2)): number {
  const dashDashIdx = argv.indexOf('--')
  const ownArgv = dashDashIdx === -1 ? argv : argv.slice(0, dashDashIdx)
  const forwardedArgs = dashDashIdx === -1 ? [] : argv.slice(dashDashIdx + 1)
  const writeMode = ownArgv.includes('--write')
  const checkMode = ownArgv.includes('--check')
  const jsonMode = ownArgv.includes('--json')
  const outRel = readFlagValue(ownArgv, '--out') ?? DEFAULT_ACTIONS_REGISTRY
  const outPath = path.resolve(REPO_ROOT, outRel)

  if (writeMode || checkMode) {
    const registry = buildActionsRegistry(REPO_ROOT)
    const serialized = `${JSON.stringify(registry, null, 2)}\n`
    if (checkMode) {
      const existing = existsSync(outPath) ? readFileSync(outPath, 'utf8') : ''
      const current = isCatalogCurrent(existing, serialized)
      if (jsonMode) {
        console.log(
          JSON.stringify(
            {
              ok: current,
              out: outRel,
              actionCount: registry.actionCount,
              ...(current
                ? {}
                : {
                    error: `Actions registry is stale: ${outRel}. Refresh with: node packages/check/codify/route/run.mts --write`,
                  }),
            },
            null,
            2,
          ),
        )
      } else if (!current) {
        console.error(
          `Actions registry is stale: ${outRel}. Refresh with: node packages/check/codify/route/run.mts --write`,
        )
      } else {
        console.log(
          `Actions registry is current (${registry.actionCount} actions).`,
        )
      }
      return current ? 0 : 1
    }
    mkdirSync(path.dirname(outPath), { recursive: true })
    writeFileSync(outPath, serialized, 'utf8')
    if (jsonMode) {
      console.log(
        JSON.stringify(
          { ok: true, out: outRel, actionCount: registry.actionCount },
          null,
          2,
        ),
      )
    } else {
      console.log(`Wrote ${outRel} (${registry.actionCount} actions).`)
    }
    return 0
  }

  const intentParts: string[] = []
  for (let i = 0, { length } = ownArgv; i < length; i += 1) {
    const arg = ownArgv[i]!
    if (arg === '--out') {
      i += 1
      continue
    }
    if (arg.startsWith('-')) {
      continue
    }
    intentParts.push(arg)
  }
  const intent = intentParts.join(' ').trim()
  if (!intent) {
    console.error(scriptMeta.help)
    return 1
  }

  const registry: ActionsRegistry = existsSync(outPath)
    ? (JSON.parse(readFileSync(outPath, 'utf8')) as ActionsRegistry)
    : buildActionsRegistry(REPO_ROOT)
  const scoredMatches = routeIntentWithScores(registry, intent)
  const matches = scoredMatches.map(item => item.action)

  if (jsonMode) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          intent,
          matches: scoredMatches.map(item => ({
            ...item.action,
            score: Number(item.score.toFixed(2)),
          })),
        },
        null,
        2,
      ),
    )
    return 0
  }
  if (matches.length === 0) {
    console.log(
      `No canonical action matched "${intent}". Scaffold one with: node packages/check/codify/scaffold.mts <name>`,
    )
    return 0
  }
  const execMode = ownArgv.includes('--exec')
  if (execMode && matches.length > 0) {
    const top = matches[0]!
    const yes = ownArgv.includes('--yes')
    const dryRun =
      ownArgv.includes('--dry-run') || forwardedArgs.includes('--dry-run')
    if (!canExecAction(top, { yes, dryRun })) {
      console.error(
        `[do] Refusing to --exec mutating action "${top.id}" without --yes or --dry-run.`,
      )
      return 1
    }
    const [bin, ...baseArgs] = top.command.split(/\s+/u)
    const cmdArgs = [
      ...baseArgs,
      ...forwardedArgs,
      ...(dryRun && top.supportsDryRun && !forwardedArgs.includes('--dry-run')
        ? ['--dry-run']
        : []),
    ]
    const res = spawnSync(bin!, cmdArgs, {
      cwd: REPO_ROOT,
      stdio: 'inherit',
    })
    return res.status ?? 1
  }
  for (const match of matches) {
    console.log(`${match.command} — ${match.describe}`)
    if (match.help) {
      console.log(`  ${match.help}`)
    }
  }
  return 0
}

export const scriptMeta: ScriptMeta = {
  describe:
    'Build/verify data/codify/actions.generated.json and route intents to canonical CLIs',
  help: 'Usage: node packages/check/codify/route/run.mts [<intent>|--write|--check|--json|--exec|--out <path>]',
  json: 'native',
  mutates: false,
  replaces: ['which script', 'find script'],
  intents: [
    'route intent to canonical cli script',
    'find canonical script for task',
    'build actions registry',
  ],
  recipes: [
    {
      intent: 'write actions registry json',
      args: ['--write'],
      mutates: true,
      describe: 'Regenerate data/codify/actions.generated.json',
    },
    {
      intent: 'check actions registry freshness',
      args: ['--check', '--json'],
      mutates: false,
      describe: 'Verify data/codify/actions.generated.json is up to date',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(main, scriptMeta)
}

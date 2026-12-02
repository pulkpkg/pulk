import assert from 'node:assert/strict'
import test from 'node:test'

import {
  GOLDEN_ROUTING_PROMPTS,
  evaluateRoutingAccuracy,
} from '../../../../packages/check/codify/route/golden.mts'
import {
  buildActionsRegistry,
  routeIntent,
  selectConfidentMatch,
} from '../../../../packages/check/codify/route/run.mts'
import type {
  ActionsRegistry,
  ScoredAction,
} from '../../../../packages/check/codify/route/run.mts'
import { REPO_ROOT } from '../../../../packages/check/codify/runtime.mts'

const registry = buildActionsRegistry(REPO_ROOT)

test('GOLDEN_ROUTING_PROMPTS has > 50 unique prompts including negative no-match cases and achieves 100% accuracy', () => {
  assert.ok(
    GOLDEN_ROUTING_PROMPTS.length >= 75,
    `expected >= 75 golden prompts, got ${GOLDEN_ROUTING_PROMPTS.length}`,
  )
  const uniquePrompts = new Set(GOLDEN_ROUTING_PROMPTS.map(c => c.prompt))
  assert.equal(uniquePrompts.size, GOLDEN_ROUTING_PROMPTS.length)

  const report = evaluateRoutingAccuracy(registry)
  assert.ok(report.positiveTotal >= 65)
  assert.ok(report.negativeTotal >= 10)
  assert.deepEqual(report.misses, [])
  assert.equal(report.accuracyPct, 100)
})

test('selectConfidentMatch rejects low-coverage, ambiguous-margin, and internal-checker fuzzy hits', () => {
  const mk = (
    id: string,
    score: number,
    overrides: Partial<ScoredAction> = {},
  ): ScoredAction => ({
    action: {
      id,
      kind: 'cli',
      command: `node ${id}`,
      describe: id,
    },
    score,
    matchedTerms: 2,
    queryTerms: 2,
    coverage: 1,
    exactIntent: false,
    replacesMatch: false,
    ...overrides,
  })

  // Low coverage rejected
  assert.equal(
    selectConfidentMatch([
      mk('scripts/a.mts', 300, {
        matchedTerms: 1,
        queryTerms: 3,
        coverage: 0.333,
      }),
    ]),
    undefined,
  )
  // Ambiguous margin between unrelated actions rejected when coverage < 0.85
  assert.equal(
    selectConfidentMatch([
      mk('scripts/a.mts', 260, {
        matchedTerms: 2,
        queryTerms: 3,
        coverage: 0.667,
      }),
      mk('scripts/b.mts', 250, {
        matchedTerms: 2,
        queryTerms: 3,
        coverage: 0.667,
      }),
    ]),
    undefined,
  )
  // Internal .pulk/scripts/check/* rejected when coverage < 0.8
  assert.equal(
    selectConfidentMatch([
      mk('.pulk/scripts/check/internal.mts', 400, {
        matchedTerms: 2,
        queryTerms: 3,
        coverage: 0.667,
      }),
    ]),
    undefined,
  )
  // Exact intent or replaces always accepted
  const exact = mk('scripts/a.mts', 1200, { exactIntent: true })
  assert.equal(selectConfidentMatch([exact])?.action.id, 'scripts/a.mts')
})

test('routeIntent prefers read-only actions on tie-break when prompt is non-mutating', () => {
  const synthRegistry: ActionsRegistry = {
    schemaVersion: 1,
    actionCount: 2,
    actions: [
      {
        id: 'scripts/a-mutating.mts',
        kind: 'cli',
        command: 'node scripts/a-mutating.mts',
        describe: 'Inspect deployment state',
        intents: ['inspect deployment state'],
        mutates: true,
      },
      {
        id: 'scripts/z-readonly.mts',
        kind: 'cli',
        command: 'node scripts/z-readonly.mts',
        describe: 'Inspect deployment state',
        intents: ['inspect deployment state'],
        mutates: false,
      },
    ],
    redirects: [],
  }
  const matches = routeIntent(synthRegistry, 'inspect deployment state', 2)
  assert.equal(matches[0]?.id, 'scripts/z-readonly.mts')
})

test('routeIntent exact-intent bonus beats directory penalty on .pulk/scripts/ai/', () => {
  const synthRegistry: ActionsRegistry = {
    schemaVersion: 1,
    actionCount: 2,
    actions: [
      {
        id: '.pulk/scripts/ai/cost-estimate.mts',
        kind: 'cli',
        command: 'node .pulk/scripts/ai/cost-estimate.mts',
        describe: 'Estimate token spend',
        intents: ['estimate token spend'],
        mutates: false,
      },
      {
        id: 'packages/check/codify/check-spend.mts',
        kind: 'cli',
        command: 'node packages/check/codify/check-spend.mts',
        describe: 'Estimate token spend report',
        intents: ['check token spend'],
        mutates: false,
      },
    ],
    redirects: [],
  }
  const matches = routeIntent(synthRegistry, 'estimate token spend', 2)
  assert.equal(matches[0]?.id, '.pulk/scripts/ai/cost-estimate.mts')
})

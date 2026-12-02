import assert from 'node:assert/strict'
import test from 'node:test'

import { routePulkTask } from '../../../../.pulk/scripts/mcp/routing.mts'
import type { PulkRoutingInventory } from '../../../../.pulk/scripts/mcp/routing-inventory.mts'

function makeInventory(
  overrides: Partial<PulkRoutingInventory> = {},
): PulkRoutingInventory {
  return {
    scripts: [
      'npm:staged',
      'update',
      'update:pnpm',
      'sync-package-manager-pins',
      'pulk:update',
      'lockstep',
      'integrity-refresh',
      'github:admin:merge',
      'publish:npm',
      'weekly-update:ci',
    ],
    servers: ['pulk-slack', 'pulk-linear'],
    workflows: [
      {
        name: 'cron-weekly-update.yml',
        path: '.github/workflows/cron-weekly-update.yml',
        inputs: ['dryRun'],
        dispatchable: true,
        scheduled: true,
      },
      {
        name: 'sweep-jobs.yml',
        path: '.github/workflows/sweep-jobs.yml',
        inputs: [],
        dispatchable: true,
        scheduled: false,
      },
      {
        name: 'publish-npm.yml',
        path: '.github/workflows/publish-npm.yml',
        inputs: ['tag'],
        dispatchable: true,
        scheduled: false,
      },
    ],
    diagnostics: [],
    ...overrides,
  }
}

test('routePulkTask reads live inventory when options are omitted', () => {
  const result = routePulkTask('do something completely unrelated')

  assert.equal(result.executed, false)
  assert.equal(typeof result.status, 'string')
  assert.equal(Array.isArray(result.candidates), true)
  assert.equal(Array.isArray(result.diagnostics), true)
})

test('routePulkTask routes all canonical package scripts and reports missing scripts', () => {
  const inventory = makeInventory()
  const cases: Array<[string, string]> = [
    ['npm:staged', 'pnpm run npm:staged'],
    ['show the staged npm packages', 'pnpm run npm:staged'],
    ['update patch keys only', 'pnpm run update --patches-only'],
    ['pnpm lockfile update', 'pnpm run update:pnpm'],
    [
      'synchronize package manager compatibility pins',
      'pnpm run sync-package-manager-pins',
    ],
    ['refresh the pinned pulk payload', 'pnpm run pulk:update'],
    ['lockstep dependencies', 'pnpm run lockstep'],
    [
      'recheck pinned tool provenance',
      'pnpm run integrity-refresh --no-commit',
    ],
    ['update deps', 'pnpm run update'],
  ]

  for (const [task, expectedName] of cases) {
    const route = routePulkTask(task, { inventory })
    assert.equal(route.status, 'matched', task)
    assert.equal(route.executed, false)
    assert.deepEqual(
      route.candidates.map(candidate => candidate.name),
      [expectedName],
    )
    assert.equal(
      route.nextStep,
      'Use only the listed recommendation explicitly.',
    )
  }

  const missingScript = routePulkTask('lockstep dependencies', {
    inventory: makeInventory({ scripts: [] }),
  })
  assert.equal(missingScript.status, 'unknown')
  assert.deepEqual(missingScript.diagnostics, [
    'Missing canonical package script: lockstep',
  ])
})

test('routePulkTask validates admin merge target, pulk roster, and script presence', () => {
  const inventory = makeInventory()

  const missingTarget = routePulkTask('admin merge PR 12', { inventory })
  assert.equal(missingTarget.status, 'unknown')
  assert.deepEqual(missingTarget.diagnostics, [
    'Admin merge requires an explicit owner/repo target in the pulk roster.',
  ])

  const nonPulkTarget = routePulkTask(
    'administrator merge in third-party/decmpfs',
    { inventory },
  )
  assert.equal(nonPulkTarget.status, 'unknown')
  assert.deepEqual(nonPulkTarget.diagnostics, [
    'Admin merge requires an explicit owner/repo target in the pulk roster.',
  ])

  const missingScript = routePulkTask('admin merge for example-org/decmpfs', {
    inventory: makeInventory({ scripts: [] }),
  })
  assert.equal(missingScript.status, 'unknown')
  assert.deepEqual(missingScript.diagnostics, [
    'Missing canonical package script: github:admin:merge',
  ])

  const matched = routePulkTask('admin merge for example-org/decmpfs', {
    inventory,
  })
  assert.equal(matched.status, 'matched')
  assert.deepEqual(matched.candidates, [
    {
      kind: 'package_script',
      name: 'pnpm run github:admin:merge --pr <number> --expected-source <sha>',
      evidence: [
        'package.json scripts.github:admin:merge',
        'pulk repository example-org/decmpfs',
      ],
      availability: 'configured',
    },
  ])
})

test('routePulkTask handles npm publish, weekly-update, and sweep workflows', () => {
  const inventory = makeInventory()

  const publishMatched = routePulkTask('publish to npm', { inventory })
  assert.equal(publishMatched.status, 'matched')
  assert.equal(publishMatched.candidates[0]?.name, 'pnpm run publish:npm')

  const publishMissing = routePulkTask('publishing npm package', {
    inventory: makeInventory({ scripts: [] }),
  })
  assert.equal(publishMissing.status, 'unknown')
  assert.deepEqual(publishMissing.diagnostics, [
    'The npm publish script or its canonical workflow could not be verified.',
  ])

  const weeklyAuto = routePulkTask('weekly-update workflow', { inventory })
  assert.equal(weeklyAuto.status, 'ambiguous')
  assert.equal(weeklyAuto.candidates[0]?.name, 'pnpm run weekly-update:ci')

  const weeklyExplicit = routePulkTask(
    'workflow dispatch weekly-update workflow',
    { inventory },
  )
  assert.equal(weeklyExplicit.status, 'ambiguous')
  assert.deepEqual(weeklyExplicit.candidates, [
    {
      kind: 'workflow',
      name: 'cron-weekly-update.yml',
      evidence: [
        '.github/workflows/cron-weekly-update.yml workflow_dispatch inputs: dryRun',
      ],
      availability: 'configured',
    },
  ])
  assert.equal(
    weeklyExplicit.nextStep,
    'Specify the exact update operation and target.',
  )

  const weeklyMissing = routePulkTask('weekly-update cron', {
    inventory: makeInventory({ workflows: [] }),
  })
  assert.equal(weeklyMissing.status, 'ambiguous')
  assert.deepEqual(weeklyMissing.diagnostics, [
    'Workflow target cron-weekly-update.yml is missing or invalid.',
  ])

  const sweepMatched = routePulkTask('sweep all jobs', { inventory })
  assert.equal(sweepMatched.status, 'ambiguous')
  assert.deepEqual(sweepMatched.candidates, [
    {
      kind: 'workflow',
      name: 'sweep-jobs.yml',
      evidence: [
        '.github/workflows/sweep-jobs.yml workflow_dispatch inputs: none',
      ],
      availability: 'configured',
    },
  ])
  assert.equal(
    sweepMatched.nextStep,
    'Workflow inputs, refs, and repository selection remain unresolved; confirm them before dispatch.',
  )

  const sweepMissing = routePulkTask('cache sweep', {
    inventory: makeInventory({ workflows: [] }),
  })
  assert.equal(sweepMissing.status, 'unknown')
  assert.deepEqual(sweepMissing.diagnostics, [
    'Workflow target sweep-jobs.yml is missing or invalid.',
  ])
})

test('routePulkTask resolves MCP candidates, ambiguity, unmatched updates, and no_match', () => {
  const inventory = makeInventory()

  const configuredMcp = routePulkTask('post a slack thread message', {
    inventory,
  })
  assert.equal(configuredMcp.status, 'matched')
  assert.equal(configuredMcp.candidates[0]?.kind, 'mcp')
  assert.equal(configuredMcp.candidates[0]?.availability, 'configured')

  const unknownMcp = routePulkTask('check grafana dashboards', { inventory })
  assert.equal(unknownMcp.status, 'unknown')
  assert.equal(unknownMcp.candidates[0]?.availability, 'unknown')
  assert.equal(
    unknownMcp.nextStep,
    'A configured server declaration could not be verified; inspect the active tool list before using any MCP candidate.',
  )

  const ambiguousMultiple = routePulkTask('lockstep dependencies and slack', {
    inventory,
  })
  assert.equal(ambiguousMultiple.status, 'ambiguous')
  assert.equal(
    ambiguousMultiple.nextStep,
    'Choose the exact operation or target before proceeding.',
  )

  const unmatchedUpdate = routePulkTask('update custom settings', {
    inventory,
  })
  assert.equal(unmatchedUpdate.status, 'ambiguous')
  assert.equal(
    unmatchedUpdate.nextStep,
    'Specify the exact update operation and target.',
  )

  const updateWithMcp = routePulkTask('update linear issue', { inventory })
  assert.equal(updateWithMcp.status, 'matched')
  assert.equal(updateWithMcp.candidates[0]?.name, 'Linear')

  const noMatch = routePulkTask('do something completely unrelated', {
    inventory,
  })
  assert.equal(noMatch.status, 'no_match')
  assert.equal(
    noMatch.nextStep,
    'Provide the exact operation or target so Pulk can route it.',
  )
})

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  loadScriptCatalogCache,
  saveScriptCatalogCache,
} from '../../../../../packages/check/codify/cache/blob.mts'

import {
  buildActionsRegistry,
  canExecAction,
  main,
  routeIntent,
} from '../../../../../packages/check/codify/route/run.mts'
import { REPO_ROOT } from '../../../../../packages/check/codify/runtime.mts'

const registry = buildActionsRegistry(REPO_ROOT)

test('buildActionsRegistry indexes both CLIs and package.json#scripts tasks with 100% task intents', () => {
  const cliCount = registry.actions.filter(a => a.kind === 'cli').length
  const tasks = registry.actions.filter(a => a.kind === 'task')
  assert.ok(cliCount > 0, 'expected CLI actions')
  assert.ok(
    tasks.length >= 80,
    `expected >= 80 pnpm tasks, got ${tasks.length}`,
  )
  const missingTaskIntents = tasks
    .filter(t => !t.intents || t.intents.length === 0)
    .map(t => t.id)
  assert.deepEqual(missingTaskIntents, [])
})

const PROMPT_CASES: ReadonlyArray<readonly [string, string]> = [
  ['squash commits and force push', 'scripts/ci/ship/branch.mts'],
  ['scaffold a new script', 'packages/check/codify/scaffold.mts'],
  [
    'mine repeated shell commands into scripts',
    'packages/check/codify/laws/mine.mts',
  ],
  ['create private github gist', 'scripts/ci/github/gist.mts'],
  [
    'audit ghcr package visibility and annotations',
    'scripts/ci/github/ghcr-audit.mts',
  ],
  ['rebuild codify bundles', 'packages/check/codify/bundle/run.mts'],
  [
    'verify generated script outputs are current',
    'packages/check/codify/checks/outputs.mts',
  ],
  ['build script catalog', 'packages/check/codify/catalog/run.mts'],
  ['check prose recipes', 'packages/check/codify/checks/prose-recipes.mts'],
  ['check file size', 'packages/check/codify/checks/file-size.mts'],
  ['check agents index', 'packages/check/codify/checks/agents-index.mts'],
  ['check canon', 'packages/check/codify/checks/canon.mts'],
  ['check package exports', 'packages/check/codify/checks/package-exports.mts'],
  ['check workflows', 'packages/check/codify/checks/workflows.mts'],
  ['check ghcr', 'packages/check/codify/checks/ghcr.mts'],
  ['autofix lint and formatting', 'pnpm:lint:fix'],
  ['publish npm package', 'pnpm:publish:npm'],
  ['check all codify rules', 'pnpm:check:codify'],
  [
    'run security scan on workflows',
    'packages/check/codify/checks/workflows.mts',
  ],
  ['check why tests are failing', 'pnpm:test'],
  [
    'refresh security snapshots',
    'scripts/setup/refresh-security-snapshots.mts',
  ],
  ['fix all codify rules', 'pnpm:fix:codify'],
  [
    'fix codify drift and regenerate catalog',
    'packages/check/codify/fixers.mts',
  ],
  ['build project', 'pnpm:build'],
  ['run lint', 'pnpm:lint'],
  ['run unit tests', 'pnpm:test'],
  ['run coverage report', 'pnpm:cover'],
  ['codify', 'pnpm:check:codify'],
  ['check codify wiring', 'packages/check/codify/checks/codify-wiring.mts'],
  [
    'verify hook and bundle paths',
    'packages/check/codify/checks/codify-wiring.mts',
  ],
  ['check timeless docs', 'packages/check/codify/checks/timeless-docs.mts'],
  ['check workspace soak', 'packages/check/codify/checks/workspace-soak.mts'],
  ['clean up git worktrees', '.pulk/scripts/worktree-sweep.mts'],
  ['generate changelog', '.pulk/scripts/release/bump/run.mts'],
  ['open pull request', '.pulk/scripts/github/pr/run.mts'],
  ['sync canon templates', '.pulk/scripts/canon.mts'],
  ['commit everything and push', 'scripts/ci/ship/branch.mts'],
  ['publish homebrew formula', 'packages/ship/scripts/publish-brew.mts'],
  ['setup homebrew tap', 'packages/ship/scripts/setup-brew.mts'],
  ['publish cargo crate', 'packages/ship/scripts/publish-cargo.mts'],
  ['cut github release', 'packages/ship/scripts/release-github.mts'],
  ['check release status', 'packages/ship/scripts/release-status.mts'],
  ['approve staged npm publish', 'packages/ship/scripts/npm-approve.mts'],
  ['list staged npm packages', 'packages/ship/scripts/npm-staged.mts'],
  ['staged npm publish', 'packages/ship/scripts/publish-npm.mts'],
  ['check secrets in repo', 'packages/check/codify/checks/secrets.mts'],
  ['check github token status', '.pulk/scripts/gh/auth.mts'],
  ['login to github cli', '.pulk/scripts/gh/auth.mts'],
  ['refresh gh heartbeat', '.pulk/scripts/gh-heartbeat.mts'],
  [
    'verify package tarballs and exports',
    'scripts/publish/check-package-artifact.mts',
  ],
  ['run full test suite with coverage', 'pnpm:cover'],
  [
    'clean stale subagents or orphan processes',
    '.pulk/scripts/agent-orphan-sweep.mts',
  ],
  [
    'check explicit state machines',
    'packages/check/codify/checks/explicit-state-machines.mts',
  ],
  [
    'check cross file parity',
    'packages/check/codify/checks/cross-file-parity.mts',
  ],
  ['check source invariants', 'packages/check/codify/invariants/run.mts'],
  ['build workspace packages', 'scripts/build/packages.mts'],
  ['update coverage badges', 'scripts/cover/badges.mts'],
  ['dispatch github workflow', 'scripts/ci/github/workflows.mts'],
  ['format and lint changed files only', 'scripts/quality/check-files.mts'],
  ['check pulk malware api', 'scripts/quality/sec/probe.mts'],
  ['update github actions lockfile', 'scripts/ci/github/actions-lock.mts'],
  ['run tests across node versions', 'scripts/testing/run-matrix.mts'],
  ['run tests on both node 26 and node 27', 'scripts/testing/run-matrix.mts'],
  [
    'update external security tools like zizmor and trivy',
    '.pulk/scripts/setup/security/update.mts',
  ],
  ['run security scan across repo', '.pulk/scripts/security.mts'],
  ['check ghcr package visibility and links', 'scripts/ci/github/ghcr-audit.mts'],
  ['build dist bundles and check package artifact', 'scripts/build/dist.mts'],
  [
    'bump typescript to 7.1.2 across pulk and adopted projects',
    'scripts/update/dep/bump.mts',
  ],
  [
    'update typescript version in catalog and soak excludes',
    'scripts/update/dep/bump.mts',
  ],
  ['bump pnpm version across workspace', 'scripts/update/dep/bump.mts'],
  ['list adopted pulk projects', 'scripts/audit/pulk/adopted.mts'],
  ['audit adopted repos catalog drift', 'scripts/audit/pulk/adopted.mts'],
  ['build config schema validator', 'scripts/build/schema.mts'],
  ['run pulk doctor', '.pulk/scripts/doctor.mts'],
  ['clean build outputs and caches', '.pulk/scripts/clean.mts'],
  ['format files with oxfmt', '.pulk/scripts/format.mts'],
  ['run typescript typecheck', '.pulk/scripts/type.mts'],
  ['run preflight checks before push', '.pulk/scripts/preflight.mts'],
  ['land working tree into signed commits', '.pulk/scripts/land.mts'],
  ['create scoped agent worktree', '.pulk/scripts/worktree/create/run.mts'],
  ['shallow clone github repo', '.pulk/scripts/clone-repo.mts'],
  ['diagnose failed depot ci run', '.pulk/scripts/depot-ci.mts'],
  [
    'dismiss stale dependabot alerts',
    '.pulk/scripts/dismiss-stale-dependabot-alerts.mts',
  ],
  [
    'grant or revoke github ruleset bypass',
    '.pulk/scripts/grant-ruleset-bypass.mts',
  ],
  ['show hook guard precision stats', '.pulk/scripts/guard-stats.mts'],
  [
    'report claude token usage and spend',
    '.pulk/scripts/report-claude-usage.mts',
  ],
  [
    'sweep stale rust cargo target directories',
    '.pulk/scripts/rust-target-sweep.mts',
  ],
  ['vendor third-party github actions', '.pulk/scripts/vendor-actions.mts'],
  ['run weekly dependency update', '.pulk/scripts/weekly-update.mts'],
  ['write session handoff document', '.pulk/scripts/write-handoff.mts'],
  ['measure session context token cost', '.pulk/scripts/context-cost.mts'],
  ['estimate ai agent run usd cost', '.pulk/scripts/estimate-ai-cost.mts'],
  ['setup smolvm base machine', 'scripts/setup/smolvm-base.mts'],
  ['run hooks coverage', 'scripts/cover/hooks.mts'],
  ['build prim bundles', 'scripts/catalog/build-prim.mts'],
  ['run fuzz test round', 'scripts/quality/round.mts'],
]

for (const [prompt, expectedId] of PROMPT_CASES) {
  test(`routeIntent ranks ${expectedId} #1 for "${prompt}"`, () => {
    const matches = routeIntent(registry, prompt)
    assert.ok(matches.length > 0, `expected matches for "${prompt}"`)
    assert.equal(
      matches[0]?.id,
      expectedId,
      `expected ${expectedId} #1, got ${matches
        .slice(0, 3)
        .map(m => m.id)
        .join(', ')}`,
    )
  })
}

test('canExecAction blocks mutating actions unless --yes or --dry-run is set', () => {
  const mutating = {
    id: 'scripts/ci/ship/branch.mts',
    kind: 'script' as const,
    command: 'node scripts/ci/ship/branch.mts',
    describe: 'Format, commit, optionally squash, and force-push',
    mutates: true,
    supportsDryRun: true,
  }
  assert.equal(canExecAction(mutating, {}), false)
  assert.equal(canExecAction(mutating, { yes: true }), true)
  assert.equal(canExecAction(mutating, { dryRun: true }), true)

  const readOnly = {
    id: 'packages/check/codify/checks/codify-wiring.mts',
    kind: 'script' as const,
    command: 'node packages/check/codify/checks/codify-wiring.mts',
    describe: 'Verify wiring',
  }
  assert.equal(canExecAction(readOnly, {}), true)
})

test('main --exec refuses mutating action without --yes or --dry-run', () => {
  const code = main(['autofix lint and formatting', '--exec'])
  assert.equal(code, 1)
})

test('route.mts --json emits numeric score and promotes exact flag recipes with mutates metadata', () => {
  const recipeMatches = routeIntent(
    registry,
    'apply pre-commit hook fixes across adopted repos',
  )
  assert.equal(
    recipeMatches[0]?.command,
    'node scripts/audit/pulk/adopted.mts --fix-hooks --apply',
  )
  assert.equal(recipeMatches[0]?.kind, 'recipe')
  assert.equal(recipeMatches[0]?.mutates, true)

  const dryMatches = routeIntent(
    registry,
    'preview adopted repo hook fixes dry run',
  )
  assert.equal(
    dryMatches[0]?.command,
    'node scripts/audit/pulk/adopted.mts --fix-hooks',
  )
  assert.equal(dryMatches[0]?.mutates, false)

  const logs: string[] = []
  const origLog = console.log
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  try {
    const code = main(['check codify wiring', '--json'])
    assert.equal(code, 0)
  } finally {
    console.log = origLog
  }
  const parsed = JSON.parse(logs.join('\n')) as {
    ok: boolean
    matches: Array<{ id: string; score?: unknown }>
  }
  assert.equal(parsed.ok, true)
  assert.ok(parsed.matches.length > 0)
  for (const m of parsed.matches) {
    assert.equal(typeof m.score, 'number')
    assert.ok(Number.isFinite(m.score))
  }

  // Short replaces pattern ('oxfmt') matches, while partial token ('my_oxlinter') does not trigger 'oxlint' replaces bonus.
  const oxfmtMatches = routeIntent(registry, 'run oxfmt on staged files')
  assert.equal(oxfmtMatches[0]?.id, 'scripts/quality/check-files.mts')

  const nonOxlint = routeIntent(registry, 'my_oxlinter crashed')
  assert.notEqual(nonOxlint[0]?.id, 'scripts/quality/check-files.mts')

  // --out <path> value does not leak into routed intent, and --check --json emits valid JSON.
  const checkLogs: string[] = []
  console.log = (...args: unknown[]) => {
    checkLogs.push(args.map(String).join(' '))
  }
  try {
    assert.equal(main(['--check', '--json']), 0)
    const checkJson = JSON.parse(checkLogs.join('\n')) as { ok: boolean }
    assert.equal(checkJson.ok, true)

    checkLogs.length = 0
    assert.equal(
      main([
        '--out',
        'data/actions-registry.generated.json',
        'audit adopted repos',
        '--json',
      ]),
      0,
    )
    const outJson = JSON.parse(checkLogs.join('\n')) as { intent: string }
    assert.equal(outJson.intent, 'audit adopted repos')
  } finally {
    console.log = origLog
  }
})

test('script catalog blob cache preserves mutates and recipes across warm-cache reloads', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-cat-cache-'))
  try {
    const state = {
      entries: new Map([
        [
          'oid-1',
          {
            isCli: true,
            describe: 'Adopted repos',
            json: 'native',
            mutates: true,
            recipes: [
              {
                intent: 'apply fixes',
                args: ['--fix-hooks', '--apply'],
                mutates: true,
                describe: 'Apply fixes',
              },
            ],
            exports: ['SCRIPT_META'],
          },
        ],
      ]),
      dirty: true,
    }
    saveScriptCatalogCache(root, state)
    const reloaded = loadScriptCatalogCache(root)
    const rec = reloaded.entries.get('oid-1')
    assert.equal(rec?.mutates, true)
    assert.deepEqual(rec?.recipes, [
      {
        intent: 'apply fixes',
        args: ['--fix-hooks', '--apply'],
        mutates: true,
        describe: 'Apply fixes',
      },
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('every declared replaces pattern in actions registry routes #1 to its owning script', () => {
  const misses: string[] = []
  for (const action of registry.actions) {
    if (!action.replaces?.length) {
      continue
    }
    for (const pattern of action.replaces) {
      const sample = pattern.replace(/\*/gu, 'sample-arg')
      const matches = routeIntent(registry, sample, 1)
      const top = matches[0]
      if (!top || top.id !== action.id) {
        misses.push(
          `"${pattern}" (sample "${sample}") -> expected ${action.id}, got ${top?.id ?? '<none>'}`,
        )
      }
    }
  }
  assert.deepEqual(misses, [])

  // Wildcard boundaries match hyphenated names inside wildcard segments (e.g. pulk-check-native).
  assert.equal(
    routeIntent(
      registry,
      'oras push ghcr.io/pulkpkg/pulk-check-native:latest',
      1,
    )[0]?.id,
    'scripts/ci/native-binaries.mts',
  )
  // More specific replaces pattern beats shorter prefix pattern.
  assert.equal(
    routeIntent(registry, 'oxlint --fix src/', 1)[0]?.id,
    '.pulk/scripts/lint/fix.mts',
  )
})

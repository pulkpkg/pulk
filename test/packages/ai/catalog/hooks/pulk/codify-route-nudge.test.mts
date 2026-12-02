import assert from 'node:assert/strict'
import { test } from 'node:test'

import { check } from '../../../../../../packages/ai/catalog/hooks/pulk/codify-route-nudge/index.mts'

test('codify-route-nudge emits top.action.command instead of pnpm run pnpm:...', () => {
  const result = check({ prompt: 'check all code-is-law rules' })
  assert.ok(result, 'expected a hook notification for high-confidence prompt')
  const serialized = JSON.stringify(result)
  assert.doesNotMatch(serialized, /pnpm run pnpm:/)
  assert.match(serialized, /Run: `[^`]+`/)
})

test('codify-route-nudge intercepts raw shell commands declared in replaces:', () => {
  const cases: ReadonlyArray<readonly [string, RegExp]> = [
    ['run git commit --amend and push', /ship-branch\.mts/],
    ['run git rebase on this branch', /ship-branch\.mts/],
    [
      'run npm view uuid time to check versions',
      /(?:npm-soak-target|bump)\.mts/,
    ],
    ['check pnpm outdated across workspace', /bump\.mts/],
    ['call gh api graphql to resolve thread', /bugbot-threads\.mts/],
    ['run gh release create v1.0.0', /release-github\.mts/],
    ['run gh workflow run ci.yml now', /workflows\.mts/],
    ['run gh run list on main', /workflows\.mts/],
    ['run gh run cancel 12345', /workflows\.mts/],
    ['run git describe --tags to check release', /release-status\.mts/],
    ['run gitleaks detect on this repo', /secret\/report\.mts/],
    ['run svgo -f assets/icons', /image\/optim\/svg\.mts/],
    ['run actionlint on workflow files', /check-workflows\.mts/],
    ['run shellcheck on scripts', /check-shell-scripts\.mts/],
    ['run hadolint on Dockerfile', /check-docker-hygiene\.mts/],
    ['run ast-grep scan across src', /check-ast-grep-config\.mts/],
    ['run sg scan over source files', /source-invariants\.mts/],
    ['run publint to verify exports', /check-package-exports\.mts/],
    ['run tsc --noEmit to check types', /\.pulk\/scripts\/type\.mts/],
    ['run cargo clean to reclaim disk', /rust-target-sweep\.mts/],
    ['run gh repo clone org/repo', /clone-repo\.mts/],
    ['run gh cache delete old-key', /workflow\/caches\/prune\.mts/],
    ['run trivy fs over repository', /\.pulk\/scripts\/security\.mts/],
    ['run pnpm stage list to inspect stages', /npm-staged\.mts/],
    ['run cargo build --release for crates', /build\/cargo\/run\.mts/],
  ]
  for (const [prompt, expectedCmd] of cases) {
    const result = check({ prompt })
    assert.ok(result, `expected route-nudge for "${prompt}"`)
    assert.match(
      JSON.stringify(result),
      expectedCmd,
      `expected "${prompt}" to route to ${expectedCmd}`,
    )
  }
})

test('codify-route-nudge surfaces matched recipes, mutates, and supportsDryRun metadata', () => {
  const recipeHit = check({
    prompt: 'preview codify autofixes without writing',
  })
  assert.ok(recipeHit, 'expected nudge for exact recipe prompt')
  const recipeText = JSON.stringify(recipeHit)
  assert.match(recipeText, /Matched recipe/)
  assert.match(recipeText, /fixers\.mts --dry-run --json/)
  assert.match(recipeText, /mutates: false \(read-only\)/)
  assert.match(recipeText, /supportsDryRun: true/)

  const cliHit = check({
    prompt: 'generate code-is-law impact scorecard',
  })
  assert.ok(cliHit, 'expected nudge for scorecard CLI prompt')
  const cliText = JSON.stringify(cliHit)
  assert.match(cliText, /Recipes:/)
  assert.match(cliText, /--sarif/)
})

test('codify-route-nudge rejects unrelated negative prompts without false nudges', () => {
  const negatives = [
    'bake a sourdough bread recipe',
    'what is the weather in tokyo',
    'explain how quicksort works in python',
    'design a postgres schema for invoicing',
    'write a haiku about autumn leaves',
    'debug my css flexbox layout alignment',
  ]
  for (const prompt of negatives) {
    assert.equal(
      check({ prompt }),
      undefined,
      `expected no nudge for negative prompt "${prompt}"`,
    )
  }
})

test('codify-route-nudge routes operator action prompts to operator CLIs instead of internal checkers', () => {
  const cases: ReadonlyArray<readonly [string, RegExp]> = [
    ['verify anonymous ghcr pull', /scripts\/github\/ghcr-audit\.mts/],
    ['format rust crate', /scripts\/quality\/rust\.mts/],
    ['rebuild local pulk-guard', /scripts\/setup\/refresh-local-guard\.mts/],
    ['bootstrap local dev tools', /\.pulk\/scripts\/setup\/index\.mts/],
    [
      'run command in clean environment without proxy or shims',
      /scripts\/env\/clean-exec\.mts/,
    ],
  ]
  for (const [prompt, expected] of cases) {
    const result = check({ prompt })
    assert.ok(result, `expected nudge for "${prompt}"`)
    const text = JSON.stringify(result)
    assert.match(text, expected)
    assert.doesNotMatch(text, /\.pulk\/scripts\/check\//)
  }
})

/**
 * @file Golden intent-routing benchmark (positive top-1 cases + negative
 *   no-match rejection cases) used both by unit tests and by
 *   `check-codify-floor.mts` (`minRoutingAccuracyPct`) to prevent routing
 *   and false-nudge regressions across canonical repository CLIs and tasks.
 */

import {
  routeIntent,
  routeIntentWithScores,
  selectConfidentMatch,
} from './run.mts'
import type { ActionsRegistry } from './run.mts'

export interface GoldenRouteCase {
  readonly prompt: string
  /**
   * Expected top-1 action id for positive cases, or `null` for negative
   * ("no-match") cases that must NOT produce a confident match.
   */
  readonly expectedId: string | null
}

export const GOLDEN_ROUTING_PROMPTS: readonly GoldenRouteCase[] = [
  {
    prompt: 'check broken script imports',
    expectedId: 'packages/check/codify/checks/script-imports.mts',
  },
  {
    prompt: 'check codify floor coverage ratchet',
    expectedId: 'packages/check/codify/checks/codify-floor.mts',
  },
  {
    prompt: 'ratchet codify floor baseline',
    expectedId: 'packages/check/codify/checks/codify-floor.mts --write-baseline',
  },
  {
    prompt: 'route intent to canonical cli script',
    expectedId: 'packages/check/codify/route/run.mts',
  },
  {
    prompt: 'generate codify impact scorecard',
    expectedId: 'packages/check/codify/scorecard.mts',
  },
  {
    prompt: 'emit codify scorecard as sarif',
    expectedId: 'packages/check/codify/scorecard.mts --sarif',
  },
  {
    prompt: 'run codify checks on changed files only',
    expectedId: 'packages/check/codify/run.mts --changed-only',
  },
  {
    prompt: 'preview codify autofixes without writing',
    expectedId: 'packages/check/codify/fixers.mts --dry-run --json',
  },
  {
    prompt: 'check declarative config rule packs',
    expectedId: 'packages/check/codify/rules/packs.mts',
  },
  {
    prompt: 'audit upstream law registries',
    expectedId: 'packages/check/codify/laws/registry.mts',
  },
  {
    prompt: 'scaffold a new script',
    expectedId: 'packages/check/codify/scaffold.mts',
  },
  {
    prompt: 'mine repeated shell commands into scripts',
    expectedId: 'packages/check/codify/laws/mine.mts',
  },
  {
    prompt: 'rebuild codify bundles',
    expectedId: 'packages/check/codify/bundle/run.mts',
  },
  {
    prompt: 'verify generated script outputs are current',
    expectedId: 'packages/check/codify/checks/outputs.mts',
  },
  {
    prompt: 'build script catalog',
    expectedId: 'packages/check/codify/catalog/run.mts',
  },
  {
    prompt: 'check all codify rules',
    expectedId: 'pnpm:check:codify',
  },
  {
    prompt: 'fix all codify rules',
    expectedId: 'pnpm:fix:codify',
  },
  {
    prompt: 'check codify wiring',
    expectedId: 'packages/check/codify/checks/codify-wiring.mts',
  },
  {
    prompt: 'check workflows',
    expectedId: 'packages/check/codify/checks/workflows.mts',
  },
  {
    prompt: 'check prose recipes',
    expectedId: 'packages/check/codify/checks/prose-recipes.mts',
  },
  {
    prompt: 'check secrets in repo',
    expectedId: 'packages/check/codify/checks/secrets.mts',
  },
  {
    prompt: 'check workspace soak',
    expectedId: 'packages/check/codify/checks/workspace-soak.mts',
  },
  {
    prompt: 'check explicit state machines',
    expectedId: 'packages/check/codify/checks/explicit-state-machines.mts',
  },
  {
    prompt: 'check cross file parity',
    expectedId: 'packages/check/codify/checks/cross-file-parity.mts',
  },
  {
    prompt: 'squash commits and force push',
    expectedId: 'scripts/ci/ship/branch.mts',
  },
  {
    prompt: 'open pull request',
    expectedId: '.pulk/scripts/github/pr/run.mts',
  },
  {
    prompt: 'create private github gist',
    expectedId: 'scripts/ci/github/gist.mts',
  },
  {
    prompt: 'audit ghcr package visibility and annotations',
    expectedId: 'scripts/ci/github/ghcr-audit.mts',
  },
  {
    prompt: 'dispatch github workflow',
    expectedId: 'scripts/ci/github/workflows.mts',
  },
  {
    prompt: 'update github actions lockfile',
    expectedId: 'scripts/ci/github/actions-lock.mts',
  },
  {
    prompt: 'clean up git worktrees',
    expectedId: '.pulk/scripts/worktree-sweep.mts',
  },
  {
    prompt: 'create scoped agent worktree',
    expectedId: '.pulk/scripts/worktree/create/run.mts',
  },
  {
    prompt: 'land working tree into signed commits',
    expectedId: '.pulk/scripts/land.mts',
  },
  {
    prompt: 'shallow clone github repo',
    expectedId: '.pulk/scripts/clone-repo.mts',
  },
  {
    prompt: 'autofix lint and formatting',
    expectedId: 'pnpm:lint:fix',
  },
  {
    prompt: 'run unit tests',
    expectedId: 'pnpm:test',
  },
  {
    prompt: 'run coverage report',
    expectedId: 'pnpm:cover',
  },
  {
    prompt: 'build project',
    expectedId: 'pnpm:build',
  },
  {
    prompt: 'format and lint changed files only',
    expectedId: 'scripts/quality/check-files.mts',
  },
  {
    prompt: 'run typescript typecheck',
    expectedId: '.pulk/scripts/type.mts',
  },
  {
    prompt: 'run preflight checks before push',
    expectedId: '.pulk/scripts/preflight.mts',
  },
  {
    prompt: 'run pulk doctor',
    expectedId: '.pulk/scripts/doctor.mts',
  },
  {
    prompt: 'publish npm package',
    expectedId: 'pnpm:publish:npm',
  },
  {
    prompt: 'publish homebrew formula',
    expectedId: 'packages/ship/scripts/publish-brew.mts',
  },
  {
    prompt: 'publish cargo crate',
    expectedId: 'packages/ship/scripts/publish-cargo.mts',
  },
  {
    prompt: 'cut github release',
    expectedId: 'packages/ship/scripts/release-github.mts',
  },
  {
    prompt: 'check release status',
    expectedId: 'packages/ship/scripts/release-status.mts',
  },
  {
    prompt: 'approve staged npm publish',
    expectedId: 'packages/ship/scripts/npm-approve.mts',
  },
  {
    prompt: 'run security scan across repo',
    expectedId: '.pulk/scripts/security.mts',
  },
  {
    prompt: 'sync canon templates',
    expectedId: '.pulk/scripts/canon.mts',
  },
  // Expanded operator CLI, recipe, and curated pnpm task cases
  {
    prompt: 'verify anonymous ghcr pull',
    expectedId:
      'scripts/ci/github/ghcr-audit.mts --verify-pull pulkpkg/pulk/security-tools:latest --json',
  },
  {
    prompt: 'format rust crate',
    expectedId: 'scripts/quality/rust.mts',
  },
  {
    prompt: 'format rust crate with cargo fmt',
    expectedId: 'scripts/quality/rust.mts --fmt',
  },
  {
    prompt: 'lint rust crate with cargo clippy',
    expectedId: 'scripts/quality/rust.mts --clippy',
  },
  {
    prompt: 'run rust crate unit tests',
    expectedId: 'scripts/quality/rust.mts --test',
  },
  {
    prompt: 'rebuild local pulk-guard',
    expectedId: 'scripts/setup/refresh-local-guard.mts',
  },
  {
    prompt: 'check github workflow run status',
    expectedId: 'scripts/ci/github/workflows.mts --status --json',
  },
  {
    prompt: 'view failed github workflow run logs',
    expectedId: 'scripts/ci/github/workflows.mts --log-failed',
  },
  {
    prompt: 'dispatch and watch github workflows sequentially',
    expectedId: 'scripts/ci/github/workflows.mts --sequential --watch',
  },
  {
    prompt: 'run command in clean environment without proxy or shims',
    expectedId: 'scripts/env/clean-exec.mts',
  },
  {
    prompt: 'sync runner images across repo ship variables and templates',
    expectedId: '.pulk/scripts/update/runner-images.mts --sync-all',
  },
  {
    prompt: 'bootstrap local dev tools',
    expectedId: '.pulk/scripts/setup/index.mts',
  },
  {
    prompt: 'verify bundle v8 deopt proof',
    expectedId: 'pnpm:canon:perf',
  },
  {
    prompt: 'run security scanner tests',
    expectedId: 'pnpm:test:scanners',
  },
  {
    prompt: 'check generated logo freshness',
    expectedId: 'pnpm:assets:logo:check',
  },
  {
    prompt: 'plan azure artifact signing oidc',
    expectedId: '.pulk/scripts/registry/azure/artifact-signing.mts',
  },
  {
    prompt: 'inspect apple github actions secrets',
    expectedId:
      '.pulk/scripts/registry/apple/repo-signing.mts secrets --scope org --org example-org --json',
  },
  {
    prompt: 'sign windows pe binaries with azure artifact signing',
    expectedId: '.pulk/scripts/windows/sign.mts',
  },
  {
    prompt: 'sign and notarize macos binaries in ci',
    expectedId: '.pulk/scripts/apple/ci-sign.mts',
  },
  {
    prompt: 'check binary signing invariants',
    expectedId: 'packages/check/codify/checks/binary-signing.mts',
  },
  // Negative ("no-match") cases: must NOT trigger a confident match
  {
    prompt: 'bake a sourdough bread recipe',
    expectedId: null,
  },
  {
    prompt: 'what is the weather in tokyo',
    expectedId: null,
  },
  {
    prompt: 'explain how quicksort works in python',
    expectedId: null,
  },
  {
    prompt: 'design a postgres schema for invoicing',
    expectedId: null,
  },
  {
    prompt: 'write a haiku about autumn leaves',
    expectedId: null,
  },
  {
    prompt: 'debug my css flexbox layout alignment',
    expectedId: null,
  },
  {
    prompt: 'summarize this meeting transcript',
    expectedId: null,
  },
  {
    prompt: 'configure kubernetes ingress tls certificates',
    expectedId: null,
  },
  {
    prompt: 'migrate postgres database tables to mysql',
    expectedId: null,
  },
  {
    prompt: 'deploy aws lambda terraform stack',
    expectedId: null,
  },
] as const

export interface RoutingAccuracyReport {
  readonly total: number
  readonly passed: number
  readonly positiveTotal: number
  readonly negativeTotal: number
  readonly accuracyPct: number
  readonly misses: ReadonlyArray<{
    readonly prompt: string
    readonly expectedId: string | null
    readonly actualId: string | undefined
  }>
}

export function evaluateRoutingAccuracy(
  registry: ActionsRegistry,
  cases: readonly GoldenRouteCase[] = GOLDEN_ROUTING_PROMPTS,
): RoutingAccuracyReport {
  const misses: Array<{
    prompt: string
    expectedId: string | null
    actualId: string | undefined
  }> = []
  let passed = 0
  let positiveTotal = 0
  let negativeTotal = 0
  for (let i = 0, { length } = cases; i < length; i += 1) {
    const item = cases[i]!
    if (item.expectedId === null) {
      negativeTotal += 1
      const confident = selectConfidentMatch(
        routeIntentWithScores(registry, item.prompt, 5),
      )
      if (!confident) {
        passed += 1
      } else {
        misses.push({
          prompt: item.prompt,
          expectedId: null,
          actualId: confident.action.id,
        })
      }
    } else {
      positiveTotal += 1
      const top = routeIntent(registry, item.prompt, 1)[0]
      if (top?.id === item.expectedId) {
        passed += 1
      } else {
        misses.push({
          prompt: item.prompt,
          expectedId: item.expectedId,
          actualId: top?.id,
        })
      }
    }
  }
  const accuracyPct =
    cases.length === 0
      ? 100
      : Number(((passed / cases.length) * 100).toFixed(1))
  return {
    total: cases.length,
    passed,
    positiveTotal,
    negativeTotal,
    accuracyPct,
    misses,
  }
}

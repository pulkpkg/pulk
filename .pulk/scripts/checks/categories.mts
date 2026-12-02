import { advisoryStep, exclusiveStep, run } from './steps.mts'
import type { CheckStep } from './steps.mts'

export type CheckCategory = 'coverage' | 'deps' | 'hooks' | 'quality' | 'types'

export function parseCheckCategory(
  args: readonly string[],
): CheckCategory | undefined {
  const selections = args.filter(arg => arg.startsWith('--category='))
  if (selections.length === 0) {
    return undefined
  }
  const value = selections[0]?.slice('--category='.length)
  if (
    selections.length !== 1 ||
    (value !== 'coverage' &&
      value !== 'deps' &&
      value !== 'hooks' &&
      value !== 'quality' &&
      value !== 'types')
  ) {
    throw new Error(
      'Invalid check category. Where: --category. Wanted: coverage, deps, hooks, quality, or types. Fix: select one supported category.',
    )
  }
  return value
}

export function buildTypeCheckSteps(): CheckStep[] {
  return [exclusiveStep(['.pulk/scripts/type.mts'], { runner: run })]
}

export function buildDependencyCheckSteps(): CheckStep[] {
  return [
    () => run('node', ['.pulk/scripts/check/workspace-installation.mts']),
    () => run('node', ['.pulk/scripts/check/pulk-soak-exclude-parity.mts']),
    () =>
      run('node', ['.pulk/scripts/check/pulk-pins-are-never-lowered.mts']),
    () =>
      run('node', [
        '.pulk/scripts/check/baseline-catalog-deps-are-covered.mts',
      ]),
    () => run('node', ['.pulk/scripts/check/static-imports-are-declared.mts']),
    () => run('node', ['.pulk/scripts/check/dedup-patches-are-justified.mts']),
    () => run('node', ['.pulk/scripts/check/dependencies-are-deduped.mts']),
    () =>
      run('node', [
        '.pulk/scripts/check/dependency-specs-are-registry-or-workspace.mts',
      ]),
    () => run('node', ['.pulk/scripts/check/external-tools-are-sorted.mts']),
    () => run('node', ['.pulk/scripts/check/uv-lockfiles-are-current.mts']),
    () =>
      run('node', ['.pulk/scripts/check/skillspector-pin-is-consistent.mts']),
    () => run('node', ['.pulk/scripts/check/vite-is-rolldown-native.mts']),
  ]
}

export function buildHookCheckSteps(): CheckStep[] {
  const commands = [
    ['.pulk/scripts/setup/hook-snapshot.mts', '--no-wire'],
    ['.pulk/scripts/check/hook-snapshot-is-wired.mts'],
    ['.pulk/scripts/check/hook-bundle-build-is-clean.mts'],
    ['.pulk/scripts/check/hook-registry-is-current.mts'],
    ['.pulk/scripts/check/dispatch-table-is-current.mts'],
    ['.pulk/scripts/check/dispatch-artifacts-are-rebuilt.mts'],
    ['.pulk/scripts/check/dispatch-matchers-cover-hook-tools.mts'],
  ]
  return commands.map(args => exclusiveStep(args, { runner: run }))
}

export function buildCoverageCheckSteps(): CheckStep[] {
  const commands = [
    '.pulk/scripts/check/coverage-lanes-are-wired.mts',
    '.pulk/scripts/check/coverage-thresholds-are-ratcheted.mts',
    '.pulk/scripts/check/added-statements-are-covered.mts',
    '.pulk/scripts/check/coverage-config-is-consolidated.mts',
    '.pulk/scripts/check/coverage-badge-is-current.mts',
    '.pulk/scripts/check/coverage-exclusions-are-documented.mts',
  ]
  return commands.map(scriptPath => advisoryStep([scriptPath]))
}

export function buildQualityCheckSteps(): CheckStep[] {
  const commands = [
    ['.pulk/scripts/check/long-doc-sections-are-folded.mts'],
    ['.pulk/scripts/check/source-module-names-are-domain-nouns.mts'],
    ['.pulk/scripts/check/shared-modules-are-named-util.mts'],
    ['.pulk/scripts/check/doc-references-resolve.mts'],
    ['.pulk/scripts/check/pnpm-run-citations-resolve.mts'],
    ['.pulk/scripts/check/docs-file-references-resolve.mts'],
    ['.pulk/scripts/check/skill-delegations-resolve.mts'],
    ['.pulk/scripts/check/mcp-client-configs-are-current.mts'],
    ['.pulk/scripts/check/thin-untracks-are-recoverable.mts', '--quiet'],
    ['.pulk/scripts/gen/llms-txt.mts', '--check', '--quiet'],
    ['.pulk/scripts/check/tests-are-mirror-named.mts', '--strict', '--quiet'],
    ['.pulk/scripts/check/agent/md/fits-the-project-doc-budget.mts'],
    ['.pulk/scripts/check/options-objects-are-last.mts'],
  ]
  return commands.map(advisoryStep)
}

export function buildCategorySteps(category: CheckCategory): CheckStep[] {
  switch (category) {
    case 'coverage':
      return buildCoverageCheckSteps()
    case 'deps':
      return buildDependencyCheckSteps()
    case 'hooks':
      return buildHookCheckSteps()
    case 'quality':
      return buildQualityCheckSteps()
    case 'types':
      return buildTypeCheckSteps()
  }
}

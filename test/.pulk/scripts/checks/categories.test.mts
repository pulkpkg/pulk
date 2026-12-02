import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const MOCK_KEY = Symbol.for('pulk.test.checksCategoriesMocks')

interface RecordedCall {
  cmd: string
  cmdArgs: string[]
}

interface CategoriesMockState {
  advisoryCalls: string[][]
  exclusiveCalls: string[][]
  runCalls: RecordedCall[]
}

const mockState: CategoriesMockState = {
  advisoryCalls: [],
  exclusiveCalls: [],
  runCalls: [],
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = mockState

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === 'mock:checks-steps') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.checksCategoriesMocks')]
          export async function run(cmd, cmdArgs) {
            state.runCalls.push({ cmd, cmdArgs })
            return {
              label: cmdArgs[0] ?? cmd,
              ms: 1,
              ok: true,
              output: '',
            }
          }
          export function exclusiveStep(cmdArgs, options = {}) {
            state.exclusiveCalls.push(cmdArgs)
            const runner = options.runner ?? run
            return Object.assign(() => runner('node', cmdArgs), {
              exclusive: true,
            })
          }
          export function advisoryStep(cmdArgs) {
            state.advisoryCalls.push(cmdArgs)
            return Object.assign(() => run('node', cmdArgs), {
              advisory: true,
            })
          }
        `,
      }
    }
    return nextLoad(url, context)
  },
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith('/.pulk/scripts/checks/categories.mts') &&
      specifier === './steps.mts'
    ) {
      return { shortCircuit: true, url: 'mock:checks-steps' }
    }
    return nextResolve(specifier, context)
  },
})

const {
  buildCategorySteps,
  buildCoverageCheckSteps,
  buildDependencyCheckSteps,
  buildHookCheckSteps,
  buildQualityCheckSteps,
  buildTypeCheckSteps,
  parseCheckCategory,
} = await import('../../../../.pulk/scripts/checks/categories.mts')

test.after(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[MOCK_KEY]
  hooks.deregister()
})

function resetCalls() {
  mockState.advisoryCalls = []
  mockState.exclusiveCalls = []
  mockState.runCalls = []
}

test('parseCheckCategory returns undefined when --category= is absent', () => {
  assert.equal(parseCheckCategory([]), undefined)
  assert.equal(parseCheckCategory(['--all', '--fix']), undefined)
})

test('parseCheckCategory parses every supported category', () => {
  for (const category of [
    'coverage',
    'deps',
    'hooks',
    'quality',
    'types',
  ] as const) {
    assert.equal(
      parseCheckCategory(['--fix', `--category=${category}`]),
      category,
    )
  }
})

test('parseCheckCategory rejects multiple or unsupported --category flags', () => {
  assert.throws(
    () => parseCheckCategory(['--category=deps', '--category=types']),
    /Invalid check category/,
  )
  assert.throws(
    () => parseCheckCategory(['--category=deps', '--category=deps']),
    /Invalid check category/,
  )
  assert.throws(
    () => parseCheckCategory(['--category=unknown']),
    /Invalid check category/,
  )
  assert.throws(
    () => parseCheckCategory(['--category=']),
    /Invalid check category/,
  )
})

test('buildTypeCheckSteps and buildCategorySteps("types") create exclusive type check step', async () => {
  resetCalls()
  const direct = buildTypeCheckSteps()
  const viaSwitch = buildCategorySteps('types')
  assert.equal(direct.length, 1)
  assert.equal(viaSwitch.length, 1)
  assert.equal(direct[0]?.exclusive, true)
  assert.equal(viaSwitch[0]?.exclusive, true)

  const res = await viaSwitch[0]!()
  assert.equal(res.ok, true)
  assert.deepEqual(mockState.exclusiveCalls, [
    ['.pulk/scripts/type.mts'],
    ['.pulk/scripts/type.mts'],
  ])
  assert.deepEqual(mockState.runCalls, [
    { cmd: 'node', cmdArgs: ['.pulk/scripts/type.mts'] },
  ])
})

test('buildDependencyCheckSteps and buildCategorySteps("deps") invoke all 12 dependency checks', async () => {
  resetCalls()
  const direct = buildDependencyCheckSteps()
  const viaSwitch = buildCategorySteps('deps')
  assert.equal(direct.length, 12)
  assert.equal(viaSwitch.length, 12)

  for (const step of viaSwitch) {
    assert.equal(step.exclusive, undefined)
    assert.equal(step.advisory, undefined)
    const res = await step()
    assert.equal(res.ok, true)
  }

  assert.deepEqual(
    mockState.runCalls.map(c => [c.cmd, ...c.cmdArgs]),
    [
      ['node', '.pulk/scripts/check/workspace-installation.mts'],
      ['node', '.pulk/scripts/check/pulk-soak-exclude-parity.mts'],
      ['node', '.pulk/scripts/check/pulk-pins-are-never-lowered.mts'],
      ['node', '.pulk/scripts/check/baseline-catalog-deps-are-covered.mts'],
      ['node', '.pulk/scripts/check/static-imports-are-declared.mts'],
      ['node', '.pulk/scripts/check/dedup-patches-are-justified.mts'],
      ['node', '.pulk/scripts/check/dependencies-are-deduped.mts'],
      [
        'node',
        '.pulk/scripts/check/dependency-specs-are-registry-or-workspace.mts',
      ],
      ['node', '.pulk/scripts/check/external-tools-are-sorted.mts'],
      ['node', '.pulk/scripts/check/uv-lockfiles-are-current.mts'],
      ['node', '.pulk/scripts/check/skillspector-pin-is-consistent.mts'],
      ['node', '.pulk/scripts/check/vite-is-rolldown-native.mts'],
    ],
  )
})

test('buildHookCheckSteps and buildCategorySteps("hooks") create 7 exclusive hook steps', async () => {
  resetCalls()
  const direct = buildHookCheckSteps()
  const viaSwitch = buildCategorySteps('hooks')
  assert.equal(direct.length, 7)
  assert.equal(viaSwitch.length, 7)

  for (const step of viaSwitch) {
    assert.equal(step.exclusive, true)
    await step()
  }

  assert.deepEqual(
    mockState.runCalls.map(c => c.cmdArgs),
    [
      ['.pulk/scripts/setup/hook-snapshot.mts', '--no-wire'],
      ['.pulk/scripts/check/hook-snapshot-is-wired.mts'],
      ['.pulk/scripts/check/hook-bundle-build-is-clean.mts'],
      ['.pulk/scripts/check/hook-registry-is-current.mts'],
      ['.pulk/scripts/check/dispatch-table-is-current.mts'],
      ['.pulk/scripts/check/dispatch-artifacts-are-rebuilt.mts'],
      ['.pulk/scripts/check/dispatch-matchers-cover-hook-tools.mts'],
    ],
  )
})

test('buildCoverageCheckSteps and buildCategorySteps("coverage") create 6 advisory coverage steps', async () => {
  resetCalls()
  const direct = buildCoverageCheckSteps()
  const viaSwitch = buildCategorySteps('coverage')
  assert.equal(direct.length, 6)
  assert.equal(viaSwitch.length, 6)

  for (const step of viaSwitch) {
    assert.equal(step.advisory, true)
    await step()
  }

  assert.deepEqual(
    mockState.runCalls.map(c => c.cmdArgs),
    [
      ['.pulk/scripts/check/coverage-lanes-are-wired.mts'],
      ['.pulk/scripts/check/coverage-thresholds-are-ratcheted.mts'],
      ['.pulk/scripts/check/added-statements-are-covered.mts'],
      ['.pulk/scripts/check/coverage-config-is-consolidated.mts'],
      ['.pulk/scripts/check/coverage-badge-is-current.mts'],
      ['.pulk/scripts/check/coverage-exclusions-are-documented.mts'],
    ],
  )
})

test('buildQualityCheckSteps and buildCategorySteps("quality") create 13 advisory quality steps', async () => {
  resetCalls()
  const direct = buildQualityCheckSteps()
  const viaSwitch = buildCategorySteps('quality')
  assert.equal(direct.length, 13)
  assert.equal(viaSwitch.length, 13)

  for (const step of viaSwitch) {
    assert.equal(step.advisory, true)
    await step()
  }

  assert.deepEqual(
    mockState.runCalls.map(c => c.cmdArgs),
    [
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
      [
        '.pulk/scripts/check/tests-are-mirror-named.mts',
        '--strict',
        '--quiet',
      ],
      ['.pulk/scripts/check/agent/md/fits-the-project-doc-budget.mts'],
      ['.pulk/scripts/check/options-objects-are-last.mts'],
    ],
  )
})

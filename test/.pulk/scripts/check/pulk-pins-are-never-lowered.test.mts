import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { after, afterEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import type { PinDowngrade } from '../../../../.pulk/scripts/lib/catalog-pin-floor.mts'
import type { CatalogPair } from '../../../../.pulk/scripts/lib/catalog-diff.mts'
import type { ScriptMeta } from '../../../../.pulk/scripts/process/main/run.mts'

interface PulkPinsMockState {
  catalogsForDowngradeCheck: () => Promise<CatalogPair | undefined>
  debugCalls: Array<{ args: unknown[]; ns: string }>
  errors: string[]
  getCatalogHold: (name: string) => undefined
  infos: string[]
  runMainCalls: Array<{ fn: () => Promise<number> | number; meta: ScriptMeta }>
}

const MOCK_KEY = Symbol.for('pulk.test.pulkPinsAreNeverLowered.mocks')
const SCRIPTS_DIR = path.resolve(
  import.meta.dirname,
  '../../../../.pulk/scripts',
)
const TARGET_URL = pathToFileURL(
  path.join(SCRIPTS_DIR, 'check/pulk-pins-are-never-lowered.mts'),
).href
const CATALOG_PIN_FLOOR_URL = pathToFileURL(
  path.join(SCRIPTS_DIR, 'lib/catalog-pin-floor.mts'),
).href

const mockState: PulkPinsMockState = {
  catalogsForDowngradeCheck: async () => undefined,
  debugCalls: [],
  errors: [],
  getCatalogHold: () => undefined,
  infos: [],
  runMainCalls: [],
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = mockState

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === 'mock:pulk-pins-script-output') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.pulkPinsAreNeverLowered.mocks')]
          export function getScriptLogger() {
            return {
              error: msg => state.errors.push(String(msg)),
              fail: msg => state.errors.push(String(msg)),
              info: msg => state.infos.push(String(msg)),
              log: msg => state.infos.push(String(msg)),
              warn: msg => state.errors.push(String(msg)),
            }
          }
        `,
      }
    }
    if (url === 'mock:pulk-pins-debug') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.pulkPinsAreNeverLowered.mocks')]
          export function debugNs(ns, ...args) {
            state.debugCalls.push({ args, ns })
          }
        `,
      }
    }
    if (url === 'mock:pulk-pins-catalog-diff') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.pulkPinsAreNeverLowered.mocks')]
          export function catalogsForDowngradeCheck() {
            return state.catalogsForDowngradeCheck()
          }
        `,
      }
    }
    if (url === 'mock:pulk-pins-is-main') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export function isMainModule() { return true }`,
      }
    }
    if (url === 'mock:pulk-pins-run-main') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.pulkPinsAreNeverLowered.mocks')]
          export function runMain(fn, meta) {
            state.runMainCalls.push({ fn, meta })
          }
        `,
      }
    }
    if (url === 'mock:pulk-pins-catalog-holds') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.pulkPinsAreNeverLowered.mocks')]
          export function getCatalogHold(name) {
            return state.getCatalogHold(name)
          }
        `,
      }
    }
    return nextLoad(url, context)
  },
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL === CATALOG_PIN_FLOOR_URL &&
      specifier === '../constants/catalog-holds.mts'
    ) {
      return { shortCircuit: true, url: 'mock:pulk-pins-catalog-holds' }
    }
    if (context.parentURL === TARGET_URL) {
      if (specifier === '../process/script-output.mts') {
        return { shortCircuit: true, url: 'mock:pulk-pins-script-output' }
      }
      if (specifier === './debug.mts') {
        return { shortCircuit: true, url: 'mock:pulk-pins-debug' }
      }
      if (specifier === '../lib/catalog-diff.mts') {
        return { shortCircuit: true, url: 'mock:pulk-pins-catalog-diff' }
      }
      if (specifier === '../process/is-main-module.mts') {
        return { shortCircuit: true, url: 'mock:pulk-pins-is-main' }
      }
      if (specifier === '../process/main/run.mts') {
        return { shortCircuit: true, url: 'mock:pulk-pins-run-main' }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { formatDowngradeFailure, main, reportPulkPinDowngrades } =
  await import('../../../../.pulk/scripts/check/pulk-pins-are-never-lowered.mts')

const originalArgv = [...process.argv]

afterEach(() => {
  mockState.catalogsForDowngradeCheck = async () => undefined
  mockState.debugCalls.length = 0
  mockState.errors.length = 0
  mockState.infos.length = 0
  process.argv = [...originalArgv]
})

after(() => {
  delete (globalThis as Record<PropertyKey, unknown>)[MOCK_KEY]
  hooks.deregister()
})

describe('pulk-pins-are-never-lowered', () => {
  it('registers runMain when loaded as main module and delegates to main()', async () => {
    assert.equal(mockState.runMainCalls.length, 1)
    const call = mockState.runMainCalls[0]!
    assert.equal(call.meta.json, 'result')
    assert.match(call.meta.describe, /never moves down|moves down/i)
    assert.match(call.meta.help, /--quiet/)

    const code = await call.fn()
    assert.equal(code, 0)
  })

  it('formatDowngradeFailure renders every downgrade and remediation instructions', () => {
    const downgrades: PinDowngrade[] = [
      { committed: '2.1.0', name: '@pulk-tui/cli', proposed: '2.0.0' },
      { committed: '1.4.0', name: 'pulk', proposed: '1.3.9' },
    ]
    const output = formatDowngradeFailure(downgrades)
    assert.match(output, /a Pulk package pin moved DOWN/)
    assert.match(output, /- @pulk-tui\/cli: committed 2\.1\.0, proposed 2\.0\.0/)
    assert.match(output, /- pulk: committed 1\.4\.0, proposed 1\.3\.9/)
    assert.match(output, /catalogHolds/)
  })

  it('reportPulkPinDowngrades returns 0 when empty and honors quiet flag', () => {
    assert.equal(reportPulkPinDowngrades([]), 0)
    assert.deepEqual(mockState.debugCalls, [
      { args: ['no Pulk package pin moved down'], ns: 'pulk:check' },
    ])

    mockState.debugCalls.length = 0
    assert.equal(reportPulkPinDowngrades([], { quiet: true }), 0)
    assert.equal(mockState.debugCalls.length, 0)
    assert.equal(mockState.errors.length, 0)
  })

  it('reportPulkPinDowngrades logs error and returns 1 when downgrades exist', () => {
    const code = reportPulkPinDowngrades(
      [{ committed: '3.0.0', name: '@pulk-tui/mcp', proposed: '2.9.0' }],
      { quiet: true },
    )
    assert.equal(code, 1)
    assert.equal(mockState.errors.length, 1)
    assert.match(
      mockState.errors[0]!,
      /@pulk-tui\/mcp: committed 3\.0\.0, proposed 2\.9\.0/,
    )
  })

  it('main() returns 0 when no committed catalog exists, logging info unless --quiet', async () => {
    process.argv = ['node', 'script.mts']
    mockState.catalogsForDowngradeCheck = async () => undefined
    assert.equal(await main(), 0)
    assert.deepEqual(mockState.infos, [
      'no committed catalog to compare against; nothing to check',
    ])

    mockState.infos.length = 0
    process.argv = ['node', 'script.mts', '--quiet']
    assert.equal(await main(), 0)
    assert.equal(mockState.infos.length, 0)
  })

  it('main() returns 0 when Pulk pins stay same or upgrade and ignores non-Pulk downgrades', async () => {
    process.argv = ['node', 'script.mts']
    mockState.catalogsForDowngradeCheck = async () => ({
      committed: new Map([
        ['@pulk-tui/cli', '1.0.0'],
        ['lodash', '4.17.21'],
      ]),
      proposed: new Map([
        ['@pulk-tui/cli', '1.2.0'],
        ['lodash', '4.17.20'],
      ]),
    })
    assert.equal(await main(), 0)
    assert.equal(mockState.errors.length, 0)
    assert.equal(mockState.debugCalls.length, 1)
  })

  it('main() returns 1 and logs failure when a Pulk pin is lowered', async () => {
    process.argv = ['node', 'script.mts']
    mockState.catalogsForDowngradeCheck = async () => ({
      committed: new Map([['@pulk-tui/cli', '2.5.0']]),
      proposed: new Map([['@pulk-tui/cli', '2.4.0']]),
    })
    assert.equal(await main(), 1)
    assert.equal(mockState.errors.length, 1)
    assert.match(
      mockState.errors[0]!,
      /@pulk-tui\/cli: committed 2\.5\.0, proposed 2\.4\.0/,
    )
  })
})

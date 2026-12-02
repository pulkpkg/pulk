import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const tempRoot = mkdtempSync(path.join(os.tmpdir(), 'pulk-npm-install-'))
const mockRackDir = path.join(tempRoot, 'rack')

interface InstallNpmMockState {
  installToolImpl: (url: string, integrity: string, destDir: string) => boolean
  jqValues: Record<string, string | undefined>
  logs: string[]
  warnings: string[]
}

const MOCK_KEY = Symbol.for('pulk.test.installNpmMocks')
const mockState: InstallNpmMockState = {
  installToolImpl: () => false,
  jqValues: {},
  logs: [],
  warnings: [],
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = mockState

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === 'mock:npm-bootstrap-common') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.installNpmMocks')]
          export const RACK_DIR = ${JSON.stringify(mockRackDir)}
          export function jq(...keys) {
            return state.jqValues[keys.join('.')]
          }
          export function installTool(url, integrity, destDir) {
            return state.installToolImpl(url, integrity, destDir)
          }
          export function log(msg) {
            state.logs.push(String(msg))
          }
          export function warn(msg) {
            state.warnings.push(String(msg))
          }
        `,
      }
    }
    return nextLoad(url, context)
  },
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith('/.pulk/scripts/setup/lib/install-npm.mts') &&
      specifier === './bootstrap-common.mts'
    ) {
      return { shortCircuit: true, url: 'mock:npm-bootstrap-common' }
    }
    return nextResolve(specifier, context)
  },
})

const { installNpm } =
  await import('../../../../../.pulk/scripts/setup/lib/install-npm.mts')

test.after(() => {
  hooks.deregister()
  delete (globalThis as Record<PropertyKey, unknown>)[MOCK_KEY]
  rmSync(tempRoot, { recursive: true, force: true })
})

function resetState(
  overrides?: Partial<InstallNpmMockState['jqValues']>,
): void {
  rmSync(mockRackDir, { recursive: true, force: true })
  mockState.installToolImpl = () => false
  mockState.logs.length = 0
  mockState.warnings.length = 0
  mockState.jqValues = {
    'npm.integrity': 'sha512-test',
    'npm.version': '12.2.3',
    ...overrides,
  }
}

test('installNpm handles missing pins, failed downloads, missing cli, failed self-install, and success', () => {
  resetState({ 'npm.version': undefined })
  installNpm()
  assert.ok(mockState.logs.some(msg => msg.includes('npm not pinned')))

  resetState()
  installNpm()
  assert.ok(
    mockState.warnings.some(msg => msg.includes('npm download/verify failed')),
  )

  resetState()
  mockState.installToolImpl = () => true
  installNpm()
  assert.ok(
    mockState.warnings.some(msg => msg.includes('extracted npm tarball missing')),
  )

  resetState()
  mockState.installToolImpl = (_url, _integrity, destDir) => {
    const cliDir = path.join(destDir, 'package', 'bin')
    mkdirSync(cliDir, { recursive: true })
    writeFileSync(path.join(cliDir, 'npm-cli.js'), 'process.exit(2)\n')
    return true
  }
  installNpm()
  assert.ok(
    mockState.warnings.some(msg =>
      msg.includes('npm self-install via npm-cli.js failed (exit 2)'),
    ),
  )

  resetState()
  mockState.installToolImpl = (_url, _integrity, destDir) => {
    const cliDir = path.join(destDir, 'package', 'bin')
    mkdirSync(cliDir, { recursive: true })
    writeFileSync(path.join(cliDir, 'npm-cli.js'), 'process.exit(0)\n')
    return true
  }
  installNpm()
  assert.ok(
    mockState.logs.some(msg =>
      msg.includes('npm@12.2.3 installed (no self-update path)'),
    ),
  )
})

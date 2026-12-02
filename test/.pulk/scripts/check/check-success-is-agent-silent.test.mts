import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import type { ScriptMeta } from '../../../../.pulk/scripts/process/main/run.mts'

interface SuccessSilentMockState {
  errors: string[]
  isMain: boolean
  repoRoot: string
  runMainCalls: Array<{ fn: () => unknown; meta: ScriptMeta }>
  setRepoRoot?: ((value: string) => void) | undefined
}

const MOCK_KEY = Symbol.for('pulk.test.checkSuccessIsAgentSilent')
const state: SuccessSilentMockState = {
  errors: [],
  isMain: true,
  repoRoot: '',
  runMainCalls: [],
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = state

const SCRIPTS_DIR = path.resolve(
  import.meta.dirname,
  '../../../../.pulk/scripts',
)
const TARGET_URL = pathToFileURL(
  path.join(SCRIPTS_DIR, 'check/check-success-is-agent-silent.mts'),
).href

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === TARGET_URL) {
      if (specifier === '../paths.mts') {
        return { shortCircuit: true, url: 'mock:success-silent-paths' }
      }
      if (specifier === '../process/script-output.mts') {
        return { shortCircuit: true, url: 'mock:success-silent-logger' }
      }
      if (specifier === '../process/is-main-module.mts') {
        return { shortCircuit: true, url: 'mock:success-silent-is-main' }
      }
      if (specifier === '../process/main/run.mts') {
        return { shortCircuit: true, url: 'mock:success-silent-run-main' }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'mock:success-silent-paths') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const s = globalThis[Symbol.for('pulk.test.checkSuccessIsAgentSilent')]
          export let REPO_ROOT = s.repoRoot
          s.setRepoRoot = value => { REPO_ROOT = value }
        `,
      }
    }
    if (url === 'mock:success-silent-logger') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const s = globalThis[Symbol.for('pulk.test.checkSuccessIsAgentSilent')]
          export function getScriptLogger() {
            return {
              error: msg => s.errors.push(msg),
              fail: msg => s.errors.push(msg),
              warn: msg => s.errors.push(msg),
              info: () => {},
              log: () => {},
            }
          }
        `,
      }
    }
    if (url === 'mock:success-silent-is-main') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          export function isMainModule() {
            return globalThis[Symbol.for('pulk.test.checkSuccessIsAgentSilent')].isMain
          }
        `,
      }
    }
    if (url === 'mock:success-silent-run-main') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const s = globalThis[Symbol.for('pulk.test.checkSuccessIsAgentSilent')]
          export function runMain(fn, meta) { s.runMainCalls.push({ fn, meta }) }
        `,
      }
    }
    return nextLoad(url, context)
  },
})

const { checkSuccessFiles, main } =
  await import('../../../../.pulk/scripts/check/check-success-is-agent-silent.mts')

function writeFile(filePath: string, content = ''): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function makeTempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-success-silent-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

describe('check-success-is-agent-silent', () => {
  afterEach(() => {
    state.errors = []
  })

  it('discovers check files in template-source and member repos while excluding generated paths', t => {
    const templateRoot = makeTempDir(t)
    writeFile(
      path.join(
        templateRoot,
        'template/base/universal/scripts/pulk/check/z-check.mts',
      ),
    )
    writeFile(
      path.join(
        templateRoot,
        'template/base/conditional/rust/scripts/repo/check/a-check.mts',
      ),
    )
    writeFile(
      path.join(
        templateRoot,
        'template/base/universal/scripts/pulk/check/ignored.generated.mts',
      ),
    )
    writeFile(path.join(templateRoot, 'scripts/repo/check/b-check.mts'))
    writeFile(path.join(templateRoot, '.pulk/scripts/check/ignored-live.mts'))

    assert.deepEqual(checkSuccessFiles(templateRoot), [
      'scripts/repo/check/b-check.mts',
      'template/base/conditional/rust/scripts/repo/check/a-check.mts',
      'template/base/universal/scripts/pulk/check/z-check.mts',
    ])

    const memberRoot = makeTempDir(t)
    writeFile(path.join(memberRoot, '.pulk/scripts/check/pulk-check.mts'))
    writeFile(path.join(memberRoot, '.pulk/scripts/check/skip.generated.mts'))
    writeFile(path.join(memberRoot, 'scripts/repo/check/repo-check.mts'))

    assert.deepEqual(checkSuccessFiles(memberRoot), [
      '.pulk/scripts/check/pulk-check.mts',
      'scripts/repo/check/repo-check.mts',
    ])
  })

  it('returns 0 when all checks keep success output silent for agents', t => {
    const root = makeTempDir(t)
    writeFile(
      path.join(root, '.pulk/scripts/check/silent-is-ok.mts'),
      `
        import { debugNs } from './debug.mts'
        export function run() {
          debugNs('pulk:check', 'ok')
        }
      `,
    )
    state.setRepoRoot!(root)

    assert.equal(state.runMainCalls.length, 1)
    assert.equal(state.runMainCalls[0]!.meta.json, 'result')

    assert.equal(state.runMainCalls[0]!.fn(), 0)
    assert.deepEqual(state.errors, [])
  })

  it('returns 1 and logs findings for unguarded logger.success and parse errors', t => {
    const root = makeTempDir(t)
    writeFile(
      path.join(root, '.pulk/scripts/check/noisy-is-bad.mts'),
      `
        import { getDefaultLogger } from '../logger/default.mts'
        const logger = getDefaultLogger()
        logger.success('done')
      `,
    )
    writeFile(
      path.join(root, 'scripts/repo/check/broken-is-bad.mts'),
      `export function broken( {`,
    )
    state.setRepoRoot!(root)

    assert.equal(main(), 1)
    assert.equal(state.errors.length, 2)
    assert.match(
      state.errors[0]!,
      /\.pulk\/scripts\/check\/noisy-is-bad\.mts:4: success-output/,
    )
    assert.match(
      state.errors[1]!,
      /scripts\/repo\/check\/broken-is-bad\.mts:1: parse-error/,
    )
  })
})

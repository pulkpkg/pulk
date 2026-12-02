import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  STANDALONE_OXLINT_PLUGIN_REL,
  buildStandaloneOxlintPlugin,
} from '../../../scripts/build/oxlint-plugin.mts'
import { apply, plan } from '../../../src/pulk/plan.mts'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')
const OXLINT_BIN = path.join(REPO_ROOT, 'node_modules/.bin/oxlint')

describe('standalone oxlint plugin build and settings/quality inline', () => {
  it('committed standalone plugin is fresh and exports pulk/no-dynamic-codegen', async () => {
    const check = await buildStandaloneOxlintPlugin({
      check: true,
      rootDir: REPO_ROOT,
    })
    assert.equal(check.ok, true)
    assert.equal(check.stale, false)

    const pluginPath = path.join(REPO_ROOT, STANDALONE_OXLINT_PLUGIN_REL)
    const mod = (await import(pathToFileURL(pluginPath).href)) as {
      default: { meta: { name: string }; rules: Record<string, unknown> }
    }
    assert.equal(mod.default.meta.name, 'pulk')
    assert.ok('no-dynamic-codegen' in mod.default.rules)
  })

  it('inlined settings/quality enforces pulk/no-dynamic-codegen in a consumer repo', () => {
    const consumer = mkdtempSync(path.join(os.tmpdir(), 'pulk-lint-consumer-'))
    try {
      apply(plan(consumer, ['settings/quality']))
      const rcPath = path.join(consumer, '.oxlintrc.json')
      const pluginPath = path.join(
        consumer,
        '.pulk/scripts/lint/oxlint-plugin.generated.mjs',
      )
      assert.equal(existsSync(rcPath), true)
      assert.equal(existsSync(pluginPath), true)

      const rc = JSON.parse(readFileSync(rcPath, 'utf8')) as {
        jsPlugins: string[]
        rules: Record<string, unknown>
      }
      assert.deepEqual(rc.jsPlugins, [
        './.pulk/scripts/lint/oxlint-plugin.generated.mjs',
      ])
      assert.equal(rc.rules['eslint/no-eval'], 'off')
      assert.equal(rc.rules['eslint/no-new-func'], 'off')
      assert.equal(rc.rules['eslint/no-implied-eval'], 'error')
      assert.equal(rc.rules['pulk/no-dynamic-codegen'], 'error')

      const badFile = path.join(consumer, 'bad.mts')
      writeFileSync(
        badFile,
        [
          "export const a = eval('1')",
          "export const b = new Function('return 2')",
          "export const c = (() => {}).constructor('return 3')",
          "export const d = Function.prototype.constructor('return 4')",
          'function helper() {}',
          "export const e = helper.constructor('return 5')",
          "export const f = Reflect.get(Function.prototype, 'constructor')('return 6')",
          '',
        ].join('\n'),
        'utf8',
      )
      const badRun = spawnSync(
        OXLINT_BIN,
        ['--config', rcPath, '--format', 'json', badFile],
        { cwd: consumer, encoding: 'utf8' },
      )
      assert.notEqual(badRun.status, 0)
      const report = JSON.parse(badRun.stdout) as {
        diagnostics: Array<{ code: string }>
      }
      const codes = report.diagnostics.map(d => d.code)
      assert.equal(
        codes.filter(c => c === 'pulk(no-dynamic-codegen)').length,
        6,
        `expected 6 pulk(no-dynamic-codegen) diagnostics, got: ${JSON.stringify(codes)}`,
      )

      const goodFile = path.join(consumer, 'good.mts')
      writeFileSync(
        goodFile,
        [
          'export function add(a: number, b: number): number {',
          '  const fn = () => a + b',
          '  return fn()',
          '}',
          'export function clone(fn: { constructor: new () => unknown }): unknown {',
          '  return new fn.constructor()',
          '}',
          '',
        ].join('\n'),
        'utf8',
      )
      const goodRun = spawnSync(
        OXLINT_BIN,
        ['--config', rcPath, '--deny-warnings', goodFile],
        { cwd: consumer, encoding: 'utf8' },
      )
      assert.equal(goodRun.status, 0, goodRun.stdout + goodRun.stderr)
    } finally {
      rmSync(consumer, { recursive: true, force: true })
    }
  })
})

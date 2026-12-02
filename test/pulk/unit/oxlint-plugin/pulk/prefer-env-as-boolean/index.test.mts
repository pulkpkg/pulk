import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'

import rule from '../../../../../../.config/oxlint-plugin/pulk/prefer-env-as-boolean/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('prefer-env-as-boolean', () => {
  it('flags truthy coercion of getPulk* env getters and rewrites to envAsBoolean()', () => {
    new RuleTester().run('prefer-env-as-boolean', rule, {
      valid: [
        {
          code: "import { envAsBoolean } from './paths/runtime.mts'\nexport const debug = envAsBoolean(getPulkDebug())\n",
        },
        { code: 'export const debug = Boolean(getDebug())\n' },
        { code: 'export const a = !!obj.getPulkDebug()\n' },
        { code: 'export const b = getPulkDebug() === flag\n' },
        { code: 'export const c = typeof getPulkDebug()\n' },
        { code: 'export const d = !getPulkDebug()\n' },
        { code: 'export const e = !!flag\n' },
        { code: 'export const f = Boolean()\n' },
        { code: "export const g = getPulkDebug() !== 'true'\n" },
        { code: "export const h = getPulkDebug() === 'false'\n" },
      ],
      invalid: [
        {
          code: 'export const debug = !!getPulkDebug()\n',
          errors: [{ messageId: 'coerce' }],
          output: null,
        },
        {
          code: "export const ci = getPulkCi() === 'true'\n",
          errors: [{ messageId: 'coerce' }],
          output: null,
        },
        {
          code: "export const ci = 'true' === getPulkCi()\n",
          errors: [{ messageId: 'coerce' }],
          output: null,
        },
        {
          code: 'const envAsBoolean = (v?: string) => v === "1"\nexport const d = Boolean(getPulkDebug())\n',
          errors: [{ messageId: 'coerce' }],
          output: null,
        },
      ],
    })
  })

  it('ignores malformed AST nodes missing identifier names or binary operands', () => {
    let reported = 0
    const context = {
      sourceCode: { ast: { body: [] }, getText: () => '' },
      report: () => {
        reported += 1
      },
    }
    const listeners = rule.create(
      context as unknown as Parameters<typeof rule.create>[0],
    )
    listeners.UnaryExpression({
      type: 'UnaryExpression',
      operator: '!',
      argument: {
        type: 'UnaryExpression',
        operator: '!',
        argument: {
          type: 'CallExpression',
          callee: { type: 'Identifier', name: '' },
          arguments: [],
        },
      },
    } as unknown as Parameters<typeof listeners.UnaryExpression>[0])
    listeners.BinaryExpression({
      type: 'BinaryExpression',
      operator: '===',
      left: undefined,
      right: undefined,
    } as unknown as Parameters<typeof listeners.BinaryExpression>[0])
    assert.equal(reported, 0)
  })
})

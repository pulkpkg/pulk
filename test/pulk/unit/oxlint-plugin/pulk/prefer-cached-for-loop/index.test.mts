import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import rule, {
  pickCounterName,
  reassignsInBody,
} from '../../../../../../.config/oxlint-plugin/pulk/prefer-cached-for-loop/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('prefer-cached-for-loop', () => {
  it('rewrites array .forEach and for...of loops to cached-length C-style loops', () => {
    new RuleTester().run('prefer-cached-for-loop', rule, {
      valid: [
        {
          code: 'const arr = [1, 2]\nfor (let i = 0, { length } = arr; i < length; i += 1) { console.log(arr[i]!) }\n',
        },
        {
          code: 'const set = new Set([1, 2])\nfor (const item of set) { console.log(item) }\n',
        },
        {
          code: 'for (const [k, v] of Object.entries(obj)) { console.log(k, v) }\n',
        },
        {
          code: 'arr.forEach(item => { console.log(item) }).toString()\n',
        },
        {
          code: 'export async function walk(arr: number[]) {\n  for await (const item of arr) { console.log(item) }\n}\n',
        },
        {
          code: 'let item = 0\nfor (item of arr) { console.log(item) }\n',
        },
        {
          code: 'const arr = [{ a: 1 }]\nfor (const { a } of arr) { console.log(a) }\n',
        },
      ],
      invalid: [
        {
          code: 'arr.forEach(item => {\n  console.log(item)\n})\n',
          errors: [{ messageId: 'preferCachedFor' }],
          output:
            'for (let i = 0, { length } = arr; i < length; i += 1) {\n  const item = arr[i]!\n  console.log(item)\n}\n',
        },
        {
          code: 'arr.forEach((item, idx) => {\n  item = item + 1\n  ;(log)(item, idx)\n})\n',
          filename: 'plain.js',
          errors: [{ messageId: 'preferCachedFor' }],
          output:
            'for (let idx = 0, { length } = arr; idx < length; idx += 1) {\n  let item = arr[idx]\n  item = item + 1\n  ;(log)(item, idx)\n}\n',
        },
        {
          code: 'arr.forEach(item => {\n  (log)(item)\n})\n',
          errors: [{ messageId: 'preferCachedFor' }],
          output:
            'for (let i = 0, { length } = arr; i < length; i += 1) {\n  const item = arr[i]!;\n  (log)(item)\n}\n',
        },
        {
          code: 'const arr = [1, 2]\nfor (const item of arr) {\n  console.log(item)\n}\n',
          errors: [{ messageId: 'preferCachedFor' }],
          output:
            'const arr = [1, 2]\nfor (let i = 0, { length } = arr; i < length; i += 1) {\n  const item = arr[i]!\n  console.log(item)\n}\n',
        },
        {
          code: 'const arr = [1, 2]\nfor (let item of arr) {\n  (log)(item)\n}\n',
          errors: [{ messageId: 'preferCachedFor' }],
          output:
            'const arr = [1, 2]\nfor (let i = 0, { length } = arr; i < length; i += 1) {\n  let item = arr[i]!;\n  (log)(item)\n}\n',
        },
        {
          code: 'arr.forEach(handler)\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach(() => { log() })\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach((a, b, c) => { log(a, b, c) })\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach(({ x }) => { log(x) })\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach((item, idx = 0) => { log(item, idx) })\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach(item => log(item))\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach(async item => { await log(item) })\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach(function (item) { this.log(item) })\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'const res = arr.forEach(item => { log(item) })\nexport { res }\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'arr.forEach(item => { log(item, length) })\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'for (const item of Object.keys(obj)) { log(item) }\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
        {
          code: 'const arr = [1, 2]\nfor (const item of arr) { log(item, length) }\n',
          errors: [{ messageId: 'preferCachedForNoFix' }],
          output: null,
        },
      ],
    })
  })

  it('handles counter exhaustion and empty bodyNode in helpers', () => {
    assert.equal(
      pickCounterName('item', 'i i2 i3 i4 i5 i6 i7 i8 i9'),
      undefined,
    )
    assert.equal(
      reassignsInBody({ text: '' } as never, undefined as never, 'x'),
      false,
    )

    // Direct visitor edge cases: non-CallExpression Object.entries, non-inline forEach cb, multi-declarator for-of.
    const reports: unknown[] = []
    const listener = rule.create({
      filename: 'src/sample.mts',
      sourceCode: { text: '', lines: [] },
      report(arg: unknown) {
        reports.push(arg)
      },
    } as never)
    listener.CallExpression?.({
      type: 'CallExpression',
      callee: {
        type: 'MemberExpression',
        computed: false,
        object: { type: 'Identifier', name: 'arr' },
        property: { type: 'Identifier', name: 'forEach' },
      },
      arguments: [{ type: 'Identifier', name: 'handler' }],
    } as never)
    listener.ForOfStatement?.({
      type: 'ForOfStatement',
      await: false,
      left: {
        type: 'VariableDeclaration',
        declarations: [
          { type: 'VariableDeclarator', id: { type: 'Identifier', name: 'a' } },
          { type: 'VariableDeclarator', id: { type: 'Identifier', name: 'b' } },
        ],
      },
      right: { type: 'Identifier', name: 'items' },
      body: { type: 'BlockStatement', body: [] },
    } as never)
    listener.ForOfStatement?.({
      type: 'ForOfStatement',
      await: false,
      left: {
        type: 'VariableDeclaration',
        declarations: [
          {
            type: 'VariableDeclarator',
            id: {
              type: 'ArrayPattern',
              elements: [
                { type: 'Identifier', name: 'k' },
                { type: 'Identifier', name: 'v' },
              ],
            },
          },
        ],
      },
      right: { type: 'ArrayExpression', elements: [] },
      body: { type: 'BlockStatement', body: [] },
    } as never)
    assert.equal(reports.length, 1)
  })
})

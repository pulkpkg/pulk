import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import rule, {
  isTypeOnlyStatement,
} from '../../../../../../.config/oxlint-plugin/pulk/sort-source-methods/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('sort-source-methods', () => {
  it('orders top-level private functions, exported functions, and main() last', () => {
    new RuleTester().run('sort-source-methods', rule, {
      valid: [
        {
          code: 'function helperA() {}\nfunction helperB() {}\nexport function apiAlpha() {}\nexport function apiBeta() {}\nfunction main() {}\nvoid helperA\nvoid helperB\nvoid main\n',
        },
        {
          code: '// oxlint-disable-next-line pulk/sort-source-methods -- ordered by pipeline stage\nexport function stageOne() {}\nfunction stepTwo() {}\nvoid stepTwo\n',
        },
        {
          // @lockstep-mirror exemption skips the rule entirely.
          code: '// @lockstep-mirror packages/core/src/lib/yoga.ts @ 0c8c4f7cff2927e3df63a9757a45eff9a343611c\nexport function stageOne() {}\nfunction stepTwo() {}\nvoid stepTwo\n',
        },
        {
          // Anonymous default exports are ignored; single named function is valid.
          code: 'export default function () {}\nfunction onlyNamed() {}\nvoid onlyNamed\n',
        },
      ],
      invalid: [
        {
          code: 'function zeta() {}\nfunction alpha() {}\nvoid alpha\nvoid zeta\n',
          errors: [{ messageId: 'alphaOutOfOrder' }],
          output:
            'function alpha() {}\n\nfunction zeta() {}\nvoid alpha\nvoid zeta\n',
        },
        {
          code: 'function main() {}\nexport function pub() {}\nvoid main\n',
          errors: [{ messageId: 'entrypointOutOfOrder' }],
          output: 'export function pub() {}\n\nfunction main() {}\nvoid main\n',
        },
        {
          // Visibility group violation (private after export) + default export fn.
          code: 'export default function pubDefault() {}\nfunction priv() {}\nvoid priv\n',
          errors: [{ messageId: 'groupOutOfOrder' }],
          output:
            'function priv() {}\n\nexport default function pubDefault() {}\nvoid priv\n',
        },
        {
          // Multiple violations: only the first receives the autofix.
          code: 'function charlie() {}\nfunction bravo() {}\nfunction alpha() {}\nvoid alpha\nvoid bravo\nvoid charlie\n',
          errors: [
            { messageId: 'alphaOutOfOrder' },
            { messageId: 'alphaOutOfOrder' },
          ],
          output:
            'function alpha() {}\n\nfunction bravo() {}\n\nfunction charlie() {}\nvoid alpha\nvoid bravo\nvoid charlie\n',
        },
        {
          // Leading/trailing comments (both contiguous and blank-line-separated)
          // and type-only statements travel with their functions.
          code:
            '// Free-standing file note.\n\n' +
            '// Zeta doc\n' +
            'function zeta() {} // zeta end\n\n' +
            'interface AlphaOpts { a: number }\n' +
            'export type AlphaAlias = string\n' +
            'export interface SharedIfc { b: number }\n' +
            'type LocalType = number\n' +
            'export type { LocalType }\n' +
            '// Alpha doc\n' +
            'function alpha(o: AlphaOpts): AlphaAlias { return String(o.a) }\n\n' +
            '// Free-standing trailing note\n' +
            'void alpha\nvoid zeta\n',
          errors: [{ messageId: 'alphaOutOfOrder' }],
          output:
            '// Free-standing file note.\n\n' +
            'interface AlphaOpts { a: number }\n' +
            'export type AlphaAlias = string\n' +
            'export interface SharedIfc { b: number }\n' +
            'type LocalType = number\n' +
            'export type { LocalType }\n' +
            '// Alpha doc\n' +
            'function alpha(o: AlphaOpts): AlphaAlias { return String(o.a) }\n\n' +
            '// Zeta doc\n' +
            'function zeta() {} // zeta end\n\n' +
            '// Free-standing trailing note\n' +
            'void alpha\nvoid zeta\n',
        },
        {
          // Sandwiched runtime statement prevents autofix, reports without fix.
          code: 'export function pub() {}\nconst sideEffect = 1\nfunction priv() {}\nvoid sideEffect\nvoid priv\n',
          errors: [{ messageId: 'groupOutOfOrder' }],
          output: null,
        },
        {
          // Duplicate entrypoint name in non-strict script triggers positional
          // entrypointOutOfOrder while sorted order already matches source order.
          filename: 'dup-main.js',
          code: 'function main() {}\nfunction main() {}\nvoid main\n',
          errors: [{ messageId: 'entrypointOutOfOrder' }],
          output: null,
        },
      ],
    })
  })

  it('handles nullish node in isTypeOnlyStatement', () => {
    assert.equal(isTypeOnlyStatement(undefined as never), false)

    // Exercise free-standing comment separated by blank line and prevEntry overlap guard.
    const code =
      '// free-standing header\n\n// attached\nfunction zeta() {}\n\n// free-standing trailer\nfunction alpha() {}\n'
    const reports: unknown[] = []
    const listener = rule.create({
      filename: 'src/sample.mts',
      sourceCode: {
        text: code,
        lines: code.split('\n'),
        getCommentsBefore: (node: { range: [number, number] }) =>
          node.range[0] === 37 ? [{ range: [0, 23] }, { range: [25, 36] }] : [],
        getCommentsAfter: (node: { range: [number, number] }) =>
          node.range[0] === 37 ? [{ range: [57, 81] }] : [],
      },
      report(arg: unknown) {
        reports.push(arg)
      },
    } as never)
    listener.Program?.({
      type: 'Program',
      body: [
        {
          type: 'FunctionDeclaration',
          id: { type: 'Identifier', name: 'zeta' },
          range: [37, 55],
          loc: { start: { line: 4 } },
        },
        {
          type: 'VariableDeclaration',
          kind: 'const',
          declarations: [{ id: { type: 'Identifier', name: 'k' } }],
          range: [40, 50],
          loc: { start: { line: 4 } },
        },
        {
          type: 'FunctionDeclaration',
          id: { type: 'Identifier', name: 'alpha' },
          range: [82, 101],
          loc: { start: { line: 7 } },
        },
      ],
    } as never)
    // Also test trailingCommentEnd blank-line break on two adjacent functions (autofixable).
    const simpleCode =
      'function zeta() {}\n\n// free-standing trailer\nfunction alpha() {}\n'
    const simpleListener = rule.create({
      filename: 'src/sample.mts',
      sourceCode: {
        text: simpleCode,
        lines: simpleCode.split('\n'),
        getCommentsBefore: () => [],
        getCommentsAfter: (node: { range: [number, number] }) =>
          node.range[0] === 0 ? [{ range: [20, 44] }] : [],
      },
      report(arg: unknown) {
        reports.push(arg)
      },
    } as never)
    simpleListener.Program?.({
      type: 'Program',
      body: [
        {
          type: 'FunctionDeclaration',
          id: { type: 'Identifier', name: 'zeta' },
          range: [0, 18],
          loc: { start: { line: 1 } },
        },
        {
          type: 'FunctionDeclaration',
          id: { type: 'Identifier', name: 'alpha' },
          range: [45, 64],
          loc: { start: { line: 4 } },
        },
      ],
    } as never)
    assert.equal(reports.length, 2)
  })
})

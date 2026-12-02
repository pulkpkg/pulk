import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import rule from '../../../../../../.config/oxlint-plugin/pulk/rolldown-output-hygiene/index.mts'
import type {
  AstNode,
  RuleContext,
} from '../../../../../../.config/oxlint-plugin/lib/rule/types.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('rolldown-output-hygiene', () => {
  it('enforces charset ascii, JSDoc stripping, finally bundle.close(), and forbids esbuild keepNames (nodejs/undici#6366)', () => {
    new RuleTester().run('rolldown-output-hygiene', rule, {
      valid: [
        // Compliant Rolldown config file with string-keyed properties, computed/spread keys, and array outputs.
        {
          filename: '.config/rolldown/code-is-law.config.mts',
          code: `const extra = {}
const k = 'extra'
export default {
  input: 'src/index.mts',
  output: [
    {
      ...extra,
      [k]: 1,
      0: 'ignored',
      'charset': 'ascii',
      comments: { annotation: true, jsdoc: false, legal: true },
      file: 'dist/out.mjs',
      format: 'esm',
    },
    { other: true },
  ],
}\n`,
        },
        // Compliant Rolldown config with comments: false and non-output object.
        {
          filename: 'rolldown.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: {
    charset: 'ascii',
    comments: false,
    format: 'cjs',
  },
}
export const helper = { output: { unrelated: 1 } }\n`,
        },
        // Compliant programmatic rolldown() caller with try/finally bundle.close(), member invocation, and bundle.write().
        {
          filename: 'scripts/build/dist.mts',
          code: `import * as r from 'rolldown'
export async function build() {
  const bundle = await r.rolldown({ input: 'src/index.mts' })
  try {
    return await bundle.write({
      charset: 'ascii',
      comments: { annotation: true, jsdoc: false, legal: true },
      format: 'esm',
    })
  } finally {
    await bundle.close()
  }
}\n`,
        },
        // Rolldown plugin file without output options or rolldown() invocation is unaffected; private call ignored.
        {
          filename: '.config/rolldown/bundle/regions.mts',
          code: `import type { Plugin } from 'rolldown'
export class Helper {
  #generate() { return null }
  run() { return this.#generate() }
}
export function plugin(): Plugin {
  return { name: 'regions' }
}\n`,
        },
        // Compliant Rolldown config with chunk-scoped V8 explicit compile hint via postBanner.
        {
          filename: 'rolldown.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: {
    banner: '/* license */',
    charset: 'ascii',
    comments: false,
    dir: 'dist',
    format: 'esm',
    postBanner: chunk => (chunk.isEntry ? '//# allFunctionsCalledOnLoad' : ''),
  },
}\n`,
        },
        // Compliant single-chunk Rolldown config (codeSplitting: false) with static postBanner compile hint.
        {
          filename: 'rolldown.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: {
    charset: 'ascii',
    codeSplitting: false,
    comments: false,
    file: 'dist/cli.mjs',
    format: 'esm',
    postBanner: '//# allFunctionsCalledOnLoad',
  },
}\n`,
        },
        // Unrelated non-bundler file with output/keepNames keys is ignored.
        {
          filename: 'src/app/format.mts',
          code: `export const cfg = { output: { format: 'json' }, keepNames: true }\n`,
        },
      ],
      invalid: [
        // Missing charset: 'ascii' and comments.jsdoc: false in Rolldown config (omitted comments and comments: true).
        {
          filename: '.config/rolldown/oxlint-plugin.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: [
    {
      file: 'dist/out.mjs',
      format: 'esm',
    },
    {
      charset: 'ascii',
      comments: true,
      file: 'dist/out.cjs',
      format: 'cjs',
    },
  ],
}\n`,
          errors: [
            { messageId: 'missingAsciiCharset' },
            { messageId: 'missingJsdocStrip' },
            { messageId: 'missingJsdocStrip' },
          ],
        },
        // Deprecated legalComments and utf8 charset in Rolldown config.
        {
          filename: 'rolldown.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: {
    charset: 'utf8',
    legalComments: 'inline',
    comments: { legal: true, jsdoc: true },
    format: 'esm',
  },
}\n`,
          errors: [
            { messageId: 'deprecatedLegalComments' },
            { messageId: 'missingAsciiCharset' },
            { messageId: 'missingJsdocStrip' },
          ],
        },
        // Programmatic rolldown() with a finally block that does NOT call .close().
        {
          filename: 'scripts/build/dist.mts',
          code: `import { rolldown as runRolldown } from 'rolldown'
export async function build(cleanup: () => void, obj: Record<string, () => void>) {
  const bundle = await runRolldown({ input: 'src/index.mts' })
  try {
    return await bundle.generate({
      charset: 'ascii',
      comments: { legal: true, annotation: true, jsdoc: false },
      format: 'esm',
    })
  } finally {
    cleanup()
    obj['close']()
  }
}\n`,
          errors: [{ messageId: 'unclosedRolldownBundle' }],
        },
        // Dynamic import('rolldown') with member call and missing finally close.
        {
          filename: 'scripts/build/dyn-rolldown.mts',
          code: `export async function build() {
  const mod = await import('rolldown')
  const bundle = await mod.rolldown({ input: 'src/index.mts' })
  return bundle.write({
    charset: 'ascii',
    comments: false,
    format: 'esm',
  })
}\n`,
          errors: [{ messageId: 'unclosedRolldownBundle' }],
        },
        // esbuild keepNames: true triggers V8 dictionary-mode __name() calls (static and dynamic import).
        {
          filename: 'scripts/build/legacy.mts',
          code: `import { build } from 'esbuild'
export async function run() {
  return build({ entryPoints: ['src/index.js'], bundle: true, keepNames: true })
}\n`,
          errors: [{ messageId: 'noEsbuildKeepNames' }],
        },
        {
          filename: 'scripts/build/dyn-esbuild.mts',
          code: `export async function run() {
  const esbuild = await import('esbuild')
  return esbuild.build({ entryPoints: ['src/index.js'], keepNames: true })
}\n`,
          errors: [{ messageId: 'noEsbuildKeepNames' }],
        },
        // V8 explicit compile hint placed in banner (stripped by minifiers) instead of postBanner.
        {
          filename: 'rolldown.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: {
    banner: '//# allFunctionsCalledOnLoad',
    charset: 'ascii',
    comments: false,
    format: 'esm',
  },
}\n`,
          errors: [{ messageId: 'compileHintInBanner' }],
        },
        // V8 explicit compile hint placed in banner function instead of postBanner.
        {
          filename: 'rolldown.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: {
    banner: chunk => (chunk.isEntry ? '//# allFunctionsCalledOnLoad' : ''),
    charset: 'ascii',
    comments: false,
    format: 'esm',
  },
}\n`,
          errors: [{ messageId: 'compileHintInBanner' }],
        },
        // Static postBanner compile hint on multi-chunk build eagerly compiles lazy chunks.
        {
          filename: 'rolldown.config.mts',
          code: `export default {
  input: 'src/index.mts',
  output: {
    charset: 'ascii',
    comments: false,
    dir: 'dist',
    format: 'esm',
    postBanner: \`//# allFunctionsCalledOnLoad\`,
  },
}\n`,
          errors: [{ messageId: 'unscopedCompileHint' }],
        },
      ],
    })
  })

  it('handles defensive AST edge cases, getFilename fallback, and duplicate output objects', () => {
    const reported: string[] = []
    const ctx = {
      getFilename: () => 'rolldown.config.mts',
      report(desc: { messageId: string }) {
        reported.push(desc.messageId)
      },
    } as unknown as RuleContext
    const listeners = rule.create(ctx)

    // ImportDeclaration with non-string literal source is ignored.
    listeners.ImportDeclaration({
      type: 'ImportDeclaration',
      source: { type: 'Literal', value: 123 },
      specifiers: [],
    } as unknown as AstNode<'ImportDeclaration'>)

    // Property with missing key is ignored.
    listeners.Property({
      type: 'Property',
      computed: false,
      key: undefined,
      value: { type: 'Literal', value: true },
    } as unknown as AstNode<'Property'>)

    // Same output ObjectExpression collected twice is deduplicated in Program:exit;
    // banner with non-AST object and template quasi raw-only fallback exercises defensive branches.
    const sharedOutput = {
      type: 'ObjectExpression',
      properties: [
        {
          type: 'Property',
          computed: false,
          key: { type: 'Identifier', name: 'charset' },
          value: { type: 'Literal', value: 'ascii' },
        },
        {
          type: 'Property',
          computed: false,
          key: { type: 'Identifier', name: 'comments' },
          value: { type: 'Literal', value: false },
        },
        {
          type: 'Property',
          computed: false,
          key: { type: 'Identifier', name: 'banner' },
          value: {
            type: 'CallExpression',
            extraMeta: { notAnAstNode: true },
            arguments: [
              {
                type: 'TemplateLiteral',
                expressions: [],
                quasis: [{ value: { raw: '//# allFunctionsCalledOnLoad' } }],
              },
            ],
          },
        },
      ],
    } as unknown as AstNode<'ObjectExpression'>

    listeners.Property({
      type: 'Property',
      computed: false,
      key: { type: 'Identifier', name: 'output' },
      value: sharedOutput,
    } as unknown as AstNode<'Property'>)
    listeners.CallExpression({
      type: 'CallExpression',
      callee: {
        type: 'MemberExpression',
        computed: false,
        property: { type: 'Identifier', name: 'generate' },
      },
      arguments: [sharedOutput],
    } as unknown as AstNode<'CallExpression'>)

    // TryStatement finalizer containing a non-AST object and loc/range metadata.
    listeners.TryStatement({
      type: 'TryStatement',
      finalizer: {
        type: 'BlockStatement',
        loc: { start: { line: 1 } },
        range: [0, 1],
        body: [{ notAnAstNode: true }],
      },
    } as unknown as AstNode<'TryStatement'>)

    listeners['Program:exit']()
    assert.deepEqual(reported, ['compileHintInBanner'])

    // Context without filename or getFilename falls back safely to ''.
    const noNameListeners = rule.create({
      report() {
        throw new Error('should not report')
      },
    } as unknown as RuleContext)
    noNameListeners['Program:exit']()
  })
})

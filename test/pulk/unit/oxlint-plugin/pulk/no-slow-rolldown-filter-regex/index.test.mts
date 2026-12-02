import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import rule from '../../../../../../.config/oxlint-plugin/pulk/no-slow-rolldown-filter-regex/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('no-slow-rolldown-filter-regex', () => {
  it('flags Unicode shorthands in filter.code and regress-fallback features in Rolldown hook filters', () => {
    new RuleTester().run('no-slow-rolldown-filter-regex', rule, {
      valid: [
        // Plain substring filter is fastest (SIMD/memmem in Rust).
        {
          filename: 'packages/pasta/rolldown/plugins/import-meta.mts',
          code: `export const plugin = {
  name: 'meta',
  transform: {
    filter: { code: 'import.meta.url' },
    handler(code) { return code },
  },
}\n`,
        },
        // Linear regex without \b/\w/\d or lookarounds is fast (~5ms).
        {
          filename: '.config/rolldown/hook-bundle/default.config.mts',
          code: `export const plugin = {
  name: 'meta',
  transform: {
    filter: { code: /new\\s+URL\\s*\\([\\s\\S]*?import\\.meta\\.url/ },
    handler(code) { return code },
  },
}\n`,
        },
        // Explicit ASCII character classes instead of \w/\d.
        {
          filename: 'rolldown.config.mts',
          code: `export const plugin = {
  name: 'ascii',
  transform: {
    filter: { code: { include: [/[A-Za-z0-9_]+\\.meta/, /[0-9]+/] } },
    handler(code) { return code },
  },
}\n`,
        },
        // Escaped literal \\b and character-class [\b] are not word boundaries.
        {
          filename: 'packages/pasta/rolldown/plugins/escaped.mts',
          code: `export const plugin = {
  name: 'escaped',
  transform: {
    filter: { code: [/\\\\bfoo/, /[\\b]/] },
    handler(code) { return code },
  },
}\n`,
        },
        // Short \w / \b in filter.id (matches paths, not full code) without lookarounds is fine.
        {
          filename: 'packages/pasta/rolldown/plugins/id-only.mts',
          code: `export const plugin = {
  name: 'id-only',
  load: {
    filter: { id: /\\bfoo\\.mts$/ },
    handler() { return null },
  },
}\n`,
        },
        // Unrelated non-Rolldown file with no rolldown/vite/unplugin import is ignored.
        {
          filename: 'src/app/other.mts',
          code: `export const obj = {
  transform: {
    filter: { code: /\\bfoo\\b/ },
    handler(code) { return code },
  },
}\n`,
        },
      ],
      invalid: [
        // Exact pattern from rolldown#12240: \b in filter.code (~185ms vs ~5ms).
        {
          filename: 'packages/pasta/rolldown/plugins/import-meta.mts',
          code: `export const plugin = {
  name: 'meta',
  transform: {
    filter: { code: /\\bnew\\s+URL\\s*\\([\\s\\S]*?import\\.meta\\.url\\b/ },
    handler(code) { return code },
  },
}\n`,
          errors: [{ messageId: 'unicodeShorthand' }],
        },
        // \w and \d in filter.code.include / exclude.
        {
          filename: '.config/rolldown/custom.mts',
          code: `export const plugin = {
  name: 'shorthands',
  transform: {
    filter: { code: { include: /foo\\w+/, exclude: new RegExp('bar\\\\d+') } },
    handler(code) { return code },
  },
}\n`,
          errors: [
            { messageId: 'unicodeShorthand' },
            { messageId: 'unicodeShorthand' },
          ],
        },
        // Lookahead in filter.code forces fallback to regress backtracking engine (~220ms).
        {
          filename: 'rolldown.config.mts',
          code: `export const plugin = {
  name: 'lookahead',
  transform: {
    filter: { code: /new\\s+URL(?=\\s*\\()/ },
    handler(code) { return code },
  },
}\n`,
          errors: [{ messageId: 'regressFallback' }],
        },
        // Sticky (y) and unicodeSets (v) flags stay on regress even in rolldown@1.5.1+ (PR #12247).
        {
          filename: 'rolldown.config.mts',
          options: [{ rolldownVersion: '1.5.1' }],
          code: `export const plugin = {
  name: 'flags',
  transform: {
    filter: { code: /foo/y, id: new RegExp('bar', 'v') },
    handler(code) { return code },
  },
}\n`,
          errors: [
            { messageId: 'regressFallback' },
            { messageId: 'regressFallback' },
          ],
        },
        // Lookbehind and backreference in filter.id force regress fallback too.
        {
          filename: 'packages/pasta/rolldown/plugins/id-regress.mts',
          code: `export const plugin = {
  name: 'id-regress',
  load: {
    filter: { id: [/(?<!node_modules\\/)foo\\.mts$/, /(a)\\1\\.mts$/] },
    handler() { return null },
  },
}\n`,
          errors: [
            { messageId: 'regressFallback' },
            { messageId: 'regressFallback' },
          ],
        },
        // Custom file path detected via `import ... from 'rolldown'`.
        {
          filename: 'scripts/build/custom-bundler.mts',
          code: `import type { Plugin } from 'rolldown'
export const plugin: Plugin = {
  name: 'custom',
  transform: {
    filter: { code: /\\bimport\\.meta\\b/ },
    handler(code) { return code },
  },
}\n`,
          errors: [{ messageId: 'unicodeShorthand' }],
        },
        // Named backreference \k<name> and string-keyed filter/code properties.
        {
          filename: 'rolldown.config.mts',
          code: `const extra = {}
const k = 'x'
export const plugin = {
  name: 'edge-cases',
  ...extra,
  [k]: 1,
  1: 2,
  resolveId: {
    handler() { return null },
  },
  transform: {
    'filter': {
      ...extra,
      moduleType: 'js',
      'code': [/(?<g>a)\\k<g>/, /(?:foo)/, new RegExp('bar\\\\')],
    },
    handler(code) { return code },
  },
}\n`,
          errors: [{ messageId: 'regressFallback' }],
        },
      ],
    })
  })

  it('handles rolldownVersion comparisons and defensive AST edge cases', () => {
    const runWithVersion = (rolldownVersion?: string) => {
      const reports: Array<{ messageId: string }> = []
      const listener = rule.create({
        filename: 'rolldown.config.mts',
        options: rolldownVersion === undefined ? [] : [{ rolldownVersion }],
        report(desc: { messageId: string }) {
          reports.push(desc)
        },
      } as never)
      const filterObj = {
        type: 'ObjectExpression',
        properties: [
          { type: 'SpreadElement' },
          {
            type: 'Property',
            computed: false,
            key: undefined,
            value: { type: 'Literal', value: 1 },
          },
          {
            type: 'Property',
            computed: false,
            key: { type: 'Identifier', name: 'code' },
            value: {
              type: 'ArrayExpression',
              elements: [
                { type: 'Literal', regex: null },
                { type: 'Literal', regex: { pattern: '\\bfoo\\b', flags: '' } },
              ],
            },
          },
        ],
      }
      const hookProp = {
        type: 'Property',
        computed: false,
        key: { type: 'Identifier', name: 'transform' },
        value: {
          type: 'ObjectExpression',
          properties: [
            {
              type: 'Property',
              computed: false,
              key: { type: 'Identifier', name: 'filter' },
              value: filterObj,
            },
          ],
        },
      }
      listener.Property?.(hookProp as never)
      listener['Program:exit']?.({} as never)
      return reports
    }

    assert.equal(runWithVersion('invalid').length, 1)
    assert.equal(runWithVersion('0.9.9').length, 1)
    assert.equal(runWithVersion('2.0.0').length, 0)
    assert.equal(runWithVersion('1.4.9').length, 1)
    assert.equal(runWithVersion('1.6.0').length, 0)
    assert.equal(runWithVersion('1.5.0').length, 1)
    assert.equal(runWithVersion('1.5.1').length, 0)
  })
})

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import type {
  AstNode,
  RuleContext,
} from '../../../../../../.config/oxlint-plugin/lib/rule/types.mts'
import rule from '../../../../../../.config/oxlint-plugin/pulk/no-barrel-file/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('no-barrel-file', () => {
  it('flags pure re-export barrels and allows real modules and package entrypoints', () => {
    new RuleTester().run('no-barrel-file', rule, {
      valid: [
        { code: 'export const value = 1\n' },
        { code: 'export function run(): number { return 1 }\n' },
        {
          code: "export { helper } from './helper.mts'\nexport const own = true\n",
        },
        {
          code: "import { helper } from './helper.mts'\nexport const run = helper\n",
        },
        { code: '// comment-only file\n' },
        {
          code: "export { foo } from './foo.mts'\n",
          filename: 'packages/demo/index.mts',
        },
        {
          code: "export * from './core.mts'\n",
          filename: 'packages/demo/src/index.mts',
        },
        {
          code: "export type { Foo } from './foo.mts'\n",
          filename: 'src/types/shim.d.mts',
        },
      ],
      invalid: [
        {
          code: "export * from './leaf.mts'\n",
          filename: 'scripts/quality/image/optim/index.mts',
          errors: [{ messageId: 'barrelFile' }],
        },
        {
          code: "export * as ns from './leaf.mts'\n",
          filename: 'src/internal/helpers.mts',
          errors: [{ messageId: 'barrelFile' }],
        },
        {
          code: "export { alpha, beta } from './leaf.mts'\n",
          filename: 'scripts/quality/image/optim/shared.mts',
          errors: [{ messageId: 'barrelFile' }],
        },
        {
          code: "export type { Foo } from './types.mts'\nexport { bar } from './bar.mts'\n",
          filename: 'src/internal/index.mts',
          errors: [{ messageId: 'barrelFile' }],
        },
      ],
    })
  })

  it('resolves package.json entrypoints, handles empty/relative/root paths, and skips directives and empty statements', t => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-barrel-'))
    t.after(() => rmSync(tmp, { recursive: true, force: true }))
    const pkgDir = path.join(tmp, 'pkg')
    mkdirSync(path.join(pkgDir, 'src'), { recursive: true })
    writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({
        main: './dist/main.js',
        exports: {
          '.': ['./src/entry.mts'],
          './feature': { import: './dist/feature.mjs' },
        },
      }),
    )
    const badPkgDir = path.join(tmp, 'bad-pkg', 'src')
    mkdirSync(badPkgDir, { recursive: true })
    writeFileSync(path.join(tmp, 'bad-pkg', 'package.json'), '{not-json')

    const runProgram = (filename: string, body: unknown[]) => {
      const reported: unknown[] = []
      const visitors = rule.create({
        filename,
        report(arg: unknown) {
          reported.push(arg)
        },
      } as unknown as RuleContext)
      visitors.Program?.({
        type: 'Program',
        body,
      } as unknown as AstNode<'Program'>)
      return reported
    }

    const barrelBody = [{ type: 'ExportAllDeclaration' }]
    assert.deepEqual(
      runProgram(path.join(pkgDir, 'src/main.mts'), barrelBody),
      [],
    )
    assert.deepEqual(
      runProgram(path.join(pkgDir, 'src/entry.mts'), barrelBody),
      [],
    )
    assert.deepEqual(
      runProgram(path.join(pkgDir, 'src/feature.mts'), barrelBody),
      [],
    )

    assert.equal(
      runProgram(path.join(pkgDir, 'src/not-entry.mts'), barrelBody).length,
      1,
    )
    assert.equal(
      runProgram(path.join(badPkgDir, 'barrel.mts'), barrelBody).length,
      1,
    )
    assert.equal(runProgram('relative/barrel.mts', barrelBody).length, 1)
    assert.equal(runProgram('', barrelBody).length, 1)
    assert.equal(runProgram('/root-only-barrel.mts', barrelBody).length, 1)

    const directiveBody = [
      { type: 'EmptyStatement' },
      { type: 'ExpressionStatement', directive: 'use strict' },
      { type: 'ExportAllDeclaration' },
    ]
    assert.equal(
      runProgram('src/directive-barrel.mts', directiveBody).length,
      1,
    )
  })
})

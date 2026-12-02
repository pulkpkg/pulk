import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import rule, {
  normalizerImportSourceForFile,
} from '../../../../../../.config/oxlint-plugin/pulk/paths-are-normalized-before-match-at-edit/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('paths-are-normalized-before-match-at-edit', () => {
  it('requires normalizePath() before separator-sensitive regex/string operations on path variables', () => {
    const expectedImport = normalizerImportSourceForFile(
      path.join(os.tmpdir(), 'dummy', 'cases', 'invalid-3', 'fixture.ts'),
    )

    new RuleTester().run('paths-are-normalized-before-match-at-edit', rule, {
      valid: [
        {
          code: "import { normalizePath } from './paths/normalize.mts'\nconst norm = normalizePath(filePath)\nexport const parts = norm.split('/')\n",
        },
        {
          code: "export const parts = rawLabel.split('-')\n",
        },
        {
          code: "export const parts = filePath.split('/')\n",
          filename: '.pulk/scripts/paths/normalize.mts',
        },
        {
          code: "export function checks(filePath: string, sep: string, getPath: () => string) {\n  const x = 'a'\n  const { a } = { a: 1 }\n  return [x, a, filePath.split(), filePath.split(sep), /foo/.test(filePath), /[/\\\\]/.test(), /[/\\\\]/.test('a/b'), 'abc'.includes('/'), getPath().split('/')]\n}\n",
        },
        {
          code: "import path from 'node:path'\nimport * as pathNs from 'path'\nimport { join } from 'node:path'\nimport { fileURLToPath } from 'node:url'\nimport { normalizePath } from './paths/normalize.mts'\nexport function viaPath(a: string, b: string, u: string) {\n  const p1 = normalizePath(path.join(a, b))\n  const p2 = normalizePath(join(pathNs.resolve(a), b))\n  let p3 = fileURLToPath(u)\n  p3 = normalizePath(p3)\n  return [p1.split('/'), p2.split('/'), p3.split('/')]\n}\n",
        },
      ],
      invalid: [
        {
          code: "import { normalizePath } from './paths/normalize.mts'\nexport function check(filePath: string) { return /[/\\\\]/.test(filePath) }\n",
          errors: [{ messageId: 'normalizeBeforeRegexMatch' }],
          output:
            "import { normalizePath } from './paths/normalize.mts'\nexport function check(filePath: string) { return /[/\\\\]/.test(normalizePath(filePath)) }\n",
        },
        {
          code: "import { normalizePath } from './paths/normalize.mts'\nexport function parts(filePath: string) { return filePath.split('/') }\n",
          errors: [{ messageId: 'normalizeBeforeStringSep' }],
          output:
            "import { normalizePath } from './paths/normalize.mts'\nexport function parts(filePath: string) { return normalizePath(filePath).split('/') }\n",
        },
        {
          code: "export function noImports(filePath: string) { return filePath.split('/') }\n",
          errors: [{ messageId: 'normalizeBeforeStringSep' }],
          output: null,
        },
        {
          code: "import { join } from 'node:path'\nexport function autoImport(target: string) {\n  const full = join(target, 'a')\n  return [full.split('/'), target.startsWith('/')]\n}\n",
          errors: [
            { messageId: 'normalizeBeforeStringSep' },
            { messageId: 'normalizeBeforeStringSep' },
          ],
          output: `import { join } from 'node:path'\nimport { normalizePath } from '${expectedImport}'\nexport function autoImport(target: string) {\n  const full = join(target, 'a')\n  return [normalizePath(full).split('/'), normalizePath(target).startsWith('/')]\n}\n`,
        },
      ],
    })
  })

  it('resolves normalizer import paths across repo and template layers', () => {
    assert.equal(
      normalizerImportSourceForFile('/repo/foo.ts', '/repo'),
      '.pulk/scripts/paths/normalize.mts',
    )
    assert.equal(
      normalizerImportSourceForFile(
        '/repo/template/base/universal/src/a.ts',
        '/repo',
      ),
      '../.pulk/scripts/paths/normalize.mts',
    )
    assert.equal(
      normalizerImportSourceForFile(
        '/repo/template/overrides/win/src/a.ts',
        '/repo',
      ),
      '../.pulk/scripts/paths/normalize.mts',
    )
    assert.equal(
      normalizerImportSourceForFile('/repo/template/preset/cli', '/repo'),
      '.pulk/scripts/paths/normalize.mts',
    )
    assert.equal(
      normalizerImportSourceForFile(
        '/repo/template/base/conditional/linux/src/a.ts',
        '/repo',
      ),
      '../.pulk/scripts/paths/normalize.mts',
    )
    assert.equal(
      normalizerImportSourceForFile(
        '/repo/template/base/conditional/linux',
        '/repo',
      ),
      '../../../.pulk/scripts/paths/normalize.mts',
    )
    // File in the exact same directory as normalize.mts prefixes './'.
    assert.equal(
      normalizerImportSourceForFile(
        '/repo/.pulk/scripts/paths/other.mts',
        '/repo',
      ),
      './normalize.mts',
    )

    // Non-regex literal in .replace() is ignored by isSeparatorRegexLiteral.
    const reports: unknown[] = []
    const listener = rule.create({
      filename: '/repo/src/foo.mts',
      sourceCode: { text: '', getScope: () => null },
      report(arg: unknown) {
        reports.push(arg)
      },
    } as never)
    listener.CallExpression?.({
      type: 'CallExpression',
      callee: {
        type: 'MemberExpression',
        computed: false,
        object: { type: 'Identifier', name: 're' },
        property: { type: 'Identifier', name: 'test' },
      },
      arguments: [{ type: 'Identifier', name: 'filePath' }],
      range: [0, 17],
      loc: { start: { line: 1 } },
    } as never)
    assert.equal(reports.length, 0)
  })
})

import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'

import { normalizerImportSourceForFile } from '../../.config/oxlint-plugin/pulk/paths-are-normalized-before-match-at-edit/index.mts'

test('builds normalizer imports for rendered template paths', () => {
  const cwd = process.cwd()
  const cases = [
    ['.pulk/scripts/check/sample.mts', '../paths/normalize.mts'],
    [
      'packages/ai/catalog/hooks/pulk/sample/index.mts',
      '../../../../../../.pulk/scripts/paths/normalize.mts',
    ],
    [
      '.config/oxlint-plugin/pulk/rule/index.mts',
      '../../../../.pulk/scripts/paths/normalize.mts',
    ],
    [
      'template/base/conditional/test/.config/repo/vitest.settings.mts',
      '../../.pulk/scripts/paths/normalize.mts',
    ],
    [
      '.claude/hooks/pulk/sample/index.mts',
      '../../../../.pulk/scripts/paths/normalize.mts',
    ],
  ] as const

  for (const [file, expected] of cases) {
    assert.equal(
      normalizerImportSourceForFile(path.resolve(cwd, file), cwd),
      expected,
      file,
    )
  }
})

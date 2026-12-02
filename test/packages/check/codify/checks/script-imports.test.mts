import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  checkScriptImports,
  checkScriptImportsText,
  extractStaticRelativeImports,
  runCheckScriptImportsCli,
} from '../../../../../packages/check/codify/checks/script-imports.mts'

test('extractStaticRelativeImports parses imports/exports and ignores comments and template literals', () => {
  const source = [
    "import { foo } from '../ok.mts'",
    "import type { Bar } from '../../shared/types.mts'",
    "import './side-effect.mts'",
    "export { baz } from '../reexport.mts'",
    "export * from '../star.mts'",
    "// import { nope } from '../commented.mts'",
    "/* export * from '../block-comment.mts' */",
    'const template = `',
    "import { fake } from '../template-fake.mts'",
    '`',
    'const str = "import { x } from \'./string-fake.mts\'"',
    'export interface Something {',
    '  note: string',
    '}',
  ].join('\n')

  assert.deepEqual(
    extractStaticRelativeImports(source).map(ref => ref.specifier),
    [
      './ok.mts',
      '../shared/types.mts',
      './side-effect.mts',
      './reexport.mts',
      './star.mts',
    ],
  )
})

test('checkScriptImports flags missing relative files and passes live Pulk repo', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-scriptimp-'))
  try {
    mkdirSync(path.join(root, 'scripts/lib'), { recursive: true })
    writeFileSync(
      path.join(root, 'scripts/lib/helper.mts'),
      'export const x = 1\n',
    )
    writeFileSync(
      path.join(root, 'scripts/ok.mts'),
      "import { x } from '../lib/helper.mts'\nexport const y = x\n",
    )
    assert.equal(runCheckScriptImportsCli([], root), 0)
    assert.equal(runCheckScriptImportsCli(['--json'], root), 0)

    writeFileSync(
      path.join(root, 'scripts/broken.mts'),
      "import { nope } from '../lib/missing.mts'\nexport const z = nope\n",
    )
    const summary = checkScriptImports(root)
    assert.equal(summary.ok, false)
    assert.equal(summary.brokenFiles, 1)
    assert.equal(summary.violations.length, 1)
    assert.equal(summary.violations[0]?.rule, 'broken-relative-import')
    assert.equal(summary.violations[0]?.resolvedPath, 'scripts/lib/missing.mts')
    assert.equal(runCheckScriptImportsCli([], root), 1)

    const textCheck = checkScriptImportsText(
      root,
      'scripts/broken.mts',
      "import { nope } from '../lib/missing.mts'\n",
    )
    assert.equal(textCheck.checkedImports, 1)
    assert.equal(textCheck.violations.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/script-imports.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.equal(checkScriptImports().ok, true)
})

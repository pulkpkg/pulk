import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  inspectScriptSource,
  validateCatalogQuality,
} from '../../../../../packages/check/codify/catalog/run.mts'
import {
  checkScriptSource,
  checkScriptSurface,
  countDistinctCliFlags,
  runCheckScriptSurfaceCli,
} from '../../../../../packages/check/codify/checks/script-surface.mts'

test('countDistinctCliFlags ignores standard --help/--describe/--json flags', () => {
  const src = `
    args.includes('--help')
    args.includes('--describe')
    args.includes('--json')
    args.includes('--alpha')
    args.includes('--beta')
    args.includes('--alpha')
  `
  assert.deepEqual(countDistinctCliFlags(src), ['--alpha', '--beta'])
})

test('checkScriptSource flags unguarded runMain, missing describe meta, and flag-heavy CLIs', () => {
  const unguarded = 'runMain(() => 0)\n'
  assert.deepEqual(
    checkScriptSource('scripts/bad.mts', unguarded).map(v => v.rule),
    [
      'unguarded-run-main',
      'cli-missing-describe-meta',
      'cli-missing-help-meta',
    ],
  )

  const flagHeavy = [
    'const meta = { describe: "Heavy CLI", help: "Usage: heavy" }',
    'if (isMainModule(import.meta.url)) runMain(() => 0, meta)',
    "const flags = ['--a', '--b', '--c', '--d']",
  ].join('\n')
  assert.deepEqual(
    checkScriptSource('scripts/heavy.mts', flagHeavy, 3).map(v => v.rule),
    ['flag-heavy-cli'],
  )

  const boolJson = [
    "const meta = { describe: 'Bad json', help: 'Usage: bad', json: true }",
    'if (isMainModule(import.meta.url)) runMain(() => 0, meta)',
  ].join('\n')
  assert.deepEqual(
    checkScriptSource('scripts/bad-json.mts', boolJson).map(v => v.rule),
    ['invalid-cli-json-contract'],
  )

  for (const mode of ['native', 'result', 'none']) {
    const okJson = [
      `const meta = { describe: 'Ok', help: 'Usage: ok', json: '${mode}' }`,
      'if (isMainModule(import.meta.url)) runMain(() => 0, meta)',
    ].join('\n')
    assert.deepEqual(checkScriptSource('scripts/ok.mts', okJson), [])
  }
})

test('checkScriptSurface flags shell scripts under scripts/ and supports CLI execution', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-script-surface-'))
  try {
    assert.equal(checkScriptSurface(root).scannedScripts, 0)

    mkdirSync(path.join(root, 'scripts'), { recursive: true })
    writeFileSync(
      path.join(root, 'scripts/clean.mts'),
      'const meta = { describe: "Clean", help: "Usage: clean" }\nif (isMainModule(import.meta.url)) runMain(() => 0, meta)\n',
    )
    assert.equal(checkScriptSurface(root).ok, true)
    assert.equal(runCheckScriptSurfaceCli([], root), 0)
    assert.equal(runCheckScriptSurfaceCli(['--json'], root), 0)

    writeFileSync(path.join(root, 'scripts/legacy.sh'), '#!/bin/sh\necho hi\n')
    const bad = checkScriptSurface(root)
    assert.equal(bad.ok, false)
    assert.deepEqual(
      bad.violations.map(v => v.rule),
      ['shell-script-in-scripts'],
    )
    assert.equal(runCheckScriptSurfaceCli(['--max-flags', '10'], root), 1)

    // package.json invoked .mts script missing isCli / describe / json
    rmSync(path.join(root, 'scripts/legacy.sh'))
    writeFileSync(
      path.join(root, 'scripts/plain.mts'),
      'console.log("no meta")\n',
    )
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { plain: 'node scripts/plain.mts' } }),
    )
    const missingMeta = checkScriptSurface(root)
    assert.equal(missingMeta.ok, false)
    assert.deepEqual(
      missingMeta.violations.map(v => v.rule),
      ['package-script-missing-cli-meta'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('check-script-surface CLI executes via --describe', () => {
  const res = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/script-surface.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0)
  assert.match(res.stdout, /CLI scripts/)
})

test('checkScriptSource and validateCatalogQuality reject arbitrary invalid json contracts and parse complex recipes', () => {
  for (const badJson of ["'bogus'", "'envelope'", 'true', 'false']) {
    const src = `const meta = { describe: 'X', help: 'Usage: x', json: ${badJson} }\nif (isMainModule(import.meta.url)) runMain(() => 0, meta)\n`
    assert.deepEqual(
      checkScriptSource('scripts/x.mts', src).map(v => v.rule),
      ['invalid-cli-json-contract'],
      `expected invalid-cli-json-contract for json: ${badJson}`,
    )
    const entry = inspectScriptSource('scripts/x.mts', src)
    const quality = validateCatalogQuality({
      schemaVersion: 1,
      scriptCount: 1,
      cliCount: 1,
      tasks: [],
      scripts: [entry],
    })
    assert.equal(
      quality.ok,
      false,
      `expected validateCatalogQuality failure for json: ${badJson}`,
    )
  }

  const complexSrc = [
    '#!/usr/bin/env node',
    'const SCRIPT_META = {',
    "  describe: 'Complex parser test',",
    "  help: 'Usage: complex',",
    "  json: 'native',",
    "  intents: ['check Bob\\'s [a] items'],",
    "  replaces: ['grep [a-z]+'],",
    '  recipes: [',
    '    {',
    "      intent: 'filter array[0] item\\'s state',",
    "      args: ['--filter', 'items[0]', '--label', 'it\\'s'],",
    '      mutates: false,',
    '    },',
    '  ],',
    '}',
  ].join('\n')
  const parsed = inspectScriptSource('scripts/complex.mts', complexSrc)
  assert.deepEqual(parsed.intents, ["check Bob's [a] items"])
  assert.deepEqual(parsed.replaces, ['grep [a-z]+'])
  assert.deepEqual(parsed.recipes, [
    {
      intent: "filter array[0] item's state",
      args: ['--filter', 'items[0]', '--label', "it's"],
      mutates: false,
    },
  ])
})

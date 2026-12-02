import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  checkLinterConfig,
  runCheckLinterConfigCli,
} from '../../../../../packages/check/codify/checks/linter-config.mts'

test('checkLinterConfig enforces oxlint+oxfmt only and validates oxc JSON files', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-linter-config-'))
  try {
    writeFileSync(path.join(root, '.oxlintrc.json'), '{"rules":{}}\n')
    writeFileSync(path.join(root, '.oxfmtrc.json'), '{}\n')
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        devDependencies: { oxlint: '1.97.0', oxfmt: '0.82.0' },
      }),
    )
    assert.equal(checkLinterConfig(root).ok, true)
    assert.equal(runCheckLinterConfigCli([], root), 0)
    assert.equal(runCheckLinterConfigCli(['--json'], root), 0)

    writeFileSync(path.join(root, '.eslintrc.json'), '{}')
    writeFileSync(path.join(root, 'biome.json'), '{}')
    writeFileSync(path.join(root, '.oxlintrc.json'), '{invalid')
    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({
        dependencies: { prettier: '3.0.0' },
        devDependencies: { eslint: '9.0.0' },
      }),
    )
    const bad = checkLinterConfig(root)
    assert.equal(bad.ok, false)
    assert.deepEqual(
      bad.violations.map(v => v.rule),
      [
        'forbidden-linter-config',
        'forbidden-linter-config',
        'forbidden-linter-dependency',
        'forbidden-linter-dependency',
        'invalid-oxc-config',
      ],
    )
    assert.equal(runCheckLinterConfigCli([], root), 1)

    // Relaxed typescript/no-explicit-any, disabled pulk/*, relaxed complexity, and disabled correctness
    writeFileSync(
      path.join(root, '.oxlintrc.json'),
      JSON.stringify({
        categories: { correctness: 'off' },
        rules: {
          'typescript/no-explicit-any': 'off',
          'pulk/no-status-emoji': 'warn',
          'eslint/complexity': ['error', 25],
        },
      }),
    )
    const relaxed = checkLinterConfig(root)
    assert.ok(
      relaxed.violations.some(v => v.rule === 'relaxed-no-explicit-any'),
    )
    assert.ok(
      relaxed.violations.some(v => v.rule === 'disabled-pulk-lint-rule'),
    )
    assert.ok(
      relaxed.violations.some(v => v.rule === 'relaxed-complexity-limit'),
    )
    assert.ok(
      relaxed.violations.some(v => v.rule === 'disabled-correctness-category'),
    )

    // Non-object, missing-rules, and string-severity eslint/complexity + minimal package.json
    writeFileSync(path.join(root, 'package.json'), '{}')
    writeFileSync(
      path.join(root, '.oxlintrc.json'),
      JSON.stringify({ rules: { 'eslint/complexity': 'off' } }),
    )
    assert.ok(
      checkLinterConfig(root).violations.some(
        v => v.rule === 'relaxed-complexity-limit',
      ),
    )
    writeFileSync(path.join(root, '.oxlintrc.json'), '[]')
    assert.equal(checkLinterConfig(root).checkedConfigs, 2)
    writeFileSync(path.join(root, '.oxlintrc.json'), '{}')
    assert.equal(checkLinterConfig(root).checkedConfigs, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('check-linter-config CLI executes on live repo and --describe', () => {
  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/linter-config.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.match(desc.stdout, /oxlint \+ oxfmt/)

  const live = checkLinterConfig()
  assert.equal(live.ok, true)
})

test('checkLinterConfig enforces ignorePatterns covering .gitmodules submodules', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-linter-submod-'))
  try {
    writeFileSync(
      path.join(root, '.gitmodules'),
      '[submodule "upstream/smolmaxxing"]\n\tpath = upstream/smolmaxxing\n[submodule "vendor/dep"]\n\tpath = vendor/dep\n',
    )
    writeFileSync(path.join(root, '.oxlintrc.json'), '{"rules":{}}\n')
    writeFileSync(path.join(root, '.oxfmtrc.json'), '{}\n')
    const missing = checkLinterConfig(root)
    assert.equal(missing.ok, false)
    assert.equal(
      missing.violations.filter(v => v.rule === 'missing-submodule-ignore')
        .length,
      4,
    )

    writeFileSync(
      path.join(root, '.oxlintrc.json'),
      JSON.stringify({
        rules: {},
        ignorePatterns: ['upstream/**', 'vendor/dep/**'],
      }),
    )
    writeFileSync(
      path.join(root, '.oxfmtrc.json'),
      JSON.stringify({
        ignorePatterns: ['**/upstream/**', '**/vendor/dep'],
      }),
    )
    assert.equal(checkLinterConfig(root).ok, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

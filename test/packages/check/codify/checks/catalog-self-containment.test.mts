import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  checkCatalogManifestSelfContainment,
  checkCatalogSelfContainment,
  extractStaticRelativeSpecifiers,
  runCheckCatalogSelfContainmentCli,
} from '../../../../../packages/check/codify/checks/catalog-self-containment.mts'
import { REPO_ROOT } from '../../../../../packages/check/codify/runtime.mts'
import { apply, plan } from '../../../../../src/pulk/plan.mts'

test('checkCatalogSelfContainment passes on the live repository manifest', () => {
  const summary = checkCatalogSelfContainment(REPO_ROOT)
  assert.equal(
    summary.ok,
    true,
    `expected catalog self-containment to pass, got violations: ${JSON.stringify(summary.violations)}`,
  )
  assert.equal(summary.present, true)
  assert.ok(summary.checkedEntries > 0)
  assert.ok(summary.checkedFiles > 0)
  assert.ok(summary.checkedImports > 0)

  const manifest = JSON.parse(
    readFileSync(
      path.join(REPO_ROOT, 'src/pulk/catalog/manifest.json'),
      'utf8',
    ),
  ) as { entries: Array<{ id: string }> }
  assert.ok(manifest.entries.some(entry => entry.id === 'check/codify'))
  assert.equal(
    manifest.entries.some(entry => entry.id === 'check/codify'),
    false,
  )
})

test('checkCatalogSelfContainment passes with present=false when manifest is absent', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'catalog-self-absent-'))
  try {
    const summary = checkCatalogSelfContainment(dir)
    assert.deepEqual(summary, {
      ok: true,
      present: false,
      checkedEntries: 0,
      checkedFiles: 0,
      checkedImports: 0,
      violations: [],
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCatalogSelfContainment reports malformed manifest JSON', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'catalog-self-badjson-'))
  try {
    mkdirSync(path.join(dir, 'src/pulk/catalog'), { recursive: true })
    writeFileSync(path.join(dir, 'src/pulk/catalog/manifest.json'), '{bad json')
    const summary = checkCatalogSelfContainment(dir)
    assert.equal(summary.ok, false)
    assert.equal(summary.violations.length, 1)
    assert.equal(summary.violations[0]?.rule, 'catalog-invalid-manifest')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCatalogManifestSelfContainment catches broken ESM, CJS, missing source, and unknown dependency', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'catalog-self-fail-'))
  try {
    mkdirSync(path.join(dir, 'packages/demo'), { recursive: true })
    writeFileSync(
      path.join(dir, 'packages/demo/entry.mts'),
      [
        "import { helper } from '../helper.mts'",
        "import { missing } from '../missing.mts'",
        "export { gone } from '../../shared/gone.mts'",
        '// import { ignored } from "../commented.mts"',
        'const text = "import x from \'./string-literal.mts\'"',
        'export { helper, missing, text }',
      ].join('\n'),
    )
    writeFileSync(
      path.join(dir, 'packages/demo/helper.mts'),
      'export const helper = 1\n',
    )
    writeFileSync(
      path.join(dir, 'packages/demo/legacy.cjs'),
      [
        "const ok = require('./present.cjs')",
        "const nope = require('./not-shipped.cjs')",
        '// const nope2 = require("./in-comment.cjs")',
        'module.exports = { ok, nope }',
      ].join('\n'),
    )
    writeFileSync(
      path.join(dir, 'packages/demo/present.cjs'),
      'module.exports = {}\n',
    )

    const summary = checkCatalogManifestSelfContainment(dir, {
      schemaVersion: 1,
      entries: [
        {
          id: 'demo/helper',
          files: {
            'packages/demo/helper.mts': '.pulk/scripts/demo/helper.mts',
            'packages/demo/present.cjs': '.pulk/scripts/demo/present.cjs',
          },
        },
        {
          id: 'demo/entry',
          dependencies: ['demo/helper', 'demo/nonexistent'],
          source: 'packages/demo/missing-hook.cjs',
          files: {
            'packages/demo/entry.mts': '.pulk/scripts/demo/entry.mts',
            'packages/demo/legacy.cjs': '.pulk/scripts/demo/legacy.cjs',
            'packages/demo/missing-src.mts':
              '.pulk/scripts/demo/missing-src.mts',
          },
        },
      ],
    })

    assert.equal(summary.ok, false)
    const rules = summary.violations.map(v => v.rule)
    assert.ok(rules.includes('catalog-unknown-dependency'))
    assert.ok(rules.includes('catalog-missing-source'))
    assert.equal(
      summary.violations.filter(v => v.rule === 'catalog-broken-inlined-import')
        .length,
      3,
    )
    assert.ok(
      summary.violations.some(v => v.specifier === './missing.mts'),
      'expected missing ESM import violation',
    )
    assert.ok(
      summary.violations.some(v => v.specifier === '../shared/gone.mts'),
      'expected missing ESM re-export violation',
    )
    assert.ok(
      summary.violations.some(v => v.specifier === './not-shipped.cjs'),
      'expected missing CJS require violation',
    )
    assert.equal(
      summary.violations.some(
        v =>
          v.specifier === './helper.mts' ||
          v.specifier === './present.cjs' ||
          v.specifier === './commented.mts' ||
          v.specifier === './string-literal.mts' ||
          v.specifier === './in-comment.cjs',
      ),
      false,
      'valid dependency imports and non-code comments/strings must not be flagged',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('extractStaticRelativeSpecifiers handles ESM imports, dynamic import(), and CJS require without false positives', () => {
  const refs = extractStaticRelativeSpecifiers(
    [
      "import { a } from '../a.mts'",
      "const b = require('./b.cjs')",
      "const dyn = await import('../dyn.mts')",
      "const c = require('node:fs')",
      "// require('./ignored.cjs')",
      "// import('../ignored-dyn.mts')",
    ].join('\n'),
  )
  assert.deepEqual(refs, [
    { line: 1, specifier: './a.mts' },
    { line: 2, specifier: './b.cjs' },
    { line: 3, specifier: './dyn.mts' },
  ])
})

test('checkCatalogManifestSelfContainment flags malformed and duplicate entries', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'catalog-self-dup-'))
  try {
    mkdirSync(path.join(dir, 'packages/demo'), { recursive: true })
    writeFileSync(
      path.join(dir, 'packages/demo/a.mts'),
      'export const a = 1\n',
    )
    const summary = checkCatalogManifestSelfContainment(dir, {
      schemaVersion: 1,
      entries: [
        { id: '' },
        {
          id: 'demo/a',
          files: { 'packages/demo/a.mts': '.pulk/scripts/demo/a.mts' },
        },
        {
          id: 'demo/a',
          files: { 'packages/demo/a.mts': '.pulk/scripts/demo/a.mts' },
        },
      ],
    })
    assert.equal(summary.ok, false)
    assert.equal(
      summary.violations.filter(v => v.rule === 'catalog-invalid-manifest')
        .length,
      2,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inlined check/codify snippet runs all thin wrappers cleanly in an isolated consumer repo', () => {
  const consumer = mkdtempSync(path.join(tmpdir(), 'pulk-inlined-codify-'))
  try {
    writeFileSync(
      path.join(consumer, 'package.json'),
      JSON.stringify(
        {
          name: 'consumer-fixture',
          version: '1.0.0',
          private: true,
          type: 'module',
          engines: { node: '>=22' },
          scripts: {
            'check:codify': 'node .pulk/scripts/codify/check.mts',
            'check:outputs': 'node .pulk/scripts/codify/check-outputs.mts',
            'gen:catalog': 'node .pulk/scripts/codify/catalog.mts --write',
          },
        },
        null,
        2,
      ) + '\n',
    )
    mkdirSync(path.join(consumer, '.config'), { recursive: true })
    writeFileSync(
      path.join(consumer, '.config/script-outputs.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          outputs: [
            {
              output: 'data/scripts-catalog.generated.json',
              generator: '.pulk/scripts/codify/catalog.mts',
              args: ['--write'],
              checkArgs: ['--check'],
            },
            {
              output: 'data/actions-registry.generated.json',
              generator: '.pulk/scripts/codify/route.mts',
              args: ['--write'],
              checkArgs: ['--check'],
            },
          ],
        },
        null,
        2,
      ) + '\n',
    )
    const proposal = plan(consumer, ['check/codify', 'repository/commands'])
    apply(proposal)

    const expectedTargets = [
      '.pulk/scripts/codify/codify.generated.mjs',
      '.pulk/scripts/codify/codify-scoped.generated.mjs',
      '.pulk/scripts/codify/codify-hook.generated.mjs',
      '.pulk/scripts/codify/check.mts',
      '.pulk/scripts/codify/scoped.mts',
      '.pulk/scripts/codify/catalog.mts',
      '.pulk/scripts/codify/check-outputs.mts',
      '.pulk/scripts/codify/check-prose-recipes.mts',
      '.pulk/scripts/codify/check-shell-hook.mts',
      '.pulk/scripts/codify/scaffold.mts',
      '.pulk/scripts/codify/route.mts',
    ]
    for (const rel of expectedTargets) {
      assert.ok(
        existsSync(path.join(consumer, rel)),
        `expected inlined target to exist: ${rel}`,
      )
    }

    const wrapperChecks: ReadonlyArray<readonly [string, readonly string[]]> = [
      ['.pulk/scripts/codify/check.mts', ['--describe']],
      ['.pulk/scripts/codify/scoped.mts', ['--files', 'package.json']],
      ['.pulk/scripts/codify/catalog.mts', ['--write']],
      ['.pulk/scripts/codify/route.mts', ['--write']],
      ['.pulk/scripts/codify/check-outputs.mts', []],
      ['.pulk/scripts/codify/check-prose-recipes.mts', ['--json']],
      ['.pulk/scripts/codify/scaffold.mts', ['--describe']],
    ]
    for (const [scriptRel, args] of wrapperChecks) {
      const res = spawnSync(process.execPath, [scriptRel, ...args], {
        cwd: consumer,
        encoding: 'utf8',
      })
      assert.equal(
        res.status,
        0,
        `${scriptRel} ${args.join(' ')} failed (exit ${String(res.status)}): ${res.stderr}`,
      )
    }

    // Verify full check.mts executes cleanly end-to-end inside consumer repo
    // (produces structured JSON report with catalog, outputs, scriptImports, and shellHook green).
    const fullCheckRes = spawnSync(
      process.execPath,
      ['.pulk/scripts/codify/check.mts', '--json'],
      { cwd: consumer, encoding: 'utf8' },
    )
    const fullReport = JSON.parse(fullCheckRes.stdout) as {
      catalog: { ok: boolean }
      outputs: { ok: boolean; checked: number }
      scriptImports: { ok: boolean }
      shellHook: { ok: boolean }
    }
    assert.equal(fullReport.catalog.ok, true)
    assert.equal(fullReport.outputs.ok, true)
    assert.equal(fullReport.outputs.checked, 2)
    assert.equal(fullReport.scriptImports.ok, true)
    assert.equal(fullReport.shellHook.ok, true)

    // Verify PreToolUse hook blocks inline node -e via both --command and Claude stdin JSON.
    const hookRes = spawnSync(
      process.execPath,
      [
        '.pulk/scripts/codify/check-shell-hook.mts',
        '--command',
        "node -e \"fs.writeFileSync('a', 'b')\"",
        '--json',
      ],
      { cwd: consumer, encoding: 'utf8' },
    )
    assert.equal(hookRes.status, 2)
    const hookJson = JSON.parse(hookRes.stdout) as { decision: string }
    assert.equal(hookJson.decision, 'block')

    const stdinHookRes = spawnSync(
      process.execPath,
      ['.pulk/scripts/codify/check-shell-hook.mts'],
      {
        cwd: consumer,
        encoding: 'utf8',
        input: JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: "node -e \"fs.writeFileSync('a', 'b')\"" },
        }),
      },
    )
    assert.equal(stdinHookRes.status, 2)

    // Verify repository/commands docs.mts can load checkTimelessDocsText via ../codify/codify.generated.mjs.
    const docsRes = spawnSync(
      process.execPath,
      ['.pulk/scripts/repository/commands.mts', 'check:docs'],
      { cwd: consumer, encoding: 'utf8' },
    )
    assert.equal(
      docsRes.status,
      0,
      `repository/commands check:docs failed: ${docsRes.stderr}`,
    )

    assert.equal(
      existsSync(path.join(consumer, 'data/scripts-catalog.generated.json')),
      true,
    )
    assert.equal(
      existsSync(path.join(consumer, 'data/actions-registry.generated.json')),
      true,
    )
  } finally {
    rmSync(consumer, { recursive: true, force: true })
  }
})

test('runCheckCatalogSelfContainmentCli returns 0 on live repo and 1 on broken manifest', () => {
  assert.equal(runCheckCatalogSelfContainmentCli(['--json'], REPO_ROOT), 0)
  const dir = mkdtempSync(path.join(tmpdir(), 'catalog-self-cli-'))
  try {
    mkdirSync(path.join(dir, 'src/pulk/catalog'), { recursive: true })
    writeFileSync(
      path.join(dir, 'src/pulk/catalog/manifest.json'),
      JSON.stringify({ schemaVersion: 1, entries: 'not-an-array' }),
    )
    assert.equal(runCheckCatalogSelfContainmentCli([], dir), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

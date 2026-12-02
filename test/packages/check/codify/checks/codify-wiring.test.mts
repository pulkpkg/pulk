import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { checkCodifyWiring } from '../../../../../packages/check/codify/checks/codify-wiring.mts'
import { REPO_ROOT } from '../../../../../packages/check/codify/runtime.mts'
import { withRepoFileIndex } from '../../../../../packages/check/codify/shared.mts'

test('checkCodifyWiring passes on the live repository', () => {
  const summary = checkCodifyWiring(REPO_ROOT)
  assert.equal(
    summary.ok,
    true,
    `expected codify wiring to pass, got violations: ${JSON.stringify(summary.violations)}`,
  )
  assert.ok(summary.checkedReferences > 0, 'expected references to be checked')
})

test('checkCodifyWiring flags missing hook, script, output, and rust paths', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codify-wiring-'))
  try {
    mkdirSync(path.join(dir, '.agents'), { recursive: true })
    mkdirSync(path.join(dir, '.config'), { recursive: true })
    mkdirSync(path.join(dir, 'packages/check/native/src/bin'), {
      recursive: true,
    })

    writeFileSync(
      path.join(dir, '.agents/hooks.json'),
      JSON.stringify({
        'codify': {
          PreToolUse: [
            {
              hooks: [
                {
                  type: 'command',
                  command: 'node packages/check/codify/dist/missing-hook.mjs',
                },
              ],
            },
          ],
        },
      }),
    )
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        scripts: {
          broken: 'node scripts/missing-script.mts',
        },
      }),
    )
    writeFileSync(
      path.join(dir, '.config/script-outputs.json'),
      JSON.stringify({
        outputs: [
          {
            output: 'data/missing-output.json',
            generator: 'scripts/missing-gen.mts',
          },
        ],
      }),
    )
    writeFileSync(
      path.join(dir, 'packages/check/native/src/bin/pulk-check.rs'),
      'let p = repo_root.join("packages/check/codify/dist/missing-ctl.mjs");\n',
    )

    const summary = checkCodifyWiring(dir)
    assert.equal(summary.ok, false)
    assert.equal(summary.violations.length, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCodifyWiring flags missing scripts and node -e in actions-registry redirects', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codify-wiring-redirects-'))
  try {
    mkdirSync(path.join(dir, 'data'), { recursive: true })
    writeFileSync(
      path.join(dir, 'data/actions-registry.generated.json'),
      JSON.stringify({
        redirects: [
          { canonicalCommand: 'node scripts/missing-redirect.mts' },
          { canonicalCommand: 'node -e "fetch(\'https://example.com\')"' },
        ],
      }),
    )

    const summary = checkCodifyWiring(dir)
    assert.equal(summary.ok, false)
    assert.equal(summary.violations.length, 2)
    assert.ok(
      summary.violations.some(v =>
        v.referencedPath.includes('missing-redirect.mts'),
      ),
    )
    assert.ok(
      summary.violations.some(v => v.message.includes('inline `node -e`')),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCodifyWiring verifies node script refs in .githooks and root/package workflows', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codify-wiring-hooks-wf-'))
  try {
    mkdirSync(path.join(dir, '.githooks'), { recursive: true })
    mkdirSync(path.join(dir, '.github/workflows'), { recursive: true })
    mkdirSync(path.join(dir, 'packages/ship/github/workflows'), {
      recursive: true,
    })
    writeFileSync(
      path.join(dir, '.githooks/pre-commit'),
      '#!/bin/sh\nnode scripts/missing-hook.mts\n',
    )
    writeFileSync(
      path.join(dir, '.github/workflows/ci.yml'),
      'jobs:\n  test:\n    steps:\n      - run: node scripts/missing-root-wf.mts\n',
    )
    writeFileSync(
      path.join(dir, 'packages/ship/github/workflows/ship.yml'),
      'jobs:\n  ship:\n    steps:\n      - run: node scripts/missing-pkg-wf.mts\n',
    )

    const summary = checkCodifyWiring(dir)
    assert.equal(summary.ok, false)
    assert.equal(summary.violations.length, 3)
    assert.ok(
      summary.violations.some(
        v => v.referencedPath === 'scripts/missing-hook.mts',
      ),
    )
    assert.ok(
      summary.violations.some(
        v => v.referencedPath === 'scripts/missing-root-wf.mts',
      ),
    )
    assert.ok(
      summary.violations.some(
        v => v.referencedPath === 'scripts/missing-pkg-wf.mts',
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCodifyWiring flags orphaned packages/check/codify/check-*.mts modules', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codify-wiring-orphan-'))
  try {
    mkdirSync(path.join(dir, 'packages/check/codify'), { recursive: true })
    writeFileSync(
      path.join(dir, 'packages/check/codify/runner.mts'),
      "import { checkWired } from '../check-wired.mts'\nexport { checkWired }\n",
    )
    writeFileSync(
      path.join(dir, 'packages/check/codify/check-wired.mts'),
      'export function checkWired() { return { ok: true, violations: [] } }\n',
    )
    writeFileSync(
      path.join(dir, 'packages/check/codify/check-orphan.mts'),
      'export function checkOrphan() { return { ok: true, violations: [] } }\n',
    )
    writeFileSync(
      path.join(dir, 'packages/check/codify/checks/bundle-v8-proof.mts'),
      'export {}\n',
    )

    const summary = checkCodifyWiring(dir)
    assert.equal(summary.ok, false)
    assert.equal(summary.violations.length, 1)
    assert.equal(
      summary.violations[0]?.referencedPath,
      'packages/check/codify/check-orphan.mts',
    )
    assert.match(summary.violations[0]?.message ?? '', /Orphaned checker/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('checkCodifyWiring enforces Stop hook wiring in .agents/hooks.json and index.mts checker re-exports', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'codify-wiring-stop-index-'))
  try {
    mkdirSync(path.join(dir, '.agents'), { recursive: true })
    mkdirSync(path.join(dir, 'packages/check/codify/dist'), { recursive: true })
    writeFileSync(
      path.join(dir, 'packages/check/codify/dist/codify-hook.generated.mjs'),
      'export {}\n',
    )
    writeFileSync(
      path.join(dir, '.agents/hooks.json'),
      JSON.stringify({
        'codify': {
          PreToolUse: [
            {
              hooks: [
                {
                  type: 'command',
                  command:
                    'node packages/check/codify/dist/codify-hook.generated.mjs --format agents',
                },
              ],
            },
          ],
        },
      }),
    )
    writeFileSync(
      path.join(dir, 'packages/check/codify/runner.mts'),
      "import { checkAlpha } from '../check-alpha.mts'\nimport { checkBeta } from '../check-beta.mts'\nexport { checkAlpha, checkBeta }\n",
    )
    writeFileSync(
      path.join(dir, 'packages/check/codify/index.mts'),
      "export { checkAlpha } from '../check-alpha.mts'\n",
    )
    writeFileSync(
      path.join(dir, 'packages/check/codify/check-alpha.mts'),
      'export function checkAlpha() { return { ok: true, violations: [] } }\n',
    )
    writeFileSync(
      path.join(dir, 'packages/check/codify/check-beta.mts'),
      'export function checkBeta() { return { ok: true, violations: [] } }\n',
    )

    const summary = checkCodifyWiring(dir)
    assert.equal(summary.ok, false)
    assert.ok(
      summary.violations.some(
        v => v.referencedPath === '.agents/hooks.json#codify.Stop',
      ),
    )
    assert.ok(
      summary.violations.some(
        v =>
          v.source === 'packages/check/codify/index.mts' &&
          v.referencedPath === 'packages/check/codify/check-beta.mts',
      ),
    )
    const indexedSummary = withRepoFileIndex(dir, index => {
      index.fileSet.delete('.agents/hooks.json')
      return checkCodifyWiring(dir)
    })
    assert.ok(
      indexedSummary.violations.some(
        v => v.referencedPath === '.agents/hooks.json#codify.Stop',
      ),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  checkAiCatalog,
  checkAiCatalogText,
  checkCatalogFrontmatterModelEffort,
  runCheckAiCatalogCli,
} from '../../../../../packages/check/codify/checks/ai-catalog.mts'

test('checkAiCatalogText validates JSON, schema, duplicate IDs, kinds, and installState', () => {
  assert.deepEqual(
    checkAiCatalogText('{bad').violations.map(v => v.rule),
    ['ai-catalog-invalid-json'],
  )
  assert.deepEqual(
    checkAiCatalogText('{}').violations.map(v => v.rule),
    ['ai-catalog-invalid-schema'],
  )
  assert.deepEqual(
    checkAiCatalogText(
      JSON.stringify({
        schemaVersion: 1,
        assets: [
          {
            id: 'agent/a',
            kind: 'agent',
            source: 'agents/a.md',
            installState: 'disabled',
          },
        ],
      }),
    ),
    { checkedAssets: 1, violations: [] },
  )
  assert.deepEqual(
    checkAiCatalogText(
      JSON.stringify({
        schemaVersion: 0,
        assets: [
          'not-an-object',
          { id: 'dup', kind: 'rule', source: 'r.md', installState: 'disabled' },
          { id: 'dup', kind: 'rule', source: 'r2.md', installState: 'auto' },
          { id: '', kind: 'unknown', source: '' },
          { installState: 'auto' },
        ],
      }),
    ).violations.map(v => v.rule),
    [
      'ai-catalog-invalid-schema',
      'ai-catalog-invalid-asset',
      'ai-catalog-duplicate-id',
      'ai-catalog-unsafe-install-state',
      'ai-catalog-invalid-asset',
      'ai-catalog-invalid-asset',
      'ai-catalog-unsafe-install-state',
    ],
  )
})

test('checkAiCatalog runs on temp fixtures and live Pulk repo', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-aicat-'))
  try {
    assert.equal(checkAiCatalog(root).present, false)
    assert.equal(runCheckAiCatalogCli([], root), 0)

    mkdirSync(path.join(root, 'packages/ai/catalog'), { recursive: true })
    writeFileSync(
      path.join(root, 'packages/ai/catalog/manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        assets: [{ id: 'rule/x', kind: 'rule', source: 'rules/x.md' }],
      }),
    )
    assert.equal(runCheckAiCatalogCli([], root), 0)
    assert.equal(runCheckAiCatalogCli(['--json'], root), 0)

    writeFileSync(
      path.join(root, 'packages/ai/catalog/manifest.json'),
      JSON.stringify({ schemaVersion: 0, assets: [] }),
    )
    assert.equal(runCheckAiCatalogCli([], root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/ai-catalog.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.equal(checkAiCatalog().ok, true)
})

test('checkCatalogFrontmatterModelEffort enforces paired model and effort on catalog skills and agents', () => {
  assert.deepEqual(
    checkCatalogFrontmatterModelEffort(
      'packages/ai/catalog/skills/pulk/demo/SKILL.md',
      '---\nname: demo\nmodel: claude-haiku-4-5\neffort: low\n---\nbody\n',
    ),
    [],
  )
  assert.deepEqual(
    checkCatalogFrontmatterModelEffort(
      'packages/ai/catalog/skills/pulk/missing/SKILL.md',
      '---\nname: missing\n---\nbody\n',
    ).map(v => v.rule),
    ['ai-catalog-missing-model', 'ai-catalog-missing-effort'],
  )
  assert.deepEqual(
    checkCatalogFrontmatterModelEffort(
      'packages/ai/catalog/skills/pulk/no-fm/SKILL.md',
      '# No frontmatter\n',
    ).map(v => v.rule),
    ['ai-catalog-missing-model', 'ai-catalog-missing-effort'],
  )
  assert.deepEqual(
    checkCatalogFrontmatterModelEffort(
      'packages/ai/catalog/agents/pulk/subfloor.md',
      '---\nname: subfloor\nmodel: gpt-6-luna\neffort: high\n---\nbody\n',
    ).map(v => v.rule),
    ['ai-catalog-mismatched-effort'],
  )
  assert.deepEqual(
    checkCatalogFrontmatterModelEffort(
      'packages/ai/catalog/agents/pulk/bad.md',
      '---\nname: bad\nmodel: claude-haiku-4-5\neffort: high\n---\nbody\n',
    ).map(v => v.rule),
    ['ai-catalog-mismatched-effort'],
  )
})

test('checkAiCatalog enforces bidirectional disk <-> manifest.json completeness', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-aicat-sync-'))
  try {
    mkdirSync(
      path.join(root, 'packages/ai/catalog/hooks/pulk/registered-guard'),
      { recursive: true },
    )
    mkdirSync(path.join(root, 'packages/ai/catalog/hooks/pulk/setup-demo'), {
      recursive: true,
    })
    mkdirSync(
      path.join(root, 'packages/ai/catalog/hooks/pulk/unregistered-guard'),
      { recursive: true },
    )
    mkdirSync(path.join(root, 'packages/ai/catalog/commands/pulk'), {
      recursive: true,
    })
    writeFileSync(
      path.join(
        root,
        'packages/ai/catalog/hooks/pulk/registered-guard/index.mts',
      ),
      'export {}\n',
    )
    writeFileSync(
      path.join(root, 'packages/ai/catalog/hooks/pulk/setup-demo/README.md'),
      '# setup-demo\n',
    )
    writeFileSync(
      path.join(root, 'packages/ai/catalog/hooks/pulk/setup-demo/install.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(
        root,
        'packages/ai/catalog/hooks/pulk/unregistered-guard/index.mts',
      ),
      'export {}\n',
    )
    writeFileSync(
      path.join(root, 'packages/ai/catalog/commands/pulk/orphan-cmd.md'),
      '# orphan\n',
    )
    writeFileSync(
      path.join(root, 'packages/ai/catalog/manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        assets: [
          {
            id: 'hook/registered-guard',
            kind: 'hook',
            source: 'hooks/pulk/registered-guard/index.mts',
            files: [
              'hooks/pulk/registered-guard/index.mts',
              'hooks/pulk/registered-guard/missing.mts',
            ],
            installState: 'disabled',
          },
          {
            id: 'hook/setup-demo',
            kind: 'hook',
            source: 'hooks/pulk/setup-demo/README.md',
            files: [
              'hooks/pulk/setup-demo/README.md',
              'hooks/pulk/setup-demo/install.mts',
            ],
            installState: 'disabled',
          },
          {
            id: 'hook/ghost-guard',
            kind: 'hook',
            source: 'hooks/pulk/ghost-guard/index.mts',
            installState: 'disabled',
          },
        ],
      }),
    )

    const summary = checkAiCatalog(root)
    assert.equal(summary.ok, false)
    assert.ok(
      summary.violations.some(
        v =>
          v.rule === 'ai-catalog-unregistered-asset' &&
          v.target ===
            'packages/ai/catalog/hooks/pulk/unregistered-guard/index.mts',
      ),
    )
    assert.ok(
      summary.violations.some(
        v =>
          v.rule === 'ai-catalog-unregistered-asset' &&
          v.target === 'packages/ai/catalog/commands/pulk/orphan-cmd.md',
      ),
    )
    assert.ok(
      summary.violations.some(
        v =>
          v.rule === 'ai-catalog-missing-source' &&
          v.target === 'hook/ghost-guard',
      ),
    )
    assert.ok(
      summary.violations.some(
        v =>
          v.rule === 'ai-catalog-missing-source' &&
          v.message.includes('missing.mts'),
      ),
    )
    assert.ok(
      !summary.violations.some(v => v.target.includes('setup-demo')),
      'installer hook with install.mts in files[] must not be flagged unregistered',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

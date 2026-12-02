import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  hasOxlintRuleSource,
  hasPulkHookSource,
} from '../../../../.pulk/scripts/member/pulk-source-present.mts'

function makeTempRepo(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-source-present-test-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

test('hasPulkHookSource returns false when source roots are absent or only contain non-source entries', t => {
  const repoRoot = makeTempRepo(t)
  assert.equal(hasPulkHookSource(repoRoot), false)

  const hooksDir = path.join(repoRoot, '.claude', 'hooks', 'pulk')
  mkdirSync(path.join(hooksDir, 'shared'), { recursive: true })
  writeFileSync(path.join(hooksDir, 'shared', 'index.mts'), '')
  mkdirSync(path.join(hooksDir, 'empty-hook'), { recursive: true })
  writeFileSync(path.join(hooksDir, 'index.mts'), '')

  assert.equal(hasPulkHookSource(repoRoot), false)
  assert.equal(
    hasPulkHookSource(repoRoot, path.join(repoRoot, 'nonexistent-hooks')),
    false,
  )
  assert.equal(hasPulkHookSource(repoRoot, hooksDir), false)
})

test('hasPulkHookSource detects source under explicit hooksRoot, .claude/hooks/pulk, or catalog fallback', t => {
  const repoWithClaude = makeTempRepo(t)
  const claudeHook = path.join(
    repoWithClaude,
    '.claude',
    'hooks',
    'pulk',
    'my-guard',
  )
  mkdirSync(claudeHook, { recursive: true })
  writeFileSync(path.join(claudeHook, 'index.mts'), '')
  assert.equal(hasPulkHookSource(repoWithClaude), true)

  const repoWithCatalog = makeTempRepo(t)
  const catalogHook = path.join(
    repoWithCatalog,
    'packages',
    'ai',
    'catalog',
    'hooks',
    'pulk',
    'catalog-guard',
  )
  mkdirSync(catalogHook, { recursive: true })
  writeFileSync(path.join(catalogHook, 'index.mts'), '')
  assert.equal(hasPulkHookSource(repoWithCatalog), true)

  const customHooksRoot = path.join(repoWithCatalog, 'custom-hooks')
  mkdirSync(path.join(customHooksRoot, 'custom-guard'), { recursive: true })
  writeFileSync(path.join(customHooksRoot, 'custom-guard', 'index.mts'), '')
  assert.equal(hasPulkHookSource(repoWithCatalog, customHooksRoot), true)
})

test('hasOxlintRuleSource checks .config/pulk/oxlint-plugin/pulk for <rule>/index.mts dirs', t => {
  const repoRoot = makeTempRepo(t)
  assert.equal(hasOxlintRuleSource(repoRoot), false)

  const rulesRoot = path.join(
    repoRoot,
    '.config',
    'pulk',
    'oxlint-plugin',
    'pulk',
  )
  mkdirSync(path.join(rulesRoot, '_shared'), { recursive: true })
  writeFileSync(path.join(rulesRoot, '_shared', 'index.mts'), '')
  mkdirSync(path.join(rulesRoot, 'rule-without-index'), { recursive: true })
  assert.equal(hasOxlintRuleSource(repoRoot), false)

  mkdirSync(path.join(rulesRoot, 'no-foo'), { recursive: true })
  writeFileSync(path.join(rulesRoot, 'no-foo', 'index.mts'), '')
  assert.equal(hasOxlintRuleSource(repoRoot), true)
})

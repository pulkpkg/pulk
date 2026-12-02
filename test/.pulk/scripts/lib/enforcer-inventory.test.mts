import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  collectHookEnforcers,
  collectLintRules,
  collectScriptPaths,
  collectPulkDocs,
} from '../../../../.pulk/scripts/lib/enforcer-inventory.mts'

function makeTempRepo(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'enforcer-inventory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('collectHookEnforcers discovers index.mts and install.mts hooks across pulk and repo tiers', t => {
  const root = makeTempRepo(t)
  assert.deepEqual([...collectHookEnforcers(root)], [])

  const pulkHooks = path.join(root, '.claude', 'hooks', 'pulk')
  const repoHooks = path.join(root, '.claude', 'hooks', 'repo')

  mkdirSync(path.join(pulkHooks, '_shared'), { recursive: true })
  writeFileSync(path.join(pulkHooks, '_shared', 'index.mts'), '')

  mkdirSync(path.join(pulkHooks, '.hidden-hook'), { recursive: true })
  writeFileSync(path.join(pulkHooks, '.hidden-hook', 'index.mts'), '')

  mkdirSync(path.join(pulkHooks, 'guard-a'), { recursive: true })
  writeFileSync(path.join(pulkHooks, 'guard-a', 'index.mts'), '')

  mkdirSync(path.join(pulkHooks, 'readme-only'), { recursive: true })
  writeFileSync(path.join(pulkHooks, 'readme-only', 'README.md'), '')

  writeFileSync(path.join(pulkHooks, 'not-a-dir.mts'), '')

  mkdirSync(path.join(repoHooks, 'installer-b'), { recursive: true })
  writeFileSync(path.join(repoHooks, 'installer-b', 'install.mts'), '')

  assert.deepEqual([...collectHookEnforcers(root)].toSorted(), [
    'guard-a',
    'installer-b',
  ])
})

test('collectLintRules returns empty sets when plugin dir and config are missing or invalid', t => {
  const root = makeTempRepo(t)

  const empty = collectLintRules(root)
  assert.deepEqual([...empty.socketRules], [])
  assert.deepEqual([...empty.tsRules], [])

  mkdirSync(path.join(root, '.config'), { recursive: true })
  writeFileSync(path.join(root, '.config', 'oxlintrc.json'), '{bad json')

  const invalidJson = collectLintRules(root)
  assert.deepEqual([...invalidJson.tsRules], [])
})

test('collectLintRules collects socket rule directories and typescript rules from oxlintrc.json', t => {
  const root = makeTempRepo(t)
  const rulesDir = path.join(root, '.config', 'oxlint-plugin', 'pulk')

  mkdirSync(path.join(rulesDir, 'prefer-async-spawn'), { recursive: true })
  mkdirSync(path.join(rulesDir, 'no-force-delete'), { recursive: true })
  mkdirSync(path.join(rulesDir, '.hidden-rule'), { recursive: true })
  writeFileSync(path.join(rulesDir, 'index.mts'), '')

  writeFileSync(
    path.join(root, '.config', 'oxlintrc.json'),
    JSON.stringify({
      rules: {
        'eslint/curly': 'error',
        'typescript/consistent-type-imports': 'error',
        'typescript/no-explicit-any': 'error',
        'pulk/no-force-delete': 'error',
      },
    }),
  )

  const inventory = collectLintRules(root)
  assert.deepEqual([...inventory.socketRules].toSorted(), [
    'no-force-delete',
    'prefer-async-spawn',
  ])
  assert.deepEqual([...inventory.tsRules].toSorted(), [
    'consistent-type-imports',
    'no-explicit-any',
  ])

  writeFileSync(path.join(root, '.config', 'oxlintrc.json'), JSON.stringify({}))
  assert.deepEqual([...collectLintRules(root).tsRules], [])
})

test('collectScriptPaths walks scripts/pulk and scripts/repo, skipping node_modules, dotfiles, and broken symlinks', t => {
  const root = makeTempRepo(t)
  assert.deepEqual([...collectScriptPaths(root)], [])

  const pulkScripts = path.join(root, 'scripts', 'pulk')
  const repoScripts = path.join(root, 'scripts', 'repo')

  mkdirSync(path.join(pulkScripts, 'check'), { recursive: true })
  mkdirSync(path.join(pulkScripts, 'node_modules', 'pkg'), { recursive: true })
  mkdirSync(path.join(pulkScripts, '.hidden'), { recursive: true })
  mkdirSync(repoScripts, { recursive: true })

  writeFileSync(path.join(pulkScripts, 'check', 'gate.mts'), '')
  writeFileSync(path.join(pulkScripts, 'check', 'readme.md'), '')
  writeFileSync(path.join(pulkScripts, 'node_modules', 'pkg', 'dep.mts'), '')
  writeFileSync(path.join(pulkScripts, '.hidden', 'secret.mts'), '')
  writeFileSync(path.join(repoScripts, 'sync-pulk.mts'), '')
  symlinkSync(
    path.join(pulkScripts, 'does-not-exist.mts'),
    path.join(pulkScripts, 'broken-link.mts'),
  )

  assert.deepEqual([...collectScriptPaths(root)].toSorted(), [
    'repo/sync-pulk.mts',
    'pulk/check/gate.mts',
  ])
})

test('collectPulkDocs lists markdown files directly under docs/pulk/agents.md', t => {
  const root = makeTempRepo(t)
  assert.deepEqual(collectPulkDocs(root), [])

  const docsDir = path.join(root, 'docs', 'pulk', 'agents.md')
  mkdirSync(path.join(docsDir, 'nested'), { recursive: true })
  writeFileSync(path.join(docsDir, 'alpha.md'), '')
  writeFileSync(path.join(docsDir, 'beta.md'), '')
  writeFileSync(path.join(docsDir, 'notes.txt'), '')
  writeFileSync(path.join(docsDir, 'nested', 'ignored.md'), '')

  assert.deepEqual(collectPulkDocs(root).toSorted(), [
    path.join(docsDir, 'alpha.md'),
    path.join(docsDir, 'beta.md'),
  ])
})

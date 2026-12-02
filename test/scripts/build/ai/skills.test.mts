import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { REPO_ROOT } from '../../../../.pulk/scripts/paths.mts'
import {
  buildAiSkills,
  discoverSkillScripts,
} from '../../../../scripts/build/ai/skills.mts'

test('discoverSkillScripts finds skill scripts and excludes shared and tests', () => {
  const scripts = discoverSkillScripts(REPO_ROOT)
  assert.ok(scripts.includes('tidying-files/lib/tidy-files.mts'))
  assert.ok(scripts.includes('auditing-gha/run.mts'))
  assert.ok(!scripts.some(rel => rel.startsWith('shared/')))
  assert.ok(!scripts.some(rel => rel.endsWith('.test.mts')))
})

test('buildAiSkills emits self-contained .mjs runnable outside the repo', async () => {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'pulk-ai-skills-'))
  try {
    const { built } = await buildAiSkills({
      repoRoot: REPO_ROOT,
      outDir: tempDir,
      only: ['tidying-files/lib/tidy-files.mts'],
    })
    assert.deepEqual(built, ['tidying-files/lib/tidy-files.mjs'])
    const outFile = path.join(tempDir, 'tidying-files/lib/tidy-files.mjs')
    assert.equal(existsSync(outFile), true)
    const code = readFileSync(outFile, 'utf8')
    assert.doesNotMatch(code, /from\s+['"][^'"]*\.pulk\/scripts\//u)

    writeFileSync(path.join(tempDir, 'package.json'), '{"name":"smoke"}\n')
    const run = spawnSync(
      process.execPath,
      [outFile, '--dry-run', '--repo', 'nonexistent-smoke-repo'],
      { cwd: tempDir, encoding: 'utf8' },
    )
    assert.equal(run.status, 0, run.stderr)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

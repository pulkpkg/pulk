import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('Prim builder emits standalone bundles and dependency provenance', t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'pulk-prim-test-'))
  const output = path.join(temporary, 'build')
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/catalog/build-prim.mts')],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, PULK_PRIM_BUILD_DIR: output },
    },
  )
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.ok(existsSync(path.join(output, 'bin/prim.mts')))
  assert.ok(existsSync(path.join(output, 'src/index.mts')))
  assert.ok(existsSync(path.join(output, 'acorn-parser.cjs')))
  const provenance = JSON.parse(
    readFileSync(path.join(output, 'dependencies.json'), 'utf8'),
  )
  assert.equal(provenance.schemaVersion, 1)
  assert.equal(provenance.dependencies.parser.name, 'acorn')
  assert.match(provenance.dependencies.acorn.licenseSha256, /^[a-f0-9]{64}$/)
})

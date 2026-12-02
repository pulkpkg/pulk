import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkCatalogSelfContainment } from '../../../packages/check/codify/check-catalog-self-containment.mts'

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
)
const distCatalog = path.join(root, 'dist/src/pulk/catalog')
const distManifestPath = path.join(distCatalog, 'manifest.json')

test('standalone distribution contains every catalog manifest source', () => {
  assert.ok(
    existsSync(distManifestPath),
    'standalone catalog manifest is missing; run pnpm build',
  )

  const manifest = JSON.parse(readFileSync(distManifestPath, 'utf8'))
  const codify = manifest.entries.find(entry => entry.id === 'check/codify')
  assert.ok(codify, 'standalone catalog is missing the check/codify entry')
  for (const source of [
    'packages/check/codify/dist/codify.generated.mjs',
    'packages/check/codify/dist/codify-scoped.generated.mjs',
    'packages/check/codify/dist/codify-hook.generated.mjs',
    'packages/check/codify/dist/check.mts',
  ]) {
    assert.ok(
      Object.hasOwn(codify.files, source),
      `check/codify manifest entry is missing ${source}`,
    )
  }

  const selfContainment = checkCatalogSelfContainment(path.join(root, 'dist'))
  assert.equal(
    selfContainment.present,
    true,
    'standalone distribution catalog manifest was not found by self-containment checker',
  )
  assert.ok(
    selfContainment.checkedEntries > 0,
    'standalone distribution self-containment checker checked 0 entries',
  )
  assert.equal(
    selfContainment.ok,
    true,
    `standalone distribution catalog failed self-containment: ${JSON.stringify(selfContainment.violations)}`,
  )

  const prim = manifest.entries.find(entry => entry.id === 'cli/prim')
  assert.ok(prim, 'standalone catalog is missing the Prim CLI entry')

  const requiredPrimSources = [
    'packages/prim/build/bin/prim.mts',
    'packages/prim/build/src/index.mts',
    'packages/prim/build/acorn-wasm.cjs',
    'packages/prim/build/acorn.wasm.base64',
    'packages/prim/build/dependencies.json',
    'packages/prim/build/licenses/diff.LICENSE',
    'packages/prim/build/licenses/optique.LICENSE',
  ]
  for (const source of requiredPrimSources) {
    assert.ok(
      Object.hasOwn(prim.files, source),
      `Prim manifest entry is missing ${source}`,
    )
  }

  const missingSources = manifest.entries.flatMap(entry =>
    Object.keys(entry.files ?? {})
      .filter(
        source =>
          !existsSync(path.join(distCatalog, source)) &&
          !existsSync(path.join(root, 'dist', source)),
      )
      .map(source => `${entry.id}: ${source}`),
  )
  assert.deepEqual(missingSources, [])

  const inventoryPath = path.join(root, 'dist/src/pulk/catalog/inventory.json')
  assert.ok(existsSync(inventoryPath), 'catalog inventory is missing')
  const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'))
  const contextAssets = [
    ...inventory.contextAssets.universal,
    ...Object.values(inventory.contextAssets.profiles).flat(),
  ]
  for (const asset of contextAssets) {
    assert.ok(
      existsSync(path.join(distCatalog, asset.source)) ||
        existsSync(path.join(root, 'dist', asset.source)),
      `context asset source is missing: ${asset.source}`,
    )
  }
})

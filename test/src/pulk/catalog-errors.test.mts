import assert from 'node:assert/strict'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  addContextFiles,
  configSchema,
  findSourceRoot,
  mapAgentAssets,
  mapCatalog,
  readCatalogSource,
  render,
  renderEntryFiles,
} from '../../../src/pulk/catalog.mts'

async function fixture(
  t: import('node:test').TestContext,
  distribution = false,
) {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'pulk-catalog-errors-'))
  const root = distribution ? path.join(temporary, 'dist') : temporary
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  mkdirSync(path.join(root, 'src/pulk'), { recursive: true })
  mkdirSync(path.join(root, 'catalog'), { recursive: true })
  const checkout = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../..',
  )
  for (const name of ['catalog', 'files']) {
    copyFileSync(
      path.join(checkout, 'src/pulk', name + '.mts'),
      path.join(root, 'src/pulk', name + '.mts'),
    )
  }
  mkdirSync(path.join(root, 'packages/pasta'), { recursive: true })
  symlinkSync(
    path.join(checkout, 'packages/pasta/src'),
    path.join(root, 'packages/pasta/src'),
    'dir',
  )
  const writeJson = (relative: string, value: unknown) => {
    const file = path.join(root, relative)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(value))
  }
  writeJson('src/pulk/catalog/manifest.json', {
    schemaVersion: 1,
    entries: [],
  })
  writeJson('src/pulk/catalog/lifecycle.json', { entries: {} })
  writeJson('packages/check/repo/quality/fixtures.json', [])
  const catalog = await import(
    pathToFileURL(path.join(root, 'src/pulk/catalog.mts')).href
  )
  return { root, writeJson, catalog }
}

test('catalog reports missing source roots and config schemas', async t => {
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'pulk-no-catalog-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  mkdirSync(path.join(temporary, 'src/pulk'), { recursive: true })
  mkdirSync(path.join(temporary, 'catalog'), { recursive: true })
  const checkout = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../..',
  )
  for (const name of ['catalog', 'files']) {
    copyFileSync(
      path.join(checkout, 'src/pulk', name + '.mts'),
      path.join(temporary, 'src/pulk', name + '.mts'),
    )
  }
  mkdirSync(path.join(temporary, 'packages/pasta'), { recursive: true })
  symlinkSync(
    path.join(checkout, 'packages/pasta/src'),
    path.join(temporary, 'packages/pasta/src'),
    'dir',
  )
  await assert.rejects(
    import(pathToFileURL(path.join(temporary, 'src/pulk/catalog.mts')).href),
    /Cannot locate Pulk catalog resources/,
  )

  const f = await fixture(t)
  assert.throws(() => f.catalog.configSchema(), /Missing Pulk config schema/)
})

test('catalog context loading reports missing inventory and asset sources', async t => {
  const f = await fixture(t)
  assert.throws(
    () => f.catalog.render([], { contexts: [] }),
    /Missing catalog inventory/,
  )
  f.writeJson('src/pulk/catalog/inventory.json', {
    contextAssets: {
      universal: [{ target: 'settings.txt', source: 'missing.txt' }],
      profiles: {},
    },
  })
  assert.throws(
    () => f.catalog.render([], { contexts: [] }),
    /Missing context asset source: missing.txt/,
  )
})

test('catalog rejects conflicting context assets and unsupported agent catalogs', async t => {
  const f = await fixture(t)
  writeFileSync(path.join(f.root, 'src/pulk/config.schema.json'), '{}')
  writeFileSync(
    path.join(f.root, 'src/pulk/catalog/asset.txt'),
    'other schema',
  )
  f.writeJson('src/pulk/catalog/inventory.json', {
    contextAssets: {
      universal: [{ target: '.pulk/config.schema.json', source: 'asset.txt' }],
      profiles: {},
    },
  })
  assert.throws(
    () => f.catalog.render([], { contexts: [] }),
    /Conflicting context outputs: \.pulk\/config\.schema\.json/,
  )
  f.writeJson('packages/ai/catalog/manifest.json', {
    schemaVersion: 2,
    assets: [],
  })
  assert.throws(
    () => f.catalog.agentAssets(),
    /Unsupported agent asset catalog version/,
  )
})

test('distribution catalog requires its bundled config schema', async t => {
  const f = await fixture(t, true)
  assert.throws(() => f.catalog.render([]), /Missing Pulk config schema/)
})

test('direct catalog helpers cover source-root lookup, version checks, source lookup, and render conflicts', t => {
  const fsRoot = path.parse(process.cwd()).root
  assert.throws(
    () => findSourceRoot(fsRoot),
    /Cannot locate Pulk catalog resources/,
  )

  const emptyTemp = mkdtempSync(path.join(os.tmpdir(), 'pulk-catalog-direct-'))
  t.after(() => rmSync(emptyTemp, { recursive: true, force: true }))
  assert.throws(() => configSchema(emptyTemp), /Missing Pulk config schema/)

  assert.throws(
    () => addContextFiles(new Map(), {}, { contexts: [] }, () => null),
    /Missing catalog inventory/,
  )
  assert.throws(
    () =>
      addContextFiles(new Map(), {}, { contexts: [] }, () => ({
        contextAssets: {
          universal: [{ target: 'settings.txt', source: 'missing.txt' }],
          profiles: {},
        },
      })),
    /Missing context asset source: missing\.txt/,
  )
  assert.throws(
    () =>
      addContextFiles(
        new Map([['conflict.txt', 'existing']]),
        {},
        { contexts: [] },
        () => ({
          contextAssets: {
            universal: [{ target: 'conflict.txt', source: 'manifest.json' }],
            profiles: {},
          },
        }),
      ),
    /Conflicting context outputs: conflict\.txt/,
  )
  assert.throws(
    () => mapCatalog({ schemaVersion: 2, entries: [] }, { entries: {} }),
    /Unsupported catalog version/,
  )
  assert.throws(
    () => mapAgentAssets({ schemaVersion: 2, assets: [] }),
    /Unsupported agent asset catalog version/,
  )

  assert.equal(readCatalogSource('bundles/missing.txt'), null)
  assert.notEqual(readCatalogSource('manifest.json'), null)

  assert.throws(
    () =>
      renderEntryFiles(
        { files: { 'missing.txt': 'a.txt' } },
        new Map(),
        new Map(),
        {},
      ),
    /Missing catalog source/,
  )
  assert.throws(
    () =>
      renderEntryFiles(
        { files: { 'manifest.json': 'dup.txt' } },
        new Map([['dup.txt', 'other']]),
        new Map(),
        {},
      ),
    /Conflicting snippet outputs/,
  )
  const distDir = path.join(emptyTemp, 'dist')
  mkdirSync(distDir)
  assert.throws(
    () =>
      render([], undefined, {
        sourceRoot: distDir,
        schemaSource: 'missing.json',
      }),
    /Missing Pulk config schema/,
  )
})

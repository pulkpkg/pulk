import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  buildWorkspacePackage,
  discoverWorkspacePackagePlans,
} from '../../../scripts/build/packages.mts'
import {
  resolveConditionalTarget,
  resolveNodeModulesFallback,
  resolvePackageFallback,
} from '../../../scripts/testing/node-modules-source-fallback.mts'
import {
  fetchNodeSecurityData,
  parseDistIndex,
  parseReleaseSchedule,
} from '../../../scripts/update/node/security/advisories.mts'
import { evaluateNodeSecurity } from '../../../scripts/update/node/security/workflows.mts'

test('build/packages covers private/missing packages, bin errors, cycles, prim missing assets, and stale pruning', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-build-pkgs-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  mkdirSync(path.join(tmp, 'packages/empty'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/priv'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/no-exports'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'packages/priv/package.json'),
    JSON.stringify({ name: '@pulk/priv', version: '0.1.0', private: true }),
  )
  writeFileSync(
    path.join(tmp, 'packages/no-exports/package.json'),
    JSON.stringify({
      name: '@pulk/no-exp',
      version: '0.1.0',
      bin: './plain.js',
    }),
  )
  const plans = discoverWorkspacePackagePlans(tmp)
  assert.equal(plans.length, 1)
  assert.equal(plans[0]?.manifest.name, '@pulk/no-exp')

  // Missing bin .mts throws
  mkdirSync(path.join(tmp, 'packages/bad-bin'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'packages/bad-bin/package.json'),
    JSON.stringify({
      name: '@pulk/bad-bin',
      version: '0.1.0',
      bin: { cli: './dist/cli.cjs' },
    }),
  )
  assert.throws(
    () => discoverWorkspacePackagePlans(tmp),
    /Cannot locate TypeScript source "cli\.mts"/,
  )
  rmSync(path.join(tmp, 'packages/bad-bin'), { recursive: true, force: true })

  // Cyclic workspace dependency throws
  mkdirSync(path.join(tmp, 'packages/c1'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/c2'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'packages/c1/package.json'),
    JSON.stringify({
      name: '@pulk/c1',
      version: '0.1.0',
      dependencies: { '@pulk/c2': 'workspace:*' },
    }),
  )
  writeFileSync(
    path.join(tmp, 'packages/c2/package.json'),
    JSON.stringify({
      name: '@pulk/c2',
      version: '0.1.0',
      dependencies: { '@pulk/c1': 'workspace:*' },
    }),
  )
  assert.throws(
    () => discoverWorkspacePackagePlans(tmp),
    /Cyclic workspace dependency detected/,
  )
  rmSync(path.join(tmp, 'packages/c1'), { recursive: true, force: true })
  rmSync(path.join(tmp, 'packages/c2'), { recursive: true, force: true })

  // Missing @pulk/prim runtime assets throws
  const primDir = path.join(tmp, 'packages/prim')
  mkdirSync(path.join(primDir, 'src'), { recursive: true })
  writeFileSync(path.join(primDir, 'src/index.mts'), 'export const x = 1\n')
  writeFileSync(
    path.join(primDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/prim',
      version: '0.1.0',
      exports: {
        '.': { source: './src/index.mts', default: './dist/index.cjs' },
      },
    }),
  )
  const primPlan = discoverWorkspacePackagePlans(tmp).find(
    p => p.manifest.name === '@pulk/prim',
  )!
  await assert.rejects(
    () => buildWorkspacePackage(primPlan, tmp),
    /Missing @pulk\/prim runtime asset/,
  )

  // Undeclared external import throws
  const extDir = path.join(tmp, 'packages/ext')
  mkdirSync(path.join(extDir, 'src'), { recursive: true })
  writeFileSync(
    path.join(extDir, 'src/index.mts'),
    "import x from 'undeclared-pkg-for-test'\nexport const y = x\n",
  )
  writeFileSync(
    path.join(extDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/ext',
      version: '0.1.0',
      exports: {
        '.': { source: './src/index.mts', default: './dist/index.cjs' },
      },
    }),
  )
  const extPlan = discoverWorkspacePackagePlans(tmp).find(
    p => p.manifest.name === '@pulk/ext',
  )!
  await assert.rejects(
    () => buildWorkspacePackage(extPlan, tmp),
    /undeclared external imports/,
  )
})

test('testing/node-modules-source-fallback covers edge conditions, string/pattern exports, and URL errors', t => {
  const conds = new Set(['node', 'import', 'default'])
  assert.equal(resolveConditionalTarget(null, conds), undefined)
  assert.equal(resolveConditionalTarget(42, conds), undefined)
  assert.equal(resolveConditionalTarget(['./a.ts'], conds), undefined)

  // String exports field
  assert.equal(
    resolvePackageFallback({ exports: './dist/index.js' }, '.'),
    './dist/index.js',
  )
  assert.equal(
    resolvePackageFallback({ exports: './src/index.ts' }, '.'),
    undefined,
  )
  assert.equal(
    resolvePackageFallback({ exports: './dist/index.js' }, './sub'),
    undefined,
  )

  // Subpath pattern with double * (ignored), non-matching pattern, and TS-only pattern
  assert.equal(
    resolvePackageFallback(
      {
        exports: {
          './a/*/b/*': './dist/bad.js',
          './exact': './dist/exact.js',
          './ts/*': './src/*.ts',
        },
      },
      './nomatch',
    ),
    undefined,
  )
  assert.equal(
    resolvePackageFallback({ exports: { './ts/*': './src/*.ts' } }, './ts/foo'),
    undefined,
  )

  // Non-root export without exports field, and missing main/module
  assert.equal(
    resolvePackageFallback({ main: './index.js' }, './sub'),
    undefined,
  )
  assert.equal(resolvePackageFallback({ main: './index.ts' }, '.'), undefined)

  // resolveNodeModulesFallback error branches: bad URL, missing package.json, TS-only fallback
  assert.equal(resolveNodeModulesFallback('pkg', 'not-a-valid-url'), undefined)
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-fallback-nm-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const nmPkg = path.join(tmp, 'node_modules/tsonly')
  mkdirSync(nmPkg, { recursive: true })
  const entry = path.join(nmPkg, 'index.ts')
  writeFileSync(entry, 'export const a = 1\n')
  writeFileSync(
    path.join(nmPkg, 'package.json'),
    JSON.stringify({ main: './index.ts' }),
  )
  assert.equal(
    resolveNodeModulesFallback('tsonly', pathToFileURL(entry).href),
    undefined,
  )
})

test('update/node/security advisories and workflows cover defaultFetchText, malformed feeds, EOL pins, and sorted reminders', async t => {
  assert.throws(
    () => parseDistIndex('{}'),
    /Expected nodejs\.org\/dist\/index\.json to be an array/,
  )
  const idx = parseDistIndex(
    JSON.stringify([
      null,
      { version: 123 },
      { version: 'bad-ver' },
      { version: 'v20.1.0', date: '2025-01-01', security: true },
    ]),
  )
  assert.equal(idx.get(20)?.latestStable?.version, '20.1.0')
  assert.equal(parseReleaseSchedule('null').size, 0)

  const origFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response('boom', { status: 503 })) as typeof fetch
  try {
    await assert.rejects(
      () => fetchNodeSecurityData({ todayIso: '2026-05-05' }),
      /HTTP 503/,
    )
  } finally {
    globalThis.fetch = origFetch
  }

  // EOL pin evaluation and reminder sorting
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-eol-eval-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  writeFileSync(path.join(tmp, '.node-version'), '18.20.8\n')
  const report = evaluateNodeSecurity(
    tmp,
    {
      fetchedAt: '2026-05-05T00:00:00Z',
      index: new Map([
        [
          18,
          {
            major: 18,
            latestStable: {
              version: '18.20.8',
              major: 18,
              date: '2025-03-01',
              lts: 'Hydrogen',
              security: true,
              prerelease: false,
            },
            latestSecurityStable: undefined,
            latestPrerelease: undefined,
            latestSecurityPrerelease: undefined,
            allVersions: [],
          },
        ],
      ]),
      securityWgIndex: new Map(),
      schedule: new Map([[18, { major: 18, end: '2025-04-30' }]]),
      advisories: [
        {
          slug: 'b-adv',
          title: 'Adv B',
          link: 'https://nodejs.org/b',
          status: 'upcoming',
          releaseDate: '2026-05-12',
          affectedMajors: [18],
          patchedVersions: new Map(),
          cves: [],
        },
        {
          slug: 'a-adv',
          title: 'Adv A',
          link: 'https://nodejs.org/a',
          status: 'upcoming',
          releaseDate: '2026-05-10',
          affectedMajors: [18],
          patchedVersions: new Map(),
          cves: [],
        },
        {
          slug: 'other-major',
          title: 'Other',
          link: 'https://nodejs.org/c',
          status: 'upcoming',
          releaseDate: '2026-05-11',
          affectedMajors: [24],
          patchedVersions: new Map(),
          cves: [],
        },
        {
          slug: 'released',
          title: 'Released',
          link: 'https://nodejs.org/d',
          status: 'released',
          releaseDate: '2026-05-01',
          affectedMajors: [18],
          patchedVersions: new Map(),
          cves: [],
        },
      ],
    },
    '2026-05-05',
  )
  assert.equal(report.reminders.length, 2)
  assert.equal(report.reminders[0]?.advisory.slug, 'a-adv')
})

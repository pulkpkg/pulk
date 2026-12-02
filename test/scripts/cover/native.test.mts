import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import {
  attributeNativeObservations,
  assertFreshNativeSources,
  assertFreshFileLists,
  compareProvider,
  coverageTotals,
  convertNativeCoverage,
  mergeNativeCoverage,
  nativeCoverageFiles,
  nativeTestFiles,
  nativeSourceVersions,
  providerLocationDifferences,
  publishReport,
  readReports,
  scopedRawReports,
  executeSuite,
  writeObserverReports,
  runNativeCoverage,
} from '../../../scripts/cover/native.mts'
import { nativeCoverageTools } from '../../../scripts/cover/native.mts'
import { createNativeObservationAttributor } from '../../../scripts/cover/native-attribution.mts'

function fixture(t: test.TestContext) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-coverage-fixture-'))
  mkdirSync(path.join(root, 'src'))
  writeFileSync(path.join(root, 'src/example.mjs'), 'export const value = 42\n')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('native collector discovers nested measured source files in stable order', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-coverage-files-'))
  try {
    mkdirSync(path.join(root, 'src/nested'), { recursive: true })
    mkdirSync(path.join(root, 'scripts'), { recursive: true })
    mkdirSync(path.join(root, '.pulk/scripts'), { recursive: true })
    writeFileSync(path.join(root, 'src/nested/b.mts'), '')
    writeFileSync(path.join(root, 'src/a.mjs'), '')
    writeFileSync(path.join(root, 'scripts/helper.mjs'), '')
    writeFileSync(path.join(root, '.pulk/scripts/runner.mts'), '')
    assert.deepEqual(nativeCoverageFiles(root), [
      '.pulk/scripts/runner.mts',
      'scripts/helper.mjs',
      'src/a.mjs',
      'src/nested/b.mts',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('native authored-source coverage omits the ATA-generated validator', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-generated-coverage-'))
  try {
    mkdirSync(path.join(root, 'src/pulk'), { recursive: true })
    writeFileSync(path.join(root, 'src/pulk/config.mts'), '')
    writeFileSync(path.join(root, 'src/pulk/config.validator.mts'), '')
    assert.deepEqual(nativeCoverageFiles(root, 'src'), ['src/pulk/config.mts'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('native collector keeps source and root-script scopes separate', () => {
  const root = mkdtempSync(
    path.join(os.tmpdir(), 'pulk-coverage-scripts-scope-'),
  )
  try {
    mkdirSync(path.join(root, 'scripts/nested'), { recursive: true })
    mkdirSync(path.join(root, 'src'))
    mkdirSync(path.join(root, '.pulk/scripts'), { recursive: true })
    mkdirSync(path.join(root, 'test/scripts/quality'), { recursive: true })
    mkdirSync(path.join(root, 'test/pulk'))
    mkdirSync(path.join(root, 'test/src/pulk'), { recursive: true })
    mkdirSync(path.join(root, 'test/.pulk/scripts/setup'), { recursive: true })
    writeFileSync(path.join(root, 'scripts/nested/check.mjs'), '')
    writeFileSync(path.join(root, 'src/library.mjs'), '')
    writeFileSync(path.join(root, '.pulk/scripts/cli.mts'), '')
    writeFileSync(path.join(root, 'test/scripts/quality/check.test.mts'), '')
    writeFileSync(path.join(root, 'test/pulk/library.test.mts'), '')
    writeFileSync(
      path.join(root, 'test/.pulk/scripts/setup/setup.test.mts'),
      "import { value } from '../../../../.pulk/scripts/cli.mts'\n",
    )
    writeFileSync(
      path.join(root, 'test/.pulk/scripts/setup/vitest.test.mts'),
      "import { describe } from 'vitest'\nimport { value } from '../../../../.pulk/scripts/cli.mts'\n",
    )
    writeFileSync(
      path.join(root, 'test/pulk/script-consumer.test.mts'),
      "import { subject } from '../../scripts/check.mjs'\n",
    )
    writeFileSync(
      path.join(root, 'test/src/pulk/unrelated.test.mts'),
      "import { subject } from '../../src/library.mjs'\n",
    )

    assert.deepEqual(nativeCoverageFiles(root, 'scripts'), [
      'scripts/nested/check.mjs',
    ])
    assert.deepEqual(nativeCoverageFiles(root, 'src'), ['src/library.mjs'])
    assert.deepEqual(nativeCoverageFiles(root, 'dotpulk'), [
      '.pulk/scripts/cli.mts',
    ])
    assert.deepEqual(nativeTestFiles(root, 'dotpulk'), [
      'test/.pulk/scripts/setup/setup.test.mts',
    ])
    assert.deepEqual(nativeTestFiles(root, 'scripts'), [
      'test/pulk/script-consumer.test.mts',
      'test/scripts/quality/check.test.mts',
    ])
    assert.deepEqual(nativeTestFiles(root, 'src'), [
      'test/src/pulk/unrelated.test.mts',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('native coverage publication restores previous reports and checks source/test inventories', t => {
  const root = fixture(t)
  const destination = path.join(root, 'report')
  const staging = path.join(root, 'staging')
  mkdirSync(destination)
  mkdirSync(staging)
  writeFileSync(path.join(destination, 'value.json'), 'old')
  writeFileSync(path.join(staging, 'value.json'), 'new')
  publishReport(staging, destination)
  assert.equal(
    readFileSync(path.join(destination, 'value.json'), 'utf8'),
    'new',
  )
  assert.deepEqual(
    readdirSync(root).filter(name => name.includes('.previous-')),
    [],
  )
  mkdirSync(staging)
  writeFileSync(path.join(staging, 'value.json'), 'restored')
  assert.throws(() => publishReport(path.join(root, 'missing'), destination))
  assert.equal(
    readFileSync(path.join(destination, 'value.json'), 'utf8'),
    'new',
  )
  assert.deepEqual(
    readdirSync(root).filter(name => name.includes('.previous-')),
    [],
  )

  assert.throws(
    () => assertFreshFileLists(root, ['src/missing.mjs'], []),
    /coverage file list changed/,
  )
  assert.throws(
    () =>
      assertFreshFileLists(root, nativeCoverageFiles(root), [
        'test/new.test.mts',
      ]),
    /test file list changed/,
  )
})

test('native coverage tooling requires both exact runtime locations', async () => {
  await assert.rejects(
    nativeCoverageTools(undefined, undefined),
    /Set PULK_ROLLDOWN_MODULE and PULK_VITEST_DIR/,
  )
  await assert.rejects(
    nativeCoverageTools('/runtime/rolldown.mjs', undefined),
    /Set PULK_ROLLDOWN_MODULE and PULK_VITEST_DIR/,
  )
})

test('observer accepts exact loaded sources and reports skipped and unmatched scripts', t => {
  const root = fixture(t)
  const filename = path.join(root, 'src/example.mjs')
  const url = pathToFileURL(filename).href
  const source = 'export const value = 42\n'
  const coverage = {
    scriptId: '1',
    url,
    functions: [
      {
        functionName: '',
        ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }],
        isBlockCoverage: true,
      },
    ],
  }
  const result = attributeNativeObservations(
    root,
    ['src/example.mjs'],
    [
      { pid: 1, threadId: 0, skipped: 'snapshot' },
      {
        pid: 2,
        threadId: 0,
        sources: [{ scriptId: '1', url, source }],
        result: [coverage],
      },
      {
        pid: 3,
        threadId: 0,
        sources: [
          {
            scriptId: '2',
            url: pathToFileURL(path.join(root, 'other.mjs')).href,
            source: 'export{}',
          },
        ],
        result: [],
      },
    ],
  )
  assert.equal(result.evidence.accepted.length, 1)
  assert.equal(result.evidence.skipped[0].reason, 'snapshot')
  assert.equal(result.copyReports[0].result.length, 0)
  assert.equal(result.reports[0].result.length, 1)
  assert.equal(result.evidence.rejected.length, 0)
})

test('observer credits one byte-identical consumer copy to its unique authored source', t => {
  const root = fixture(t)
  const source = 'export const value = 42\n'
  const loadedUrl = pathToFileURL(path.join(root, 'consumer.mjs')).href
  const attributed = attributeNativeObservations(
    root,
    ['src/example.mjs'],
    [
      {
        pid: 9,
        threadId: 0,
        sources: [{ scriptId: 'copy', url: loadedUrl, source }],
        result: [
          {
            scriptId: 'copy',
            url: loadedUrl,
            functions: [
              {
                functionName: '',
                ranges: [
                  { startOffset: 0, endOffset: source.length, count: 1 },
                ],
                isBlockCoverage: true,
              },
            ],
          },
        ],
      },
    ],
  )
  assert.equal(attributed.evidence.accepted[0].copy, true)
  assert.deepEqual(attributed.evidence.rejected, [])
  assert.equal(
    attributed.copyReports[0].result[0].url,
    pathToFileURL(path.join(root, 'src/example.mjs')).href,
  )
})

test('observer rejects inspector errors, mismatched URLs, and invalid offsets', t => {
  const root = fixture(t)
  assert.throws(
    () =>
      attributeNativeObservations(
        root,
        ['src/example.mjs'],
        [{ errors: [{ message: 'failed' }] }],
      ),
    /Inspector observer failed/,
  )
  const url = pathToFileURL(path.join(root, 'src/example.mjs')).href
  assert.throws(
    () =>
      attributeNativeObservations(
        root,
        ['src/example.mjs'],
        [
          {
            pid: 1,
            threadId: 0,
            sources: [],
            result: [{ scriptId: 'missing', url }],
          },
        ],
      ),
    /no matching loaded source/,
  )
  assert.throws(
    () =>
      attributeNativeObservations(
        root,
        ['src/example.mjs'],
        [
          {
            pid: 1,
            threadId: 0,
            sources: [
              { scriptId: '1', url, source: 'export const value = 42\n' },
            ],
            result: [
              {
                scriptId: '1',
                url,
                functions: [{ ranges: [{ startOffset: -1, endOffset: 1 }] }],
              },
            ],
          },
        ],
      ),
    /offset mismatch/,
  )
})

test('observer attributes exact copied TypeScript after Node stripping and URL normalization', t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-coverage-ts-'))
  const copy = path.join(root, 'consumer', 'entry.mts')
  mkdirSync(path.join(root, 'src'))
  mkdirSync(path.dirname(copy), { recursive: true })
  const original = 'export const greet = (name: string): string => name\n'
  writeFileSync(path.join(root, 'src/entry.mts'), original)
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const url = pathToFileURL(copy).href
  const stripped = stripTypeScriptTypes(original, { mode: 'strip' })
  const loaded = stripped + '\n\n//# sourceURL=' + url
  const output = attributeNativeObservations(
    root,
    ['src/entry.mts'],
    [
      {
        pid: 1,
        threadId: 0,
        sources: [{ scriptId: 'ts', url, source: loaded }],
        result: [
          {
            scriptId: 'ts',
            url,
            functions: [
              {
                functionName: 'greet',
                ranges: [
                  { startOffset: 0, endOffset: stripped.length, count: 1 },
                  { startOffset: 0, endOffset: loaded.length, count: 0 },
                ],
                isBlockCoverage: true,
              },
            ],
          },
        ],
      },
    ],
  )
  assert.deepEqual(
    output.evidence.accepted.map(item => item.method),
    ['node-typescript-strip-and-source-url'],
  )
  assert.equal(output.evidence.accepted[0].copy, true)
  assert.equal(
    output.copyReports[0].result[0].functions[0].ranges[1].endOffset,
    stripTypeScriptTypes(original, {
      mode: 'strip',
      sourceUrl: pathToFileURL(path.join(root, 'src/entry.mts')).href,
    }).length,
  )
  assert.equal(output.reports[0].result.length, 1)

  copyFileSync(
    path.join(root, 'src/entry.mts'),
    path.join(root, 'src/duplicate.mts'),
  )
  const duplicate = attributeNativeObservations(
    root,
    ['src/entry.mts', 'src/duplicate.mts'],
    [
      {
        pid: 2,
        threadId: 0,
        sources: [{ scriptId: 'same', url, source: loaded }],
        result: [{ scriptId: 'same', url, functions: [] }],
      },
    ],
  )
  assert.equal(
    duplicate.evidence.rejected[0].reason,
    'ambiguous-identical-sources',
  )
  assert.equal(duplicate.evidence.accepted.length, 0)
})

test('native source versions verify strict mirror bytes and reject changes', t => {
  const root = fixture(t)
  const mirror = path.join(root, 'mirror')
  mkdirSync(path.join(mirror, 'src'), { recursive: true })
  copyFileSync(
    path.join(root, 'src/example.mjs'),
    path.join(mirror, 'src/example.mjs'),
  )
  const parser = (_filename: string, _source: string) => ({
    errors: [],
    comments: [],
  })
  const versions = nativeSourceVersions(
    root,
    mirror,
    ['src/example.mjs'],
    parser,
  )
  assert.equal(versions[0].file, 'src/example.mjs')
  assert.doesNotThrow(() => assertFreshNativeSources(root, versions))
  writeFileSync(
    path.join(mirror, 'src/example.mjs'),
    'export const stale = true\n',
  )
  assert.throws(
    () => nativeSourceVersions(root, mirror, ['src/example.mjs'], parser),
    /changed while preparing coverage mirror/,
  )
  copyFileSync(
    path.join(root, 'src/example.mjs'),
    path.join(mirror, 'src/example.mjs'),
  )
  writeFileSync(
    path.join(root, 'src/example.mjs'),
    'export const changed = true\n',
  )
  assert.throws(
    () => assertFreshNativeSources(root, versions),
    /changed during coverage collection/,
  )
})

test('native collector helpers serialize scoped reports and surface missing snapshot roots', t => {
  const root = fixture(t)
  const destination = path.join(root, 'reports')
  mkdirSync(destination)
  const sourceUrl = pathToFileURL(path.join(root, 'src/example.mjs')).href
  const reports = [
    {
      result: [{ url: sourceUrl }, { url: 'https://example.test/outside.mjs' }],
    },
    { result: [{ url: sourceUrl }] },
  ]
  writeFileSync(
    path.join(destination, 'first.json'),
    JSON.stringify(reports[0]),
  )
  writeFileSync(
    path.join(destination, 'second.json'),
    JSON.stringify(reports[1]),
  )
  assert.deepEqual(readReports(root, 'reports'), reports)
  writeObserverReports(destination, reports)
  assert.deepEqual(
    JSON.parse(
      readFileSync(path.join(destination, 'observer-raw.json'), 'utf8'),
    ),
    { reports },
  )
  assert.deepEqual(scopedRawReports(root, ['src/example.mjs'], reports), [
    { result: [{ url: sourceUrl }] },
    { result: [{ url: sourceUrl }] },
  ])
  assert.throws(
    () =>
      executeSuite(
        path.join(root, 'missing-snapshot'),
        [],
        destination,
        'missing',
        process.env,
      ),
    { code: 'ENOENT' },
  )
})

test('native collector rejects unsupported scopes before resolving coverage tools', async () => {
  await assert.rejects(
    runNativeCoverage(process.cwd(), { scope: 'other' as never }),
    /Unsupported native coverage scope: other/,
  )
})

test('native converter converts and merges maps without losing source files', async t => {
  const root = fixture(t)
  const runtime =
    process.env.PULK_ROLLDOWN_MODULE ||
    path.resolve('node_modules/rolldown/dist/index.mjs')
  const vitest =
    process.env.PULK_VITEST_DIR || path.resolve('node_modules/vitest')
  const tools = await nativeCoverageTools(runtime, vitest)
  const filename = path.join(root, 'src/example.mjs')
  const source = 'export const value = 42\n'
  const raw = {
    result: [
      { url: 'https://example.test/not-local.mjs', functions: [] },
      {
        url: pathToFileURL(path.join(root, 'src/unknown.mjs')).href,
        functions: [],
      },
      {
        url: pathToFileURL(filename).href,
        functions: [
          {
            functionName: '',
            ranges: [{ startOffset: 0, endOffset: source.length, count: 1 }],
            isBlockCoverage: true,
          },
        ],
      },
    ],
  }
  const first = await convertNativeCoverage(
    root,
    ['src/example.mjs'],
    [raw],
    tools,
  )
  const merged = mergeNativeCoverage(
    root,
    ['src/example.mjs'],
    [first, first],
    tools,
  )
  assert.deepEqual(merged.executedFiles, ['src/example.mjs'])
  assert.equal(merged.summary.total.lines.covered, 1)
  assert.equal(merged.measuredScripts, 2)
  await assert.rejects(
    convertNativeCoverage(root, ['src/example.mjs'], [], {
      ...tools,
      parseSync: () => ({ errors: [{ message: 'invalid' }], program: {} }),
    }),
    /Cannot parse native coverage source/,
  )
  await assert.rejects(
    convertNativeCoverage(
      root,
      ['src/example.mjs'],
      [
        {
          result: [
            {
              ...raw.result.at(-1),
              functions: [
                {
                  functionName: '',
                  ranges: [
                    { startOffset: 0, endOffset: source.length + 1, count: 1 },
                  ],
                  isBlockCoverage: true,
                },
              ],
            },
          ],
        },
      ],
      tools,
    ),
    /source offset mismatch/,
  )
  const missingSource = structuredClone(first)
  delete missingSource.coverage[filename]
  assert.throws(
    () =>
      mergeNativeCoverage(
        root,
        ['src/example.mjs'],
        [first, missingSource],
        tools,
      ),
    /merge is missing source/,
  )
  const changedMap = structuredClone(first)
  changedMap.coverage[filename].statementMap[0].start.line += 1
  assert.throws(
    () =>
      mergeNativeCoverage(
        root,
        ['src/example.mjs'],
        [first, changedMap],
        tools,
      ),
    /maps differ/,
  )
})

test('native collector compares provider locations only for fresh matching sources', async t => {
  const root = fixture(t)
  const tools = await nativeCoverageTools(
    process.env.PULK_ROLLDOWN_MODULE ||
      path.resolve('node_modules/rolldown/dist/index.mjs'),
    process.env.PULK_VITEST_DIR || path.resolve('node_modules/vitest'),
  )
  const filename = path.join(root, 'src/example.mjs')
  const native = (
    await convertNativeCoverage(root, ['src/example.mjs'], [], tools)
  ).coverage
  const provider = structuredClone(native)
  const metric = Object.keys(provider[filename].statementMap)[0]
  assert.ok(metric)
  provider[filename].statementMap[metric].start.column++
  assert.ok(
    providerLocationDifferences(native, provider).differences.length > 0,
  )
  assert.ok(coverageTotals(tools, [native, native]).files > 0)

  const directory = 'strict-execution-coverage'
  const audit = path.join(root, 'docs/audit', directory)
  mkdirSync(audit, { recursive: true })
  writeFileSync(path.join(audit, 'coverage-final.json'), JSON.stringify(native))
  const sourceHash = createHash('sha256')
    .update(readFileSync(filename))
    .digest('hex')
  writeFileSync(
    path.join(audit, 'source-snapshot.json'),
    JSON.stringify({ 'src/example.mjs': sourceHash }),
  )
  const versions = new Map([['src/example.mjs', sourceHash]])
  const compared = compareProvider(root, directory, native, versions, tools)
  assert.equal(compared.status, 'compared')
  assert.equal(compared.sharedFiles, 1)
  writeFileSync(path.join(audit, 'source-snapshot.json'), '{}')
  const stale = compareProvider(root, directory, native, versions, tools)
  assert.equal(stale.status, 'partial-stale-sources')
  assert.deepEqual(stale.staleSources, [filename])
  assert.equal(
    compareProvider(root, 'missing-provider', native, versions, tools).status,
    'unavailable',
  )
})

test(
  'native collector completes both coverage passes for an isolated repository',
  { skip: Boolean(process.env.PULK_NATIVE_OBSERVER_DIR), timeout: 60_000 },
  async t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-native-run-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    for (const directory of [
      'src',
      'scripts',
      '.pulk/scripts',
      'bin',
      'packages/pasta/src',
      'packages/pasta/rolldown/plugins',
      'packages/prim/src',
      'packages',
      'test/pasta/contracts',
      'test/pulk',
      'dist',
    ]) {
      mkdirSync(path.join(root, directory), { recursive: true })
    }
    mkdirSync(path.join(root, 'scripts/quality'), { recursive: true })
    copyFileSync(
      path.resolve('scripts/quality/native-observer.mts'),
      path.join(root, 'scripts/quality/native-observer.mts'),
    )
    writeFileSync(
      path.join(root, 'src/subject.mjs'),
      'export function subject(value) { return value ? 42 : 0 }\n',
    )
    writeFileSync(
      path.join(root, 'test/pulk/smoke.test.mts'),
      "import assert from 'node:assert/strict'; import test from 'node:test'; import { subject } from '../../src/subject.mjs'; test('fixture', () => { assert.equal(subject(true), 42) })\n",
    )
    writeFileSync(
      path.join(root, 'scripts/subject.mjs'),
      'export function scriptSubject(value) { return value ? 42 : 0 }\n',
    )
    writeFileSync(
      path.join(root, 'test/pulk/script-smoke.test.mts'),
      "import assert from 'node:assert/strict'; import test from 'node:test'; import { scriptSubject } from '../../scripts/subject.mjs'; test('script fixture', () => { assert.equal(scriptSubject(true), 42) })\n",
    )
    writeFileSync(
      path.join(root, 'packages/package-subject.mjs'),
      'export const packageSubject = 42\n',
    )
    writeFileSync(
      path.join(root, 'test/pulk/mirror-inputs.test.mts'),
      "import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'; import test from 'node:test'; import { packageSubject } from '../../packages/package-subject.mjs'; test('mirror includes package inputs and the pinned Node version', () => { assert.equal(packageSubject, 42); assert.equal(readFileSync(new URL('../../.node-version', import.meta.url), 'utf8'), '26.12.0\\n') })\n",
    )
    writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n')
    writeFileSync(
      path.join(root, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeFileSync(path.join(root, 'LICENSE'), 'MIT\n')
    writeFileSync(path.join(root, '.node-version'), '26.12.0\n')
    writeFileSync(path.join(root, '.oxfmtrc.json'), '{}\n')
    writeFileSync(path.join(root, '.oxlintrc.json'), '{}\n')
    symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'))
    const oldRuntime = process.env.PULK_ROLLDOWN_MODULE
    const oldVitest = process.env.PULK_VITEST_DIR
    const oldTestCtx = process.env.NODE_TEST_CONTEXT
    delete process.env.NODE_TEST_CONTEXT
    process.env.PULK_ROLLDOWN_MODULE =
      oldRuntime || path.resolve('node_modules/rolldown/dist/index.mjs')
    process.env.PULK_VITEST_DIR =
      oldVitest || path.resolve('node_modules/vitest')
    try {
      const result = await runNativeCoverage(root)
      const report = path.join(
        root,
        'docs/audit/native-strict-execution-coverage',
      )
      const output = [
        'tests.tap',
        'observer-tests.tap',
        'tests.stderr',
        'observer-tests.stderr',
      ]
        .map(
          file => `${file}\n${readFileSync(path.join(report, file), 'utf8')}`,
        )
        .join('\n')
      assert.equal(result, 0, output)
      assert.equal(await runNativeCoverage(root, { scope: 'scripts' }), 0)
      assert.equal(await runNativeCoverage(root, { scope: 'src' }), 0)
      const customOut = path.join(root, 'custom-focused-out')
      assert.equal(
        await runNativeCoverage(root, {
          scope: 'all',
          outputDirectory: customOut,
          testNamePattern: '^script fixture$',
        }),
        0,
      )
      assert.ok(readFileSync(path.join(customOut, 'run.json'), 'utf8'))
      await assert.rejects(
        () =>
          runNativeCoverage(root, {
            scope: 'all',
            outputDirectory: path.join(root, 'custom-empty-out'),
            testNamePattern: '^no-matching-test-name$',
          }),
        /matched no passing tests/,
      )
    } finally {
      if (oldTestCtx === undefined) {
        delete process.env.NODE_TEST_CONTEXT
      } else {
        process.env.NODE_TEST_CONTEXT = oldTestCtx
      }
      if (oldRuntime === undefined) {
        delete process.env.PULK_ROLLDOWN_MODULE
      } else {
        process.env.PULK_ROLLDOWN_MODULE = oldRuntime
      }
      if (oldVitest === undefined) {
        delete process.env.PULK_VITEST_DIR
      } else {
        process.env.PULK_VITEST_DIR = oldVitest
      }
    }
    const report = JSON.parse(
      readFileSync(
        path.join(root, 'docs/audit/native-strict-execution-coverage/run.json'),
        'utf8',
      ),
    )
    assert.equal(report.testExitCode, 0)
    assert.ok(report.timings.nativeTestsMs > 0)
    assert.ok(report.timings.observerTestsMs > 0)
    assert.deepEqual(report.tests, [
      'test/pulk/mirror-inputs.test.mts',
      'test/pulk/script-smoke.test.mts',
      'test/pulk/smoke.test.mts',
    ])
  },
)

test('createNativeObservationAttributor streams without retaining reports and skips empty copy batches', t => {
  const root = fixture(t)
  const directPath = path.join(root, 'src/example.mjs')
  const copyPath = path.join(root, 'copy/example.mjs')
  const sourceText = 'export const value = 42\n'
  const attributor = createNativeObservationAttributor(
    root,
    ['src/example.mjs'],
    { retainReports: false },
  )
  attributor.add({
    pid: 1,
    threadId: 0,
    sources: [
      {
        scriptId: '1',
        url: pathToFileURL(directPath).href,
        source: sourceText,
      },
    ],
    result: [
      {
        scriptId: '1',
        url: pathToFileURL(directPath).href,
        functions: [
          {
            functionName: '',
            ranges: [
              { startOffset: 0, endOffset: sourceText.length, count: 1 },
            ],
            isBlockCoverage: true,
          },
        ],
      },
    ],
  })
  attributor.add({
    pid: 2,
    threadId: 0,
    sources: [
      { scriptId: '2', url: pathToFileURL(copyPath).href, source: sourceText },
    ],
    result: [
      {
        scriptId: '2',
        url: pathToFileURL(copyPath).href,
        functions: [
          {
            functionName: '',
            ranges: [
              { startOffset: 0, endOffset: sourceText.length, count: 1 },
            ],
            isBlockCoverage: true,
          },
        ],
      },
    ],
  })
  const finished = attributor.finish()
  assert.equal(finished.reports.length, 0)
  assert.equal(finished.copyReports.length, 1)
  assert.equal(finished.copyReports[0]!.result.length, 1)
  assert.equal(finished.evidence.accepted.length, 2)
  assert.equal(finished.evidence.accepted[0]!.copy, false)
  assert.equal(finished.evidence.accepted[1]!.copy, true)
})

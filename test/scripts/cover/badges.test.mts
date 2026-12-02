import assert from 'node:assert/strict'
import { test } from 'node:test'

import { unpinnedHeadRefs } from '../../../.pulk/scripts/check/packed-readme-pins-release-refs.mts'
import { pinReadmeAssets } from '../../../.pulk/scripts/registry/pin-readme.mts'
import {
  computeSpecLineCoverageFromLcov,
  formatHeadBadgeHtml,
  main as runBadgesMain,
  mergeLcovLineHits,
  parseAllFilesLineCoverage,
  parseLcovLineHits,
  planCoverageBatches,
  ROOT_COVERAGE_SPEC,
  runCoverageBadgesAsync,
  updateReadmeBadgeWithMarkdownAst,
  WORKSPACE_PACKAGE_COVERAGE_SPECS,
} from '../../../scripts/cover/badges.mts'
import { runWithConcurrency } from '../../../scripts/cover/badges-planner.mts'

test('updateReadmeBadgeWithMarkdownAst inserts after H1 and replaces existing badge without touching code blocks', () => {
  const fresh =
    '# @pulk/purl\n\nZero-dependency PURL library.\n\n```md\n![Coverage](assets/badges/purl.svg)\n```\n'
  const badge =
    '<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/purl.svg?v=abc123" height="20" alt="Coverage" /></picture>'
  const inserted = updateReadmeBadgeWithMarkdownAst(fresh, badge)
  assert.ok(inserted.startsWith(`# @pulk/purl\n\n${badge}\n\nZero-dependency`))
  assert.ok(
    inserted.includes('```md\n![Coverage](assets/badges/purl.svg)\n```'),
  )

  const updatedBadge =
    '<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/purl.svg?v=def456" height="20" alt="Coverage" /></picture>'
  const replaced = updateReadmeBadgeWithMarkdownAst(inserted, updatedBadge)
  assert.equal(
    replaced,
    `# @pulk/purl\n\n${updatedBadge}\n\nZero-dependency PURL library.\n\n\`\`\`md\n![Coverage](assets/badges/purl.svg)\n\`\`\`\n`,
  )
  assert.ok(!replaced.includes('<picture><picture>'))
  assert.equal(
    updateReadmeBadgeWithMarkdownAst(replaced, updatedBadge),
    replaced,
  )
})

test('updateReadmeBadgeWithMarkdownAst collapses nested picture wrappers and handles multiline HTML', () => {
  const badge =
    '<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/ai.svg?v=new123" height="20" alt="Coverage" /></picture>'
  const nested =
    '# @pulk/ai\n\n<picture><picture><picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/ai.svg?v=old123" height="20" alt="Coverage" /></picture></picture></picture>\n\nBody.\n'
  assert.equal(
    updateReadmeBadgeWithMarkdownAst(nested, badge),
    `# @pulk/ai\n\n${badge}\n\nBody.\n`,
  )

  const multiline =
    '# @pulk/ai\n\n<picture>\n  <img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/ai.svg?v=old123" height="20" alt="Coverage" />\n</picture>\n\nBody.\n'
  assert.equal(
    updateReadmeBadgeWithMarkdownAst(multiline, badge),
    `# @pulk/ai\n\n${badge}\n\nBody.\n`,
  )

  const withSource =
    '# @pulk/ai\n\n<picture><source srcset="x" /><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/ai.svg?v=old123" height="20" alt="Coverage" /></picture>\n\nBody.\n'
  assert.equal(
    updateReadmeBadgeWithMarkdownAst(withSource, badge),
    `# @pulk/ai\n\n${badge}\n\nBody.\n`,
  )

  const withSourceSrc =
    '# @pulk/ai\n\n<picture><source src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/ai.svg?v=old123" /><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/ai.svg?v=old123" height="20" alt="Coverage" /></picture>\n\nBody.\n'
  assert.equal(
    updateReadmeBadgeWithMarkdownAst(withSourceSrc, badge),
    `# @pulk/ai\n\n${badge}\n\nBody.\n`,
  )

  const withLogoAndBadge =
    '# Pulk\n\n<p align="center">\n  <picture>\n    <img src="assets/logo.svg" height="72" alt="Pulk" />\n  </picture>\n</p>\n\n<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/coverage.svg?v=old123" height="20" alt="Coverage" /></picture>\n\nBody.\n'
  const rootBadge =
    '<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/coverage.svg?v=new123" height="20" alt="Coverage" /></picture>'
  assert.equal(
    updateReadmeBadgeWithMarkdownAst(withLogoAndBadge, rootBadge),
    `# Pulk\n\n<p align="center">\n  <picture>\n    <img src="assets/logo.svg" height="72" alt="Pulk" />\n  </picture>\n</p>\n\n${rootBadge}\n\nBody.\n`,
  )
})

test('pinReadmeAssets pins workspace package HEAD badge URLs to release tag', () => {
  const html = formatHeadBadgeHtml(
    'pulkpkg/pulk',
    'assets/badges/purl.svg',
    '<svg/>',
  )
  const readme = `# @pulk/purl\n\n${html}\n`
  const pinned = pinReadmeAssets(readme, 'pulkpkg/pulk', 'v0.1.0')
  assert.ok(
    pinned.includes(
      'https://raw.githubusercontent.com/pulkpkg/pulk/v0.1.0/assets/badges/purl.svg',
    ),
  )
  assert.equal(unpinnedHeadRefs(pinned, 'pulkpkg/pulk').length, 0)
})

test('parseAllFilesLineCoverage extracts line percentage from node test coverage table', () => {
  const sample = 'ℹ all files |  99.27 |    94.12 |  100.00 | \n'
  assert.equal(parseAllFilesLineCoverage(sample), 99.27)
  assert.equal(parseAllFilesLineCoverage('no table'), undefined)
})

test('planCoverageBatches deduplicates presets.test.mts (7->1) and scanners.test.mts (3->1)', () => {
  const plan = planCoverageBatches(process.cwd(), [
    ROOT_COVERAGE_SPEC,
    ...WORKSPACE_PACKAGE_COVERAGE_SPECS,
  ])
  const presetBatches = plan.batches.filter(
    b =>
      b.conditionsSource &&
      b.testTargets.includes('test/pulk/domains/presets.test.mts'),
  )
  const scannerBatches = plan.batches.filter(
    b =>
      b.conditionsSource &&
      b.testTargets.includes('test/pulk/security/scanners.test.mts'),
  )
  assert.equal(presetBatches.length, 1)
  assert.equal(presetBatches[0]!.useLcov, true)
  assert.equal(presetBatches[0]!.specNames.length, 7)
  assert.equal(scannerBatches.length, 1)
  assert.equal(scannerBatches[0]!.useLcov, true)
  assert.equal(scannerBatches[0]!.specNames.length, 3)

  // mcp combines shared presets.test.mts batch with its dedicated metadata test batch.
  const mcpBatches = plan.batchIdsBySpec.get('mcp') ?? []
  assert.equal(mcpBatches.length, 2)
  assert.ok(mcpBatches.includes(presetBatches[0]!.id))
  assert.ok(mcpBatches.includes('spec:mcp'))
})

test('parseLcovLineHits, mergeLcovLineHits, and computeSpecLineCoverageFromLcov accurately merge hits', () => {
  const root = '/repo'
  const lcovA = [
    'SF:/repo/packages/mcp/a.mts',
    'DA:1,1',
    'DA:2,0',
    'end_of_record',
    'SF:/repo/packages/ai/index.mts',
    'DA:1,1',
    'end_of_record',
  ].join('\n')
  const lcovB = [
    'SF:packages/mcp/a.mts',
    'DA:1,0',
    'DA:2,3',
    'end_of_record',
  ].join('\n')

  const mapA = parseLcovLineHits(lcovA, root)
  const mapB = parseLcovLineHits(lcovB, root)
  const merged = mergeLcovLineHits([mapA, mapB])

  assert.deepEqual(
    computeSpecLineCoverageFromLcov(
      mapA,
      { includeGlobs: ['packages/mcp/**'] },
      99,
    ),
    { ok: false, pct: 50 },
  )
  assert.deepEqual(
    computeSpecLineCoverageFromLcov(
      merged,
      { includeGlobs: ['packages/mcp/**'] },
      99,
    ),
    { ok: true, pct: 100 },
  )
  assert.equal(
    computeSpecLineCoverageFromLcov(
      merged,
      { includeGlobs: ['packages/missing/**'] },
      99,
    ).ok,
    false,
  )
})

test('runCoverageBadgesAsync executes batches with bounded concurrency and handles failures', async () => {
  let inFlight = 0
  let maxInFlight = 0
  const calls: string[][] = []
  const specs = WORKSPACE_PACKAGE_COVERAGE_SPECS.filter(
    s => s.dirName === 'ai' || s.dirName === 'check' || s.dirName === 'purl',
  )
  const { ok, results } = await runCoverageBadgesAsync(process.cwd(), true, {
    specs,
    concurrency: 2,
    runner: async (_cmd, args) => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      calls.push([...args])
      await new Promise(resolve => setTimeout(resolve, 10))
      inFlight -= 1
      if (args.includes('--test-reporter=lcov')) {
        return {
          status: 0,
          stdout: [
            'SF:packages/ai/index.mts',
            'DA:1,1',
            'end_of_record',
            'SF:packages/check/index.mts',
            'DA:1,1',
            'end_of_record',
          ].join('\n'),
          stderr: '',
        }
      }
      return {
        status: 0,
        stdout: 'ℹ all files | 100.00 | 100.00 | 100.00 |\n',
        stderr: '',
      }
    },
  })
  assert.equal(ok, true)
  // ai + check collapsed into 1 shared presets run + 1 purl run = 2 total runs.
  assert.equal(calls.length, 2)
  assert.ok(maxInFlight <= 2)
  assert.equal(results.length, 3)
  assert.ok(results.every(r => r.pct === 100))
})

test('planCoverageBatches isolates shared batch IDs by profile and intersects excludeGlobs', () => {
  const plan = planCoverageBatches('/repo', [
    {
      dirName: 'a',
      includeGlobs: ['packages/a/**'],
      excludeGlobs: ['packages/b/**', '**/shared-exclude.mts'],
      testPaths: ['test/shared.test.mts'],
      conditionsSource: false,
    },
    {
      dirName: 'b',
      includeGlobs: ['packages/b/**'],
      excludeGlobs: ['**/shared-exclude.mts'],
      testPaths: ['test/shared.test.mts'],
      conditionsSource: false,
    },
    {
      dirName: 'c',
      includeGlobs: ['packages/c/**'],
      testPaths: ['test/shared.test.mts'],
      conditionsSource: true,
    },
    {
      dirName: 'd',
      includeGlobs: ['packages/d/**'],
      testPaths: ['test/shared.test.mts'],
      conditionsSource: true,
    },
  ])
  const sharedBatches = plan.batches.filter(b => b.id.startsWith('shared:'))
  assert.equal(sharedBatches.length, 2)
  assert.equal(new Set(sharedBatches.map(b => b.id)).size, 2)
  const plainBatch = sharedBatches.find(b => !b.conditionsSource)
  // Only the common exclude is passed to Node; packages/b/** must not be excluded for spec b.
  assert.deepEqual(plainBatch?.excludeGlobs, ['**/shared-exclude.mts'])
})

test('computeSpecLineCoverageFromLcov fails closed on sub-99% fractions that round to 99.00', () => {
  const hits = new Map<number, number>()
  for (let line = 1; line <= 999; line += 1) {
    hits.set(line, line <= 989 ? 1 : 0)
  }
  const byFile = new Map([['packages/demo/a.mts', hits]])
  // 989 / 999 = 98.998999% -> rounds to 99.00, must still fail a 99% floor!
  const result = computeSpecLineCoverageFromLcov(
    byFile,
    { includeGlobs: ['packages/demo/**'] },
    99,
  )
  assert.equal(result.ok, false)
  assert.equal(result.pct, 99)
})

test('runWithConcurrency clamps NaN and non-positive concurrency safely to 1', async () => {
  const out = await runWithConcurrency([1, 2, 3], Number.NaN, async n => n * 2)
  assert.deepEqual(out, [2, 4, 6])
})

test('badges main emits JSON when --json is requested and text otherwise', async () => {
  const purlOnly = WORKSPACE_PACKAGE_COVERAGE_SPECS.filter(
    s => s.dirName === 'purl',
  )
  const runner = async () => ({
    status: 0,
    stdout: 'ℹ all files | 100.00 | 100.00 | 100.00 |\n',
    stderr: '',
  })
  const logs: string[] = []
  const origLog = console.log
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  try {
    const jsonCode = await runBadgesMain({
      argv: ['--check', '--json'],
      repoRoot: process.cwd(),
      specs: purlOnly,
      runner,
    })
    assert.equal(jsonCode, 0)
    const parsed = JSON.parse(logs[0] ?? '') as {
      ok: boolean
      results: Array<{ target: string; pct: number }>
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.results[0]?.target, 'purl')
    assert.equal(parsed.results[0]?.pct, 100)

    const textCode = await runBadgesMain({
      argv: ['--check'],
      repoRoot: process.cwd(),
      specs: purlOnly,
      runner,
    })
    assert.equal(textCode, 0)
    assert.match(logs[1] ?? '', /^purl: current \(100\.00%\)$/)
  } finally {
    console.log = origLog
  }
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  extractCoverReasonRefs,
  floorCoverageSummaryRatio,
  formatCanonCoverFloorAdvances,
  normalizeTestCaseName,
  parseCoverageSummaryTotals,
  ratchetCanonCoverBudget,
  runCanonCoverAudit,
  scanCoverageIgnoresInFile,
  scanDuplicatedPortTests,
  stripQuotedStringsOnLine,
} from '../../../../packages/check/canon/cover.mts'
import {
  DEFAULT_DRY_MIN_REASON_LEN,
  classifyCanonDryLang,
  computeCanonProductionMask,
  formatCanonDryFloorBreakdown,
  lexCanonSourceLines,
  normalizeConstantName,
  normalizeConstantValue,
  parseCanonRootSpec,
  ratchetCanonDryBudget,
  runCanonDryAudit,
  scanConstantsInFile,
  scanDryExcusesInFile,
  type CanonDryRule,
} from '../../../../packages/check/canon/dry.mts'
import {
  extractReasonFileRefs,
  formatCanonSuiteReport,
  isMainModule,
  loadDryModule,
  parseCanonCheckArgs,
  runCanonCheck,
  runCanonCliIfMain,
  runCanonSuite,
  runFallbackDryBudgetCheck,
  runMain,
} from '../../../../packages/check/canon/run.mts'
import { runTask } from '../../../../packages/check/repo/commands.mts'

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'pulk-canon-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return root
}

test('canon-cover detects coverage ignore pragmas, pairing bugs, broken citations, duplicated port tests, and downward-only budget ratchets', () => {
  assert.deepEqual(
    extractCoverReasonRefs(
      'checked by test/unit/demo.test.mts and scripts/a.mts (not scripts/*.mts)',
    ),
    ['test/unit/demo.test.mts', 'scripts/a.mts'],
  )
  assert.equal(normalizeTestCaseName('TestParseArrowFn'), 'parse_arrow_fn')
  assert.equal(normalizeTestCaseName('test_parse_arrow_fn'), 'parse_arrow_fn')

  const root = makeRepo({
    'src/app.mts': [
      '/* c8 ignore next -- entrypoint guard checked by test/unit/missing.test.mts */',
      'export const a = 1',
      '/* v8 ignore start -- platform branch */',
      'export const b = 2',
      '/* istanbul ignore next */',
      'export const c = 3',
      '// LCOV_EXCL_STOP',
    ].join('\n'),
    'lang/rs/src/lib.rs': [
      '// unreachable panic path in release',
      '#[cfg_attr(coverage_nightly, coverage(off))]',
      'fn cold() {}',
    ].join('\n'),
    'lang/rs/src/parse_test.rs':
      'fn test_parse_arrow_fn() {}\nfn test_parse_class_expr() {}\n',
    'lang/go/src/parse_test.go':
      'func TestParseArrowFn() {}\nfunc TestParseClassExpr() {}\n',
    'test/shared.test.mts': 'export const ok = true\n',
    'data/cover/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxCoverageIgnores: 1,
      maxIgnoredFiles: 1,
      maxUnreasonedIgnores: 0,
      maxDuplicatedPortTests: 0,
    }),
  })
  try {
    const single = scanCoverageIgnoresInFile(
      'src/app.mts',
      readFileSync(join(root, 'src/app.mts'), 'utf8'),
      root,
    )
    assert.equal(single.ignores.length, 3)
    const kinds = new Set(single.issues.map(i => i.kind))
    assert.ok(kinds.has('broken-citation'))
    assert.ok(kinds.has('unclosed-start'))
    assert.ok(kinds.has('orphan-stop'))

    const quoted = scanCoverageIgnoresInFile(
      'src/lint-message.mts',
      "const msg = 'use /* c8 ignore start - <reason> */ ... /* c8 ignore stop */'\n",
      root,
    )
    assert.equal(quoted.ignores.length, 0)
    assert.equal(quoted.issues.length, 0)

    const dups = scanDuplicatedPortTests(root, ['lang/rs', 'lang/go'])
    assert.equal(dups.length, 2)
    assert.equal(dups[0]!.normalizedName, 'parse_arrow_fn')
    assert.equal(dups[1]!.normalizedName, 'parse_class_expr')

    const report = runCanonCoverAudit(root, {
      scanRoots: ['src', 'lang'],
      sharedTestFiles: ['test/shared.test.mts', 'test/missing.test.mts'],
      portTestRoots: ['lang/rs', 'lang/go'],
    })
    assert.equal(report.ok, false)
    assert.deepEqual(report.missingSharedTestFiles, ['test/missing.test.mts'])
    assert.equal(report.budgetCheck?.violations.length, 4)
    assert.equal(ratchetCanonCoverBudget(root, report).ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon orchestrates all 4 pillars (dry, parity, perf, cover), supports --ratchet, and routes through commands.mts', () => {
  const root = makeRepo({
    '.config/canon.json': JSON.stringify({
      schemaVersion: 1,
      pillars: {
        dry: { budgetPath: 'data/dry/budget.json' },
        parity: { budgetPath: 'data/parity/budget.json' },
        perf: {
          baselinesPath: 'data/perf/baselines.json',
          asmBudgetPath: 'data/asm/budget.json',
          binaryBudgetPath: 'data/binary/budget.json',
          proofsPath: 'data/asm/proofs.generated.json',
          deoptConfigPath: '.config/deopt.json',
        },
        cover: {
          budgetPath: 'data/cover/budget.json',
          scanRoots: ['src'],
          sharedTestFiles: ['test/shared.test.mts'],
        },
      },
    }),
    '.config/deopt.json': JSON.stringify({ schemaVersion: 1 }),
    'data/dry/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxExcusedSymbols: 10,
      maxExcusedDirectives: 5,
      maxExcusedLines: 20,
    }),
    'data/parity/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxOptOuts: 5,
    }),
    'data/perf/baselines.json': JSON.stringify({
      schemaVersion: 1,
      benchmarks: { sample: { medianMs: 1.5 } },
    }),
    'data/asm/budget.json': JSON.stringify({
      schemaVersion: 1,
      kernels: [],
    }),
    'data/binary/budget.json': JSON.stringify({
      schemaVersion: 1,
      size: { targets: [] },
    }),
    'data/asm/proofs.generated.json': JSON.stringify({
      schemaVersion: 1,
      receipts: [],
    }),
    'data/cover/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxCoverageIgnores: 5,
      maxIgnoredFiles: 5,
      maxUnreasonedIgnores: 2,
      maxDuplicatedPortTests: 2,
    }),
    'src/main.mts':
      '/* c8 ignore next -- CLI guard only executed when invoked directly */\nexport const run = 1\n',
    'test/shared.test.mts': 'export const shared = true\n',
  })

  try {
    const suite = runCanonSuite(root)
    assert.equal(suite.ok, true)
    assert.equal(suite.pillars.length, 4)
    const formatted = formatCanonSuiteReport(suite)
    assert.ok(formatted.includes('Canon (PASS'))
    assert.ok(formatted.includes('Floor breaker!'))

    // Ratchet cover downward via commands.mts canon:cover
    const code = runTask('canon:cover', ['--ratchet'], root, {
      tasks: {},
      testPatterns: [],
      fuzzPatterns: [],
    })
    assert.equal(code, 0)
    const updatedCover = JSON.parse(
      readFileSync(join(root, 'data/cover/budget.json'), 'utf8'),
    ) as { maxCoverageIgnores: number; maxIgnoredFiles: number }
    assert.equal(updatedCover.maxCoverageIgnores, 1)
    assert.equal(updatedCover.maxIgnoredFiles, 1)

    // Full canon + --only + --json
    assert.equal(
      runTask('canon', ['--only=dry,perf,cover', '--json'], root, {
        tasks: {},
        testPatterns: [],
        fuzzPatterns: [],
      }),
      0,
    )
    assert.equal(runCanonCheck(root, ['--only=dry']), 0)
    assert.equal(
      parseCanonCheckArgs(['--verbose', '--ratchet', '--json']).verbose,
      true,
    )
    assert.throws(() => parseCanonCheckArgs(['--only=bogus']), /Invalid --only/)
    assert.throws(() => parseCanonCheckArgs(['--wat']), /Unknown option/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon covers parity matrices, dry command execution, perf failures, cover edge cases, and disabled pillars', () => {
  assert.deepEqual(extractReasonFileRefs('verified by test/unit/a.test.mts'), [
    'test/unit/a.test.mts',
  ])

  const root = makeRepo({
    '.config/canon.json': JSON.stringify({
      schemaVersion: 1,
      pillars: {
        dry: {
          command: [
            process.execPath,
            '-e',
            'console.log("Canon Audit (3 file(s))"); console.log("Floor breaker! Lower budget.")',
          ],
        },
        parity: {
          budgetPath: 'data/parity/budget.json',
          matrixDir: '.pulk/canon',
        },
        perf: {
          baselinesPath: 'data/perf/baselines.json',
          asmBudgetPath: 'data/asm/budget.json',
          binaryBudgetPath: 'data/binary/budget.json',
          proofsPath: 'data/asm/proofs.generated.json',
          deoptConfigPath: '.config/deopt.json',
          commands: [
            [process.execPath, '-e', 'process.exit(0)'],
            [
              process.execPath,
              '-e',
              'console.error("perf boom"); process.exit(1)',
            ],
          ],
        },
        cover: {
          budgetPath: 'data/cover/budget.json',
          scanRoots: ['src', 'lang'],
          sharedTestFiles: ['test/missing.test.mts'],
          portTestRoots: ['lang/cpp', 'lang/ts'],
        },
      },
    }),
    '.pulk/canon/modules.json': JSON.stringify({
      area: 'modules',
      rows: [
        {
          id: 'sample',
          name: 'Sample',
          description: 'Sample module.',
          category: 'core',
          matrix_files: ['sample.json'],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'implemented' },
            go: { status: 'implemented' },
            cpp: { status: 'implemented' },
          },
        },
      ],
    }),
    '.pulk/canon/sample.json': JSON.stringify({
      area: 'sample',
      rows: [
        {
          id: 'row-ok',
          name: 'Row OK',
          description: 'Row with valid cited file.',
          category: 'core',
          assertions: [],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'implemented' },
            cpp: { status: 'implemented' },
            go: { status: 'opt-out', reason: 'checked in test/real.test.mts' },
          },
        },
        {
          id: 'row-broken-cite',
          name: 'Row broken citation',
          description: 'Row citing missing file.',
          category: 'core',
          assertions: [],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'implemented' },
            cpp: { status: 'implemented' },
            go: {
              status: 'opt-out',
              reason: 'see test/missing-cite.test.mts',
            },
          },
        },
      ],
    }),
    'test/real.test.mts': 'export const ok = true\n',
    'data/parity/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxOptOuts: 1,
    }),
    'data/perf/baselines.json': '{ invalid json',
    'data/asm/budget.json': JSON.stringify({ schemaVersion: 2 }),
    'data/binary/budget.json': JSON.stringify({ schemaVersion: 1 }),
    'data/asm/proofs.generated.json': JSON.stringify({ schemaVersion: 1 }),
    '.config/deopt.json': 'null',
    'src/escape.cpp': [
      'const char* s = "escaped \\" // LCOV_EXCL_LINE";',
      'int x = 1; // GCOVR_EXCL_START -- cold guard',
      'int y = 2; // GCOVR_EXCL_STOP',
      'int z = 3; // LCOV_EXCL_LINE -- unreachable',
    ].join('\n'),
    'lang/cpp/parser_test.cpp': 'void test_parse_expr() {}\n',
    'lang/ts/parser.test.ts': 'test("parse expr", () => {})\n',
    'data/cover/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxCoverageIgnores: 0,
      maxIgnoredFiles: 0,
      maxUnreasonedIgnores: 0,
      maxDuplicatedPortTests: 0,
    }),
  })

  try {
    const suite = runCanonSuite(root)
    assert.equal(suite.ok, false)
    const byPillar = Object.fromEntries(suite.pillars.map(p => [p.pillar, p]))
    assert.equal(byPillar.dry!.ok, true)
    assert.ok(byPillar.dry!.floorBreakerHint?.includes('Floor breaker!'))
    assert.equal(byPillar.parity!.ok, false)
    assert.ok(byPillar.parity!.errors.some(e => e.includes('broken-citation')))
    assert.ok(byPillar.parity!.errors.some(e => e.includes('parity-budget')))
    assert.equal(byPillar.perf!.ok, false)
    assert.ok(byPillar.perf!.errors.length >= 5)
    assert.equal(byPillar.cover!.ok, false)
    assert.ok(
      byPillar.cover!.errors.some(e => e.includes('[missing-shared-test]')),
    )
    assert.ok(formatCanonSuiteReport(suite).includes('Canon (FAIL'))

    // Fix parity broken citation and raise budget above optOuts to trigger floor-breaker + ratchet
    writeFileSync(
      join(root, 'test/missing-cite.test.mts'),
      'export const ok = true\n',
    )
    writeFileSync(
      join(root, 'data/parity/budget.json'),
      JSON.stringify({ schemaVersion: 1, maxOptOuts: 5 }),
    )
    const parityBefore = runCanonSuite(root, { pillars: ['parity'] })
    assert.equal(parityBefore.ok, true)
    assert.ok(
      parityBefore.pillars[0]!.floorBreakerHint?.includes('Floor breaker!'),
    )
    assert.equal(runCanonCheck(root, ['--only=parity', '--ratchet']), 0)
    const ratchetedParity = JSON.parse(
      readFileSync(join(root, 'data/parity/budget.json'), 'utf8'),
    ) as { maxOptOuts: number }
    assert.equal(ratchetedParity.maxOptOuts, 2)

    // Failing dry command + invalid dry budget JSON + disabled pillars
    writeFileSync(
      join(root, '.config/canon.json'),
      JSON.stringify({
        schemaVersion: 1,
        pillars: {
          dry: { command: [process.execPath, '-e', 'process.exit(1)'] },
          parity: { enabled: false },
          perf: { enabled: false },
          cover: { enabled: false },
        },
      }),
    )
    const dryFail = runCanonSuite(root)
    assert.equal(dryFail.ok, false)
    assert.equal(dryFail.pillars.length, 1)

    // Invalid dry budget file (no command)
    writeFileSync(
      join(root, '.config/canon.json'),
      JSON.stringify({
        schemaVersion: 1,
        pillars: {
          dry: { budgetPath: 'data/dry/budget.json' },
          parity: { enabled: false },
          perf: { enabled: false },
          cover: { enabled: false },
        },
      }),
    )
    mkdirSync(join(root, 'data/dry'), { recursive: true })
    writeFileSync(join(root, 'data/dry/budget.json'), '{ bad json')
    assert.equal(runCanonSuite(root, { pillars: ['dry'] }).ok, false)

    // Missing .config/canon.json falls back cleanly
    rmSync(join(root, '.config/canon.json'))
    const noCfg = runCanonSuite(root, { pillars: ['perf'] })
    assert.equal(noCfg.pillars.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon hits 100% of remaining edge cases in cover.mts and run.mts', () => {
  const root = makeRepo({
    'src/clean.mts': 'export const ok = 1\n',
    'src/skip.generated.mts': '/* c8 ignore next */\nexport const g = 1\n',
    'src/readme.md': '# ignored non-code file\n',
    'src/node_modules/pkg/index.mts': '/* c8 ignore next */\n',
    'src/unterminated.mts':
      "const s = 'unterminated string\n// LCOV_EXCL_STOP\n",
    'lang/rs/short_test.rs': 'fn test_ok() {}\n',
    'lang/ts/helper.ts': 'export const notATest = 1\n',
    '.pulk/canon/bad.json': '{ invalid json',
    '.pulk/canon/extra.json': JSON.stringify({
      area: 'extra',
      rows: [
        { id: 'rejected-row', category: 'rejected' },
        { id: 'no-ports-row', category: 'core' },
      ],
    }),
    '.config/canon.json': JSON.stringify({
      schemaVersion: 1,
      pillars: {
        dry: { budgetPath: 'data/dry/budget.json' },
        parity: { matrixDir: '.pulk/canon' },
        perf: { commands: [[]] },
        cover: {
          scanRoots: ['src', 'src/clean.mts'],
          portTestRoots: ['lang/rs', 'lang/ts'],
        },
      },
    }),
  })

  try {
    // scanDuplicatedPortTests with < 2 port roots
    assert.deepEqual(scanDuplicatedPortTests(root, ['lang/rs']), [])

    // Full suite exercises: missing dry budget, canon invalid JSON + rejected + no-ports,
    // empty perf command + missing perf manifests, cover non-dir root + skipped dir + generated + non-code + clean file + unterminated string + orphan-stop + failed cover ratchet
    const suite = runCanonSuite(root, { ratchet: true })
    assert.equal(suite.ok, false)
    const byPillar = Object.fromEntries(suite.pillars.map(p => [p.pillar, p]))
    assert.equal(byPillar.dry!.ok, true)
    assert.ok(byPillar.dry!.summary.includes('skipped'))
    assert.equal(byPillar.parity!.ok, false)
    assert.equal(byPillar.perf!.ok, false)
    assert.equal(byPillar.cover!.ok, false)
    assert.ok(byPillar.cover!.errors.some(e => e.includes('[orphan-stop]')))
    assert.ok(byPillar.cover!.errors.some(e => e.includes('Cannot ratchet')))

    // Single-file .pulk/canon.json without .pulk/canon/ dir hits collectParityOptOuts missing-dir return
    rmSync(join(root, '.pulk/canon'), { recursive: true, force: true })
    writeFileSync(
      join(root, '.pulk/canon.json'),
      JSON.stringify({ area: 'single', rows: [] }),
    )
    const singleParity = runCanonSuite(root, { pillars: ['parity'] })
    assert.equal(singleParity.pillars.length, 1)

    // Direct CLI entrypoint guard helper (including default exitCode setter)
    const prevExitCode = process.exitCode
    const ran = runCanonCliIfMain(
      [
        process.execPath,
        join(process.cwd(), 'packages/check/canon/run.mts'),
        '--only=dry',
      ],
      root,
      new URL('../../../../packages/check/canon/run.mts', import.meta.url).href,
    )
    assert.equal(ran, true)
    assert.equal(process.exitCode, 0)
    assert.equal(
      runCanonCliIfMain(
        [
          process.execPath,
          join(process.cwd(), 'packages/check/canon/run.mts'),
          '--describe',
        ],
        root,
        new URL('../../../../packages/check/canon/run.mts', import.meta.url)
          .href,
      ),
      true,
    )
    assert.equal(
      runCanonCliIfMain(
        [
          process.execPath,
          join(process.cwd(), 'packages/check/canon/run.mts'),
          '--help',
        ],
        root,
        new URL('../../../../packages/check/canon/run.mts', import.meta.url)
          .href,
      ),
      true,
    )
    process.exitCode = prevExitCode
    assert.equal(runCanonCliIfMain([process.execPath], root), false)
    assert.equal(
      isMainModule(
        'file:///repo/dist/canon.generated.mjs',
        '/repo/dist/canon.generated.mjs',
      ),
      false,
    )
    assert.equal(
      isMainModule(
        'file:///repo/nonexistent-canon.mts',
        '/repo/nonexistent-canon.mts',
      ),
      true,
    )

    // In-process runMain covers --describe --json, --help --json, and fail-soft throws
    let recordedCode = -1
    assert.equal(
      runMain(
        () => 0,
        undefined,
        ['--describe', '--json'],
        code => {
          recordedCode = code
        },
      ),
      0,
    )
    assert.equal(recordedCode, 0)
    assert.equal(
      runMain(
        () => 0,
        undefined,
        ['--help', '--json'],
        code => {
          recordedCode = code
        },
      ),
      0,
    )
    assert.equal(
      runMain(
        () => {
          throw 'non-error-throw'
        },
        undefined,
        ['--json'],
        code => {
          recordedCode = code
        },
      ),
      1,
    )
    assert.equal(recordedCode, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon standalone consumer-repo CLI works across symlinks, --describe --json, and fail-soft errors', () => {
  const consumerRoot = makeRepo({
    'src/ok.mts': 'export const ok = 1\n',
    '.config/canon.json': JSON.stringify({
      schemaVersion: 1,
      pillars: {
        cover: { scanRoots: ['src'] },
      },
    }),
  })
  const repoScriptsDir = join(consumerRoot, '.pulk/scripts/repository')
  const canonDir = join(repoScriptsDir, 'canon')
  mkdirSync(canonDir, { recursive: true })
  copyFileSync(
    join(process.cwd(), 'packages/check/canon/parity.mts'),
    join(canonDir, 'parity.mts'),
  )
  copyFileSync(
    join(process.cwd(), 'packages/check/canon/cover.mts'),
    join(canonDir, 'cover.mts'),
  )
  copyFileSync(
    join(process.cwd(), 'packages/check/canon/run.mts'),
    join(canonDir, 'run.mts'),
  )
  const symlinkedEntry = join(consumerRoot, 'canon-link.mts')
  symlinkSync(join(canonDir, 'run.mts'), symlinkedEntry)

  try {
    const descJson = spawnSync(
      process.execPath,
      [symlinkedEntry, '--describe', '--json'],
      { cwd: consumerRoot, encoding: 'utf8' },
    )
    assert.equal(descJson.status, 0, descJson.stderr)
    const manifest = JSON.parse(descJson.stdout) as {
      describe: string
      json: string
      mutates: boolean
      intents: string[]
    }
    assert.equal(manifest.json, 'native')
    assert.equal(manifest.mutates, false)
    assert.ok(manifest.describe.includes('Canon'))
    assert.ok(manifest.intents.length > 0)

    const runJson = spawnSync(process.execPath, [symlinkedEntry, '--json'], {
      cwd: consumerRoot,
      encoding: 'utf8',
    })
    assert.equal(runJson.status, 0, runJson.stderr)
    const report = JSON.parse(runJson.stdout) as {
      ok: boolean
      pillars: unknown[]
    }
    assert.equal(report.ok, true)
    assert.equal(report.pillars.length, 4)

    const bogus = spawnSync(process.execPath, [symlinkedEntry, '--bogus'], {
      cwd: consumerRoot,
      encoding: 'utf8',
    })
    assert.equal(bogus.status, 1)
    assert.match(bogus.stderr, /Unknown option for canon: --bogus/)
    assert.doesNotMatch(bogus.stderr, /at parseCanonCheckArgs/)

    const bogusJson = spawnSync(
      process.execPath,
      [symlinkedEntry, '--bogus', '--json'],
      { cwd: consumerRoot, encoding: 'utf8' },
    )
    assert.equal(bogusJson.status, 1)
    const errPayload = JSON.parse(bogusJson.stdout) as {
      ok: boolean
      error: string
    }
    assert.equal(errPayload.ok, false)
    assert.match(errPayload.error, /Unknown option for canon: --bogus/)
  } finally {
    rmSync(consumerRoot, { recursive: true, force: true })
  }
})

test('canon-dry normalizes cross-language constants (go, cpp, blood, rattle, rust, js_ts), counts generated shared files, and preserves exact floor partition math', () => {
  assert.equal(classifyCanonDryLang('lang/go/lexer.go'), 'go')
  assert.equal(classifyCanonDryLang('lang/cpp/lexer.hpp'), 'cpp')
  assert.equal(classifyCanonDryLang('lang/blood/lexer.blood'), 'blood')
  assert.equal(classifyCanonDryLang('rattle/runtime.rt'), 'rattle')
  assert.equal(classifyCanonDryLang('lang/rs/lexer.rs'), 'rust')
  assert.equal(classifyCanonDryLang('src/lexer.mts'), 'js_ts')

  assert.equal(normalizeConstantName('kMaxTokenLen'), 'max_token_len')
  assert.equal(normalizeConstantName('MaxTokenLen'), 'max_token_len')
  assert.equal(normalizeConstantName('MAX_TOKEN_LEN'), 'max_token_len')
  assert.equal(normalizeConstantName('SCRIPT_META'), null)
  assert.equal(normalizeConstantName('ok'), null)

  assert.equal(normalizeConstantValue('32 << 20'), '#num:33554432')
  assert.equal(normalizeConstantValue('32 * 1024 * 1024'), '#num:33554432')
  assert.equal(normalizeConstantValue('0x200_0000usize'), '#num:33554432')
  assert.equal(normalizeConstantValue('0b0100u8'), '#num:4')
  assert.equal(normalizeConstantValue('0o10'), '#num:8')
  assert.equal(normalizeConstantValue('64 >> 2'), '#num:16')
  assert.equal(normalizeConstantValue('0.25f64'), '#num:0.25')
  assert.equal(normalizeConstantValue('b"OTTO"'), '#str:OTTO')
  assert.equal(normalizeConstantValue('1'), null)
  assert.equal(normalizeConstantValue('true'), null)
  assert.equal(normalizeConstantValue('iota'), null)
  assert.equal(normalizeConstantValue('`hello ${world}`'), null)
  assert.equal(normalizeConstantValue('""'), null)

  const root = makeRepo({
    'lang/go/tables.generated.go': 'const SharedWireVersion = 7\n',
    'lang/go/lexer.go': [
      'package lexer',
      'const MaxTokenLen = 32 << 20',
      'const (',
      '  TrivialZero = 0',
      '  IotaBase = iota',
      '  CharMaskIdent = 0x04',
      ')',
      '// canon: ignore-next(go-array-const) -- Go lacks const arrays; see lang/blood/lexer.blood',
      'var ByteClassTable = [4]uint8{',
      '  10, 20, 30, 40,',
      '}',
    ].join('\n'),
    'lang/cpp/lexer.hpp': [
      '#define CHAR_MASK_IDENT 4',
      'constexpr size_t kMaxTokenLen = 32 * 1024 * 1024;',
      '/* canon ignore start (cpp-table-floor) -- standalone header; see lang/blood/lexer.blood */',
      'constexpr uint8_t kByteClassTable[4] = {10, 20, 30, 40};',
      '/* canon ignore stop */',
    ].join('\n'),
    'lang/blood/lexer.blood': [
      'pub const MAX_TOKEN_LEN: usize = 0x200_0000;',
      'pub const CHAR_MASK_IDENT: u8 = 0b0100;',
      'pub const BYTE_CLASS_TABLE: [u8; 4] = [10, 20, 30, 40];',
      '#[cfg(test)]',
      'mod tests {',
      '  pub const MAX_TOKEN_LEN: usize = 0x200_0000;',
      '}',
    ].join('\n'),
    'lang/rs/lexer.rs': [
      'pub const MAX_TOKEN_LEN: usize = 33_554_432; // canon: ignore(rust-crate-floor) -- standalone crate; see lang/blood/lexer.blood',
      'pub static BYTE_CLASS_TABLE: [u8; 4] = [10, 20, 30, 40];',
      '#[cfg(test)]',
      'mod tests {',
      '  const CHAR_MASK_IDENT: u8 = 4;',
      '}',
    ].join('\n'),
    'lang/ts/lexer.mts': [
      'export const MAX_TOKEN_LEN =',
      '  33_554_432',
      'export const UNIQUE_TS_RATIO = 0.75',
    ].join('\n'),
    'lang/ts/vendor_copy/dup.mts': 'export const MAX_TOKEN_LEN = 33_554_432\n',
    'lang/blood/parse_test.blood': 'pub fn test_parse_ident_fast() {}\n',
    'lang/rs/parse_test.rs': 'fn test_parse_ident_fast() {}\n',
  })

  try {
    // Blood + Rust duplicated port test detection in cover.mts
    const portDups = scanDuplicatedPortTests(root, ['lang/blood', 'lang/rs'])
    assert.equal(portDups.length, 1)
    assert.equal(portDups[0]!.normalizedName, 'parse_ident_fast')

    const report = runCanonDryAudit(root, {
      portRoots: ['lang/go', 'lang/cpp', 'lang/blood', 'lang/rs', 'lang/ts'],
      excludePaths: ['lang/ts/vendor_copy'],
    })
    assert.equal(report.ok, true, JSON.stringify(report.issues))
    assert.equal(report.generatedFiles, 1)
    assert.equal(report.floor.generatedConstants, 1)

    // Language order follows go -> cpp -> blood -> rust -> js_ts
    assert.deepEqual(
      report.floor.byLanguage.map(b => b.key),
      ['go', 'cpp', 'blood', 'rust', 'js_ts'],
    )

    // Exact partition invariant: unique + excusedDups + unexcusedDups === handAuthored
    assert.equal(
      report.floor.uniqueConstants +
        report.floor.excusedDuplicates +
        report.floor.unexcusedDuplicates,
      report.floor.handAuthoredConstants,
    )
    const langSum = report.floor.byLanguage.reduce(
      (acc, b) => acc + b.constants,
      0,
    )
    const scopeSum = report.floor.byScope.reduce(
      (acc, b) => acc + b.constants,
      0,
    )
    assert.equal(langSum, report.floor.handAuthoredConstants)
    assert.equal(scopeSum, report.floor.handAuthoredConstants)

    // BYTE_CLASS_TABLE has 4 occurrences: blood (canonical), rs (unexcused), go (excused), cpp (excused) => 2 excused, 1 unexcused
    const byteTableGroup = report.duplicateGroups.find(
      g => g.normalizedName === 'byte_class_table',
    )
    assert.ok(byteTableGroup)
    assert.equal(byteTableGroup.excusedDuplicates, 2)
    assert.equal(byteTableGroup.unexcusedDuplicates, 1)

    const breakdown = formatCanonDryFloorBreakdown(report).join('\n')
    assert.match(breakdown, /Floor breakdown:/)
    assert.match(breakdown, /By language: go=/)
    assert.match(breakdown, /Above floor: max_token_len/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon-dry validates excuse hygiene (unreasoned, orphan-stop, unclosed-start, empty-excuse, broken-citation, ignore-file, quoted literals) and budget ratchets', () => {
  // Empty repo boundary case: 0 files => 100% proximity without NaN
  const emptyRoot = makeRepo({})
  try {
    const emptyReport = runCanonDryAudit(emptyRoot, { scanRoots: ['src'] })
    assert.equal(emptyReport.ok, true)
    assert.equal(emptyReport.floor.handAuthoredConstants, 0)
    assert.equal(emptyReport.floor.floorProximityPct, 100)
    assert.equal(emptyReport.floor.overallSharedPct, 100)
  } finally {
    rmSync(emptyRoot, { recursive: true, force: true })
  }

  const root = makeRepo({
    'src/quoted.mts':
      'export const MSG = "// canon: ignore-stop and /* canon ignore start */"\n',
    'src/file_excused.mts': [
      '# canon: ignore-file(legacy-shim:SHIM_LIMIT) -- entire legacy shim frozen at floor',
      'export const SHIM_LIMIT = 9999',
    ].join('\n'),
    'src/bad_excuses.mts': [
      '// canon: ignore-stop',
      '// canon: ignore-next',
      'export const UNREASONED_CONST = 5000',
      '// canon: ignore-start(dead-block) -- empty block with no code inside',
      '// just a comment',
      '// canon: ignore-stop',
      '// canon: ignore-next(broken) -- cites missing src/ghost.mts file',
      'export const BROKEN_CITE_CONST = 6000',
      '// canon: ignore-start(unclosed) -- never closed before EOF',
      'export const UNCLOSED_CONST = 7000',
    ].join('\n'),
    'src/eof_next.mts':
      'export const OK_VAL = 1234\n// canon: ignore-next(eof) -- nothing after this directive\n',
    'data/dry/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxExcusedSymbols: 0,
      maxExcusedDirectives: 0,
      maxExcusedLines: 0,
      maxUnexcusedDuplicates: 0,
    }),
  })

  try {
    const quotedScan = scanDryExcusesInFile(
      'src/quoted.mts',
      readFileSync(join(root, 'src/quoted.mts'), 'utf8'),
      root,
    )
    assert.equal(quotedScan.excuses.length, 0)
    assert.equal(quotedScan.issues.length, 0)
    assert.equal(
      scanConstantsInFile(
        'src/quoted.mts',
        readFileSync(join(root, 'src/quoted.mts'), 'utf8'),
      ).length,
      1,
    )

    const fileScan = scanDryExcusesInFile(
      'src/file_excused.mts',
      readFileSync(join(root, 'src/file_excused.mts'), 'utf8'),
      root,
    )
    assert.equal(fileScan.excuses.length, 1)
    assert.equal(fileScan.excuses[0]!.scope, 'file')
    assert.ok(fileScan.excusedSymbolSet.has('SHIM_LIMIT'))

    const badReport = runCanonDryAudit(root, { scanRoots: ['src'] })
    assert.equal(badReport.ok, false)
    const issueKinds = new Set(badReport.issues.map(i => i.kind))
    assert.ok(issueKinds.has('orphan-stop'))
    assert.ok(issueKinds.has('unreasoned-excuse'))
    assert.ok(issueKinds.has('empty-excuse'))
    assert.ok(issueKinds.has('broken-citation'))
    assert.ok(issueKinds.has('unclosed-start'))
    assert.ok((badReport.budgetCheck?.violations.length ?? 0) >= 3)
    assert.equal(ratchetCanonDryBudget(root, badReport).ok, false)

    // Invalid schema detection
    writeFileSync(
      join(root, 'data/dry/budget.json'),
      JSON.stringify({ schemaVersion: 2 }),
    )
    const badSchema = runCanonDryAudit(root, { scanRoots: ['src'] })
    assert.equal(badSchema.ok, false)
    assert.ok(
      badSchema.budgetCheck?.violations.some(v =>
        v.includes('Invalid DRY budget schema'),
      ),
    )

    // Clean repo ratchets downward via canon:dry --ratchet and prints verbose breakdown
    rmSync(join(root, 'src/bad_excuses.mts'))
    rmSync(join(root, 'src/eof_next.mts'))
    mkdirSync(join(root, '.config'), { recursive: true })
    writeFileSync(
      join(root, '.config/canon.json'),
      JSON.stringify({
        schemaVersion: 1,
        pillars: {
          dry: {
            budgetPath: 'data/dry/budget.json',
            scanRoots: ['src'],
          },
        },
      }),
    )
    writeFileSync(
      join(root, 'data/dry/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxExcusedSymbols: 10,
        maxExcusedDirectives: 10,
        maxExcusedLines: 10,
        maxUnexcusedDuplicates: 5,
      }),
    )
    const suiteBefore = runCanonSuite(root, { pillars: ['dry'], verbose: true })
    assert.equal(suiteBefore.ok, true)
    assert.ok(
      suiteBefore.pillars[0]!.floorBreakerHint?.includes('Floor breaker!'),
    )
    assert.ok(
      formatCanonSuiteReport(suiteBefore, { verbose: true }).includes(
        'Floor breakdown:',
      ),
    )

    assert.equal(
      runTask('canon:dry', ['--ratchet', '--verbose'], root, {
        tasks: {},
        testPatterns: [],
        fuzzPatterns: [],
      }),
      0,
    )
    const ratcheted = JSON.parse(
      readFileSync(join(root, 'data/dry/budget.json'), 'utf8'),
    ) as {
      maxExcusedSymbols: number
      maxExcusedDirectives: number
      maxExcusedLines: number
      maxUnexcusedDuplicates: number
    }
    assert.equal(ratcheted.maxExcusedSymbols, 1)
    assert.equal(ratcheted.maxExcusedDirectives, 1)
    assert.equal(ratcheted.maxExcusedLines, 1)
    assert.equal(ratcheted.maxUnexcusedDuplicates, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('consumer repo with full canon/{run,dry,cover}.mts executes DRY floor audit and ratchets standalone', () => {
  const consumerRoot = makeRepo({
    'src/primary.mts': 'export const SHARED_MAGIC = 4096\n',
    'src/secondary.mts': [
      '// canon: ignore-next(self-contained) -- standalone entrypoint; see src/primary.mts',
      'export const SHARED_MAGIC = 4096',
    ].join('\n'),
    '.config/canon.json': JSON.stringify({
      schemaVersion: 1,
      pillars: {
        dry: {
          budgetPath: 'data/dry/budget.json',
          scanRoots: ['src'],
        },
      },
    }),
  })
  const repoScriptsDir = join(consumerRoot, '.pulk/scripts/repository')
  const canonDir = join(repoScriptsDir, 'canon')
  mkdirSync(canonDir, { recursive: true })
  copyFileSync(
    join(process.cwd(), 'packages/check/canon/parity.mts'),
    join(canonDir, 'parity.mts'),
  )
  copyFileSync(
    join(process.cwd(), 'packages/check/canon/cover.mts'),
    join(canonDir, 'cover.mts'),
  )
  copyFileSync(
    join(process.cwd(), 'packages/check/canon/dry.mts'),
    join(canonDir, 'dry.mts'),
  )
  copyFileSync(
    join(process.cwd(), 'packages/check/canon/run.mts'),
    join(canonDir, 'run.mts'),
  )

  try {
    const res = spawnSync(
      process.execPath,
      [join(canonDir, 'run.mts'), '--only=dry', '--ratchet', '--json'],
      { cwd: consumerRoot, encoding: 'utf8' },
    )
    assert.equal(res.status, 0, res.stderr)
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean
      pillars: Array<{ details?: { floor?: { floorProximityPct?: number } } }>
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.pillars[0]?.details?.floor?.floorProximityPct, 100)
    const writtenBudget = JSON.parse(
      readFileSync(join(consumerRoot, 'data/dry/budget.json'), 'utf8'),
    ) as {
      maxExcusedDirectives: number
      maxUnexcusedDuplicates: number
    }
    assert.equal(writtenBudget.maxExcusedDirectives, 1)
    assert.equal(writtenBudget.maxUnexcusedDuplicates, 0)
  } finally {
    rmSync(consumerRoot, { recursive: true, force: true })
  }
})

test('canon-dry handles 256-entry multi-line tables, C++14 digit separators, Go var blocks/slices/local consts, generated-vs-hand duplicates, per-file symbol counts, and explicit excuse state machine transitions', () => {
  const byteEntries = Array.from({ length: 256 }, (_, idx) =>
    String((idx % 200) + 10),
  )
  const root = makeRepo({
    'lang/go/wire.generated.go': 'const SharedWireVersion = 77\n',
    'lang/go/tables.go': [
      'package tables',
      'func helper() {',
      '\tconst LocalOnlyBuf = 8192',
      '\tconst (',
      '\t\tLocalBlockConst = 16384',
      '\t)',
      '}',
      'var (',
      '\tKnownHosts = []string{"[::1]", "{id}"}',
      ')',
      '// canon: ignore-next(go-table-floor) -- Go lacks const arrays; see lang/blood/tables.blood',
      'var AsciiClassTable = [256]uint8{',
      ...byteEntries.map(v => `\t${v},`),
      '}',
    ].join('\n'),
    'lang/cpp/tables.hpp': [
      '#define CPP_MACRO_LIMIT 65536',
      "constexpr size_t MaxTokenBytes = 33'554'432; // C++14 digit separator",
      "constexpr double RatioFloor = 1'234.5; // C++14 float separator",
      '/* canon ignore next (cpp-table-floor) -- standalone header; see lang/blood/tables.blood */',
      'constexpr std::array<uint8_t, 256> AsciiClassTable = {{',
      ...byteEntries.map(v => `  ${v},`),
      '}};',
    ].join('\n'),
    'lang/blood/tables.blood': [
      'pub const MAX_TOKEN_BYTES: usize = 0x0200_0000;',
      'pub const CPP_MACRO_LIMIT: usize = 65_536;',
      'pub const ASCII_CLASS_TABLE: [u8; 256] = [',
      ...byteEntries.map(v => `    ${v},`),
      '];',
      '#[cfg(test)]',
      'mod tests {',
      'pub const LOCAL_ONLY_BUF: usize = 8192;',
      '}',
    ].join('\n'),
    'lang/rs/tables.rs': [
      'pub const SHARED_WIRE_VERSION: usize = 77;',
      'pub const KNOWN_HOSTS: &[&str] = &["[::1]", "{id}"];',
      'pub const BYTE_TAG_PAIR: &[[u8; 4]] = &[*b"cmap", *b"OS/2"];',
      'pub const LIFETIME_MSG: &\'static str = "hello"; // canon: ignore(rust-lifetime) -- lifetime quote check',
      '#[cfg(test)]',
      'mod tests {',
      'pub const TEST_ONLY_SECRET: usize = 99999;',
      '}',
    ].join('\n'),
    'lang/ts/tables.mts': [
      'export const KNOWN_HOSTS = new Set<string>(["[::1]", "{id}"])',
      'export const FENCE_RE = /^\\s*(`{3,}|~{3,})/u',
      'export const QUANT_PATTERNS = [/^foo{1,3}$/u, /^bar[a-z/]+$/u]',
      '// canon: ignore-next(ts-dup-one) -- first excused copy; see lang/cpp/tables.hpp',
      'export const MAX_TOKEN_BYTES =',
      '  33_554_432',
    ].join('\n'),
    'lang/ts/extra.mts': [
      '// canon: ignore-next(ts-dup-two) -- second excused copy in distinct file; see lang/cpp/tables.hpp',
      'export const MAX_TOKEN_BYTES = 33_554_432',
    ].join('\n'),
  })

  try {
    const report = runCanonDryAudit(root, {
      portRoots: ['lang/go', 'lang/cpp', 'lang/blood', 'lang/rs', 'lang/ts'],
    })

    // 1. 256-entry multi-line table normalized identically across Go, C++, and Blood!
    const asciiGroup = report.duplicateGroups.find(
      g => g.normalizedName === 'ascii_class_table',
    )
    assert.ok(asciiGroup)
    assert.equal(asciiGroup.occurrences.length, 3)
    assert.equal(asciiGroup.excusedDuplicates, 2)
    assert.equal(asciiGroup.unexcusedDuplicates, 0)

    // 2. Strings containing `]`/`}` + generic `new Set<string>(...)` normalized across Go, Rust, and TS!
    const hostsGroup = report.duplicateGroups.find(
      g => g.normalizedName === 'known_hosts',
    )
    assert.ok(hostsGroup)
    assert.equal(hostsGroup.occurrences.length, 3)

    // 3. C++ `#define` + C++14 `33'554'432` + PascalCase `constexpr` matched Blood!
    const macroGroup = report.duplicateGroups.find(
      g => g.normalizedName === 'cpp_macro_limit',
    )
    assert.ok(macroGroup)
    assert.equal(macroGroup.occurrences.length, 2)

    // 4. Go function-local `LocalOnlyBuf` AND Blood/Rust `#[cfg(test)]` constants were NOT scanned!
    assert.equal(
      report.duplicateGroups.find(g => g.normalizedName === 'local_only_buf'),
      undefined,
    )

    // 5. Hand-authored `SHARED_WIRE_VERSION = 77` in Rust duplicating `wire.generated.go` IS caught as unexcused duplicate!
    const genDup = report.duplicateGroups.find(
      g => g.normalizedName === 'shared_wire_version',
    )
    assert.ok(genDup)
    assert.equal(genDup.occurrences.length, 1)
    assert.equal(genDup.unexcusedDuplicates, 1)

    // 6. Excusing `MAX_TOKEN_BYTES` in TWO files counts 2 distinct file:symbol entries (plus go, cpp, rust = 5 total)
    assert.equal(report.excusedSymbols, 5)
    assert.equal(
      report.floor.uniqueConstants +
        report.floor.excusedDuplicates +
        report.floor.unexcusedDuplicates,
      report.floor.handAuthoredConstants,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  // Explicit excuse state machine transitions: nested-start, redundant-excuse, empty ignore-line/file, unused-excuse
  const machineRoot = makeRepo({
    'src/nested.mts': [
      '// canon: ignore-start(outer) -- outer excuse block reason',
      '// canon: ignore-start(inner) -- nested start should fail',
      '// canon: ignore-next(inner-next) -- redundant inside open block',
      'export const BLOCK_CONST = 4096',
      '// canon: ignore-stop',
    ].join('\n'),
    'src/file_overlap.mts': [
      '// canon: ignore-next(early) -- earlier directive before ignore-file',
      'export const FIRST_CONST = 2048',
      '// canon: ignore-file(whole) -- overlaps earlier directive',
      '// canon: ignore-next(after-file) -- redundant after ignore-file',
      '// canon: ignore-stop',
    ].join('\n'),
    'src/empty_file.mts':
      '// canon: ignore-file(empty) -- file has zero code lines\n',
    'src/empty_line.mts':
      '// canon: ignore-line(empty) -- standalone comment has no code on same line\n',
    'src/unused_fn.mts': [
      '// canon: ignore-next(stale) -- sits above a function instead of a constant',
      'export function runParser(): number {',
      '  return 42',
      '}',
    ].join('\n'),
  })

  try {
    const machineReport = runCanonDryAudit(machineRoot, { scanRoots: ['src'] })
    assert.equal(machineReport.ok, false)
    const kinds = new Set(machineReport.issues.map(i => i.kind))
    assert.ok(kinds.has('nested-start'))
    assert.ok(kinds.has('redundant-excuse'))
    assert.ok(kinds.has('empty-excuse'))
    assert.ok(kinds.has('unused-excuse'))

    // Failing --ratchet via runCanonSuite records ratchet failure message, and external dry --ratchet forwards ratchetArgs
    mkdirSync(join(machineRoot, '.config'), { recursive: true })
    writeFileSync(
      join(machineRoot, '.config/canon.json'),
      JSON.stringify({
        schemaVersion: 1,
        pillars: {
          dry: { scanRoots: ['src'] },
          parity: { enabled: false },
          perf: { enabled: false },
          cover: { enabled: false },
        },
      }),
    )
    const failedRatchet = runCanonSuite(machineRoot, { ratchet: true })
    assert.equal(failedRatchet.ok, false)
    assert.ok(
      failedRatchet.pillars[0]!.errors.some(e => e.includes('Cannot ratchet')),
    )

    writeFileSync(
      join(machineRoot, '.config/canon.json'),
      JSON.stringify({
        schemaVersion: 1,
        pillars: {
          dry: {
            command: [process.execPath, '-e', 'console.log(process.argv[1])'],
            ratchetArgs: ['--', '--tighten'],
          },
          parity: { enabled: false },
          perf: { enabled: false },
          cover: { enabled: false },
        },
      }),
    )
    assert.equal(runCanonSuite(machineRoot, { ratchet: true }).ok, true)

    // In-process fallback dry loader + budget checks when dry.mts is absent
    assert.equal(loadDryModule('file:///tmp/nonexistent-dir/run.mts'), null)
    assert.equal(
      runFallbackDryBudgetCheck(machineRoot, 'data/dry/budget.json').ok,
      true,
    )
    mkdirSync(join(machineRoot, 'data/dry'), { recursive: true })
    writeFileSync(
      join(machineRoot, 'data/dry/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxExcusedSymbols: 1,
        maxExcusedDirectives: 1,
        maxExcusedLines: 1,
      }),
    )
    assert.equal(
      runFallbackDryBudgetCheck(machineRoot, 'data/dry/budget.json').ok,
      true,
    )
    writeFileSync(
      join(machineRoot, 'data/dry/budget.json'),
      JSON.stringify({ schemaVersion: 2 }),
    )
    assert.equal(
      runFallbackDryBudgetCheck(machineRoot, 'data/dry/budget.json').ok,
      false,
    )
    writeFileSync(join(machineRoot, 'data/dry/budget.json'), '{ bad json')
    assert.equal(
      runFallbackDryBudgetCheck(machineRoot, 'data/dry/budget.json').ok,
      false,
    )
  } finally {
    rmSync(machineRoot, { recursive: true, force: true })
  }
})

test('canon-cover and canon-dry skip .gitignore-excluded files in Git checkouts', () => {
  const root = makeRepo({
    '.gitignore': '*\n!/.gitignore\n!src/\n!src/tracked.mts\n',
    'src/tracked.mts': 'export const SHARED_TOKEN = "tracked"\n',
    'src/ignored-private.mts': [
      '/* c8 ignore next */',
      'export const SHARED_TOKEN = "tracked"',
    ].join('\n'),
  })
  try {
    assert.equal(spawnSync('git', ['init', '--quiet', root]).status, 0)
    const cover = runCanonCoverAudit(root, { scanRoots: ['src'] })
    assert.equal(cover.scannedFiles, 1)
    assert.equal(cover.totalIgnores, 0)

    const dry = runCanonDryAudit(root, { scanRoots: ['src'] })
    assert.equal(dry.scannedFiles, 1)
    assert.equal(dry.floor.unexcusedDuplicates, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon-dry supports 6-language multi-worktree <lang>:<path> roots, pluggable rule isolation & stacking, placeholder/short/unknown-rule checks, stateful lexing, and brace-scoped test masking', () => {
  assert.equal(DEFAULT_DRY_MIN_REASON_LEN, 12)
  assert.deepEqual(parseCanonRootSpec('ts:/tmp/wt-ts'), {
    langFilter: 'js_ts',
    rootPath: '/tmp/wt-ts',
  })
  assert.deepEqual(parseCanonRootSpec('rt:/tmp/wt-rt'), {
    langFilter: 'rattle',
    rootPath: '/tmp/wt-rt',
  })
  assert.deepEqual(parseCanonRootSpec('rs:/tmp/wt-rs'), {
    langFilter: 'rust',
    rootPath: '/tmp/wt-rs',
  })
  assert.deepEqual(parseCanonRootSpec('src/core'), {
    langFilter: null,
    rootPath: 'src/core',
  })

  // Stateful lexer + brace-scoped test masking (nested comments, raw strings, lifetimes, Blood test blocks)
  const rustLines = [
    "pub fn odd_lifetime<'src>(s: &'src str) -> usize { s.len() } // 0x811c_9dc5",
    '/* outer /* inner */ 0x811c_9dc5 still comment */',
    'pub const BEFORE_TEST: usize = 4096;',
    '#[cfg(test)]',
    'mod tests {',
    '    fn t() {',
    '        let raw = r#"',
    '            // canon: ignore-stop',
    '            div { color: red;',
    '        "#;',
    '        pub const INSIDE_TEST: usize = 4096;',
    '    }',
    '}',
    'pub const AFTER_TEST: usize = 8192;',
  ]
  const rustLexed = lexCanonSourceLines(rustLines, 'rust')
  const rustMask = computeCanonProductionMask(rustLines, 'rust', rustLexed)
  assert.equal(rustMask[2], true)
  assert.equal(rustMask[10], false)
  assert.equal(rustMask[13], true)
  const rustConsts = scanConstantsInFile('rust/sample.rs', rustLines.join('\n'))
  assert.deepEqual(
    rustConsts.map(c => c.rawName),
    ['BEFORE_TEST', 'AFTER_TEST'],
  )

  const bloodLines = [
    'pub const PROD_HEAD: usize = 4096;',
    'test "quoted blood test block" {',
    '    pub const TEST_ONLY_A: usize = 4096;',
    '}',
    'test fn named_blood_test_fn() {',
    '    pub const TEST_ONLY_B: usize = 4096;',
    '}',
    'pub const PROD_TAIL: usize = 8192;',
  ]
  const bloodConsts = scanConstantsInFile(
    'blood/sample.blood',
    bloodLines.join('\n'),
  )
  assert.deepEqual(
    bloodConsts.map(c => c.rawName),
    ['PROD_HEAD', 'PROD_TAIL'],
  )

  // Multi-worktree <lang>:<path> + pluggable rules + stacking + non-leaking ignore-next + citations across rust/blood/rattle
  const wtRust = makeRepo({
    'rust/core.rs': [
      '// canon: ignore-next(sentinel-literal) -- local stack sentinel; verified in blood/tree.blood',
      '// canon: ignore-next(array-size-literal) -- local stack array capacity; verified in rattle/query.rt',
      '// ordinary explanatory comment must not consume ignore-next',
      '',
      'pub fn stack_pair() -> [u32; 4] { [0xffff_ffffu32; 4] }',
      '// canon: ignore-start(array-size-literal) -- outer rule-scoped block for array capacity',
      '// canon: ignore-start(sentinel-literal) -- nested distinct-rule block for sentinel literal',
      'pub fn nested_pair() -> [u32; 4] { [0xffff_ffffu32; 4] }',
      '// canon: ignore-stop(sentinel-literal)',
      '// canon: ignore-stop(array-size-literal)',
    ].join('\n'),
  })
  const wtBlood = makeRepo({
    'blood/tree.blood': [
      'pub struct Cache {',
      '    // canon: ignore-start(array-size-literal) -- Blood requires integer literals in [T; N] syntax',
      '    pub a: [u64; 32],',
      '    pub b: [u64; 32],',
      '    // canon: ignore-stop',
      '}',
    ].join('\n'),
  })
  const wtRattle = makeRepo({
    'rattle/query.rt': 'pub const RATTLE_ONLY: usize = 16384;\n',
  })
  const wtTs = makeRepo({
    'src/ops.mts': [
      '// canon: ignore-next(sentinel-literal) -- 32-bit shift mask on if header only',
      'if (globalThis !== undefined && 0xffffffff > 0) {',
      '  const ok = 1',
      '}',
    ].join('\n'),
  })

  const rules: CanonDryRule[] = [
    {
      id: 'sentinel-literal',
      name: 'Sentinel Literals',
      sharedCount: () => 9,
      matchLine: code => /\b0xffff_?ffff(?:u32)?\b/iu.exec(code)?.[0] ?? null,
    },
    {
      id: 'array-size-literal',
      name: 'Fixed Array Sizes',
      sites: ['rust', 'blood', 'rattle'],
      sharedCount: () => 6,
      matchLine: code =>
        /\[\s*(?:u64|u32)\s*;\s*(?:32|4)\s*\]/u.exec(code)?.[0] ?? null,
    },
  ]

  try {
    assert.deepEqual(
      extractCoverReasonRefs(
        'verified in rust/core.rs, blood/tree.blood, and rattle/query.rt',
      ),
      ['rust/core.rs', 'blood/tree.blood', 'rattle/query.rt'],
    )

    const cleanMulti = runCanonDryAudit(wtTs, {
      portRoots: [
        `ts:${wtTs}`,
        `rust:${wtRust}`,
        `blood:${wtBlood}`,
        `rattle:${wtRattle}`,
      ],
      rules,
    })
    assert.equal(cleanMulti.ok, true, JSON.stringify(cleanMulti.issues))
    assert.equal(cleanMulti.excusedDirectives, 6)
    assert.equal(cleanMulti.excusedRuleHits, 7)
    assert.equal(cleanMulti.unexcusedRuleHits, 0)
    assert.deepEqual(
      cleanMulti.floor.byLanguage.map(b => b.key),
      ['blood', 'rattle', 'rust', 'js_ts'],
    )

    // Verify ignore-next above `if (...) {` does NOT leak into the block body, plus placeholder/short/unknown-rule/mismatched-stop/duplicate-stack detection
    const leakAndIssuesRoot = makeRepo({
      'src/leak.mts': [
        '// canon: ignore-next(sentinel-literal) -- excuses only the if condition line, not body',
        'if (0xffffffff > 0) {',
        '  const leakedInsideBody = 0xffffffff',
        '}',
        '// canon: ignore-next(not-a-rule) -- unknown rule must fail validation',
        'const a = 1',
        '// canon: ignore-next(sentinel-literal) -- short',
        'const b = 0xffffffff',
        '// canon: ignore-next(sentinel-literal) -- todo replace placeholder reason later',
        'const c = 0xffffffff',
        '// canon: ignore-end(sentinel-literal) -- invalid scope name',
        '// canon: ignore-next(sentinel-literal) -- first stack on same line',
        '// canon: ignore-next(sentinel-literal) -- duplicate stack on same line',
        'const d = 0xffffffff',
        '// canon: ignore-start(sentinel-literal) -- opened sentinel block',
        'const e = 0xffffffff',
        '// canon: ignore-stop(array-size-literal)',
      ].join('\n'),
    })
    try {
      const badMulti = runCanonDryAudit(leakAndIssuesRoot, {
        scanRoots: ['src'],
        rules,
      })
      assert.equal(badMulti.ok, false)
      assert.equal(badMulti.unexcusedRuleHits, 2)
      const kinds = new Set(badMulti.issues.map(i => i.kind))
      assert.ok(kinds.has('unknown-rule'))
      assert.ok(kinds.has('unreasoned-excuse'))
      assert.ok(kinds.has('placeholder-reason'))
      assert.ok(kinds.has('redundant-excuse'))
      assert.ok(kinds.has('orphan-stop'))
      assert.ok(kinds.has('unclosed-start'))
    } finally {
      rmSync(leakAndIssuesRoot, { recursive: true, force: true })
    }
  } finally {
    rmSync(wtRust, { recursive: true, force: true })
    rmSync(wtBlood, { recursive: true, force: true })
    rmSync(wtRattle, { recursive: true, force: true })
    rmSync(wtTs, { recursive: true, force: true })
  }
})

test('canon-dry and canon-cover handle multi-line block-comment pragmas, C++ raw strings, generic lifetimes, non-leaking for/if-let/default-arg headers, malformed pragmas, and dual-mode rule isolation', () => {
  assert.ok(
    stripQuotedStringsOnLine(
      'let x: Cow<\'static, str> = "/* c8 ignore next */"; // real comment',
    ).includes('// real comment'),
  )

  const cppLines = [
    'const char* RAW = R"raw(',
    '  /* unclosed block comment inside C++11 raw string',
    '  // canon: ignore-stop',
    ')raw";',
    'constexpr size_t AFTER_CPP_RAW = 4096;',
  ]
  assert.equal(
    scanConstantsInFile('lang/cpp/raw.hpp', cppLines.join('\n')).length,
    1,
  )

  const sentinelRule: CanonDryRule = {
    id: 'sentinel-literal',
    name: 'Sentinel Literals',
    matchLine: code =>
      /\b0x(?:ffff_?ffff|7fff_?ffff)(?:u32)?\b/iu.exec(code)?.[0] ?? null,
  }

  const root = makeRepo({
    'src/primary.mts': 'export const SHARED_DUP = 0xffffffff\n',
    'src/secondary.mts': [
      '/*',
      ' * canon: ignore-next(sentinel-literal) -- multi-line block comment excuses inline rule only, not cross-file constant duplication',
      ' */',
      'export const SHARED_DUP = 0xffffffff',
      '// canon: ignore-next(sentinel-literal) -- for-loop initializer must not leak into loop body',
      'for (let i = 0; i < 0xffffffff; i += 1) {',
      '  const leakedInFor = 0x7fffffff',
      '}',
      '// canon: ignore-next(sentinel-literal) -- default param must not leak into function body',
      'export function run(limit = 0xffffffff) {',
      '  const leakedInFn = 0x7fffffff',
      '}',
    ].join('\n'),
    'rust/closures.rs': [
      'pub fn make() {',
      '    // canon: ignore-next(sentinel-literal) -- multi-line closure body covered',
      '    let f = |x: u32| {',
      '        x ^ 0xffffffffu32',
      '    };',
      '    let _ = f(1);',
      '    // canon: ignore-next(sentinel-literal) -- if-let header must not leak into body',
      '    if let Some(v) = Some(0xffffffffu32) {',
      '        let _leaked_if_let = 0x7fffffffu32;',
      '    }',
      '}',
    ].join('\n'),
    'src/malformed.mts': [
      '// canon: ignore-next(sentinel-literal -- missing closing paren in tag',
      'export const A = 1',
      '// canon: ignore_next(sentinel-literal) -- underscore scope typo',
      'export const B = 2',
      '// canon: ignore-next(sentinel-literal) -- first excuse via next',
      'export const C = 0xffffffff // canon: ignore-line(sentinel-literal) -- redundant same-line overlap',
    ].join('\n'),
  })

  try {
    const rustCov = scanCoverageIgnoresInFile(
      'rust/lifetime.rs',
      "pub fn msg<'a>(x: &'a str) -> Cow<'static, str> { 'outer: loop { break 'outer Cow::Borrowed(\"/* c8 ignore next */\"); } } // LCOV_EXCL_LINE -- verified fallback\n",
      root,
    )
    assert.equal(rustCov.ignores.length, 1)
    assert.equal(rustCov.ignores[0]!.kind, 'lcov-excl')

    const report = runCanonDryAudit(root, {
      scanRoots: ['src', 'rust'],
      rules: [sentinelRule],
    })
    assert.equal(report.ok, false)
    // SHARED_DUP constant duplication remains unexcused even though sentinel-literal on that line was excused!
    assert.equal(report.floor.unexcusedDuplicates, 1)
    assert.equal(report.floor.excusedDuplicates, 0)
    // Primary SHARED_DUP (1) + leakedInFor (1) + leakedInFn (1) + _leaked_if_let (1) = 4 unexcused rule hits;
    // Secondary SHARED_DUP (1) + for header (1) + fn header (1) + closure body (1) + if-let header (1) + C (1) = 6 excused rule hits.
    assert.equal(report.excusedRuleHits, 6)
    assert.equal(report.unexcusedRuleHits, 4)
    const malformedIssues = report.issues.filter(
      i => i.file === 'src/malformed.mts',
    )
    assert.deepEqual(
      malformedIssues.map(i => i.kind),
      ['unknown-rule', 'unknown-rule', 'redundant-excuse'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon-cover enforces and ratchets upward coverage-% floors (top-level + scoped Istanbul & native summaries) alongside downward debt ceilings', () => {
  assert.deepEqual(floorCoverageSummaryRatio(29, 100), {
    pct: 29,
    flooredPct: 29,
  })
  assert.deepEqual(floorCoverageSummaryRatio(0, 0), {
    pct: 100,
    flooredPct: 100,
  })
  assert.equal(parseCoverageSummaryTotals('{bad'), null)
  assert.equal(parseCoverageSummaryTotals('[]'), null)
  assert.equal(parseCoverageSummaryTotals('{"total":{}}'), null)
  assert.equal(
    parseCoverageSummaryTotals('{"total":{"lines":{"foo":1}}}'),
    null,
  )
  assert.equal(parseCoverageSummaryTotals('{"unknownField":123}'), null)
  assert.equal(
    parseCoverageSummaryTotals(
      JSON.stringify({ total: { lines: { pct: 91.25 } } }),
    )?.flooredLinePct,
    91.25,
  )
  assert.equal(
    parseCoverageSummaryTotals(
      JSON.stringify({ hitLines: 14_589, totalLines: 14_736 }),
    )?.flooredLinePct,
    99,
  )
  assert.equal(
    parseCoverageSummaryTotals(JSON.stringify({ coveragePercent: 99.12 }))
      ?.flooredLinePct,
    99.12,
  )

  const root = makeRepo({
    'src/cli.mts':
      '/* c8 ignore next -- entrypoint guard */\nexport const main = 1\n',
    '.config/canon.json': JSON.stringify({
      schemaVersion: 1,
      pillars: {
        compat: {
          command: [process.execPath, '-e', 'process.exit(0)'],
          syncCommand: [process.execPath, '-e', 'process.exit(0)'],
        },
        cover: {
          budgetPath: 'data/cover/budget.json',
          scanRoots: ['src'],
          coverageSummaryPath: 'coverage/combined-summary.json',
          coverageSummaries: {
            scripts: 'test/coverage/scripts/coverage-summary.json',
            go: 'test/coverage/go/coverage-summary.json',
            absent: 'test/coverage/absent/coverage-summary.json',
          },
        },
      },
    }),
    'coverage/combined-summary.json': JSON.stringify({
      total: {
        lines: { covered: 95, total: 100 },
        branches: { covered: 90, total: 100 },
      },
    }),
    'test/coverage/scripts/coverage-summary.json': JSON.stringify({
      total: {
        lines: { covered: 13_242, total: 14_613, pct: 90.61 },
        branches: { covered: 8633, total: 10_024, pct: 86.12 },
      },
    }),
    'test/coverage/go/coverage-summary.json': JSON.stringify({
      coveragePercent: 15.15,
    }),
    'data/cover/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxCoverageIgnores: 3,
      maxIgnoredFiles: 2,
      maxUnreasonedIgnores: 0,
      maxDuplicatedPortTests: 0,
      minLinePct: 92,
      minBranchPct: 88,
      coverageFloors: {
        scripts: { minLinePct: 89, minBranchPct: 85 },
        go: { minLinePct: 14 },
        absent: { minLinePct: 99, minBranchPct: 95 },
      },
    }),
  })

  try {
    // 1. Detects upward Floor breaker! across top-level + scripts + go while preserving absent scope
    const before = runCanonSuite(root, { pillars: ['cover', 'compat'] })
    assert.equal(before.ok, true, JSON.stringify(before.pillars))
    assert.equal(before.pillars[1]!.pillar, 'compat')
    assert.equal(before.pillars[1]!.ok, true)
    assert.match(
      before.pillars[0]!.floorBreakerHint ?? '',
      /^Floor breaker! Coverage floor\(s\) exceeded/,
    )
    assert.match(before.pillars[0]!.summary, /coverageFloors=3\/4/)

    // 2. Ratchet via check:canon:cover alias updates ceilings downward AND floors upward, keeping absent untouched
    assert.equal(
      runTask('check:canon:cover', ['--ratchet'], root, {
        tasks: {},
        testPatterns: [],
        fuzzPatterns: [],
      }),
      0,
    )
    const ratcheted = JSON.parse(
      readFileSync(join(root, 'data/cover/budget.json'), 'utf8'),
    ) as {
      maxCoverageIgnores: number
      maxIgnoredFiles: number
      minLinePct: number
      minBranchPct: number
      coverageFloors: Record<
        string,
        { minLinePct: number; minBranchPct?: number }
      >
    }
    assert.equal(ratcheted.maxCoverageIgnores, 1)
    assert.equal(ratcheted.maxIgnoredFiles, 1)
    assert.equal(ratcheted.minLinePct, 95)
    assert.equal(ratcheted.minBranchPct, 90)
    assert.deepEqual(ratcheted.coverageFloors['scripts'], {
      minLinePct: 90.61,
      minBranchPct: 86.12,
    })
    assert.deepEqual(ratcheted.coverageFloors['go'], {
      minLinePct: 15.15,
    })
    assert.deepEqual(ratcheted.coverageFloors['absent'], {
      minLinePct: 99,
      minBranchPct: 95,
    })

    // 3. Re-running audit after ratchet has no floorBreakerHint
    const atFloor = runCanonSuite(root, {
      pillars: ['cover', 'compat'],
      sync: true,
    })
    assert.equal(atFloor.ok, true)
    assert.equal(atFloor.pillars[0]!.floorBreakerHint, undefined)
    assert.deepEqual(
      formatCanonCoverFloorAdvances(
        (atFloor.pillars[0]!.details?.['coverageFloors'] as never) ?? [],
      ),
      [],
    )

    // 4. Regressing below ratcheted floor, missing required summary, or corrupt summary fails canon:cover
    writeFileSync(
      join(root, 'test/coverage/scripts/coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { covered: 8900, total: 10_000 },
          branches: { covered: 8500, total: 10_000 },
        },
      }),
    )
    const regressed = runCanonCoverAudit(root, {
      scanRoots: ['src'],
      coverageSummaryPath: 'coverage/combined-summary.json',
      requireCoverageSummaries: true,
      coverageSummaries: {
        scripts: 'test/coverage/scripts/coverage-summary.json',
        go: 'test/coverage/go/coverage-summary.json',
        absent: 'test/coverage/absent/coverage-summary.json',
      },
    })
    assert.equal(regressed.ok, false)
    const violations = regressed.budgetCheck?.violations.join('\n') ?? ''
    assert.match(violations, /Coverage lines for "scripts" \(89\.00%\) dropped/)
    assert.match(
      violations,
      /Coverage branches for "scripts" \(85\.00%\) dropped/,
    )
    assert.match(violations, /Missing required coverage summary for "absent"/)

    // Corrupt summary + invalid floor config detection
    writeFileSync(join(root, 'coverage/combined-summary.json'), '{not-json')
    writeFileSync(
      join(root, 'data/cover/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxCoverageIgnores: 5,
        maxIgnoredFiles: 5,
        maxUnreasonedIgnores: 5,
        maxDuplicatedPortTests: 5,
        coverageFloors: { bad: { minLinePct: 120 } },
      }),
    )
    const badSummary = runCanonCoverAudit(root, {
      scanRoots: ['src'],
      coverageSummaryPath: 'coverage/combined-summary.json',
    })
    assert.equal(badSummary.ok, false)
    assert.ok(
      badSummary.budgetCheck?.violations.some(v =>
        v.includes('Invalid coverage summary'),
      ),
    )
    assert.ok(
      badSummary.budgetCheck?.violations.some(v =>
        v.includes('Invalid coverage floor configuration'),
      ),
    )

    // Invalid top-level minLinePct, non-object coverageFloors, non-object scope entry, default combined summary fallback, and compat skipped/failing branches
    writeFileSync(
      join(root, 'data/cover/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxCoverageIgnores: 5,
        maxIgnoredFiles: 5,
        maxUnreasonedIgnores: 5,
        maxDuplicatedPortTests: 5,
        minLinePct: 150,
        coverageFloors: ['not-an-object'],
      }),
    )
    const invalidRoot = runCanonCoverAudit(root, { scanRoots: ['src'] })
    assert.equal(invalidRoot.ok, false)
    assert.ok(
      invalidRoot.budgetCheck?.violations.some(v =>
        v.includes('Invalid coverageFloors object'),
      ),
    )

    writeFileSync(
      join(root, 'data/cover/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxCoverageIgnores: 5,
        maxIgnoredFiles: 5,
        maxUnreasonedIgnores: 5,
        maxDuplicatedPortTests: 5,
        minLinePct: 90,
        coverageFloors: { badEntry: 'nope' },
      }),
    )
    const defaultFallbackAudit = runCanonCoverAudit(root, {
      scanRoots: ['src'],
    })
    assert.equal(defaultFallbackAudit.ok, false)
    assert.ok(
      defaultFallbackAudit.budgetCheck?.violations.some(v =>
        v.includes('#badEntry'),
      ),
    )

    // Compat skipped (no command) and compat failing command
    writeFileSync(
      join(root, '.config/canon.json'),
      JSON.stringify({
        schemaVersion: 1,
        pillars: { compat: {} },
      }),
    )
    const compatSkipped = runCanonSuite(root, { pillars: ['compat'] })
    assert.equal(compatSkipped.ok, true)
    assert.match(compatSkipped.pillars[0]!.summary, /skipped/)

    writeFileSync(
      join(root, '.config/canon.json'),
      JSON.stringify({
        schemaVersion: 1,
        pillars: {
          compat: {
            command: [
              process.execPath,
              '-e',
              'console.error("compat drift"); process.exit(1)',
            ],
          },
        },
      }),
    )
    const compatFailed = runCanonSuite(root, { pillars: ['compat'] })
    assert.equal(compatFailed.ok, false)
    assert.match(compatFailed.pillars[0]!.errors[0] ?? '', /compat drift/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon-cover rejects zero-line summaries, avoids locking minBranchPct=100 on branchless scopes, and enforces requireCoverageSummaries without budget.json', () => {
  assert.equal(
    parseCoverageSummaryTotals(
      JSON.stringify({
        total: {
          lines: { covered: 0, total: 0 },
          branches: { covered: 0, total: 0 },
        },
      }),
    ),
    null,
  )
  assert.equal(
    parseCoverageSummaryTotals(JSON.stringify({ hitLines: 0, totalLines: 0 })),
    null,
  )
  assert.equal(
    parseCoverageSummaryTotals(JSON.stringify({ coveragePercent: 19.99 }))
      ?.flooredLinePct,
    19.99,
  )
  assert.equal(
    parseCoverageSummaryTotals(
      JSON.stringify({ coveragePercent: 90.62 - 1e-13 }),
    )?.flooredLinePct,
    90.61,
  )

  const root = makeRepo({
    'src/index.mts': 'export const x = 1\n',
  })
  try {
    const missingBudgetReqFail = runCanonCoverAudit(root, {
      scanRoots: ['src'],
      requireCoverageSummaries: true,
      coverageSummaries: {
        missingScope: 'test/coverage/does-not-exist/coverage-summary.json',
      },
    })
    assert.equal(missingBudgetReqFail.ok, false)
    assert.match(
      missingBudgetReqFail.budgetCheck!.violations[0]!,
      /Missing required coverage summary for "missingScope"/,
    )

    mkdirSync(join(root, 'test/coverage/branchless'), { recursive: true })
    writeFileSync(
      join(root, 'test/coverage/branchless/coverage-summary.json'),
      JSON.stringify({
        total: {
          lines: { covered: 95, total: 100 },
          branches: { covered: 0, total: 0 },
        },
      }),
    )
    const bootstrapAudit = runCanonCoverAudit(root, {
      scanRoots: ['src'],
      requireCoverageSummaries: true,
      coverageSummaries: {
        branchless: 'test/coverage/branchless/coverage-summary.json',
      },
    })
    assert.equal(bootstrapAudit.ok, true)
    assert.equal(bootstrapAudit.budgetCheck?.canRatchet, true)
    assert.equal(ratchetCanonCoverBudget(root, bootstrapAudit).ok, true)
    const bootstrappedBudget = JSON.parse(
      readFileSync(join(root, 'data/cover/budget.json'), 'utf8'),
    ) as {
      coverageFloors: Record<
        string,
        { minLinePct: number; minBranchPct?: number }
      >
    }
    assert.deepEqual(bootstrappedBudget.coverageFloors['branchless'], {
      minLinePct: 95,
    })

    const unconfiguredPathFail = runCanonCoverAudit(root, {
      scanRoots: ['src'],
      requireCoverageSummaries: true,
    })
    assert.equal(unconfiguredPathFail.ok, false)
    assert.match(
      unconfiguredPathFail.budgetCheck!.violations[0]!,
      /unconfigured coverageSummaries path/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon:parity separates notApplicableCount from optOutCount and validates citations in not-applicable reasons', () => {
  const root = makeRepo({
    'test/real.test.mts': 'export const ok = true\n',
    '.config/canon.json': JSON.stringify({
      schemaVersion: 1,
      pillars: {
        parity: {
          matrixDir: '.pulk/canon',
          budgetPath: 'data/parity/budget.json',
        },
      },
    }),
    'data/parity/budget.json': JSON.stringify({
      schemaVersion: 1,
      maxOptOuts: 1,
    }),
    '.pulk/canon/modules.json': JSON.stringify({
      area: 'modules',
      port_capabilities: {
        rust: {
          targets: ['linux-x64'],
          hasWasm: true,
          hasGpu: true,
          hasWarmCli: true,
        },
        typescript: {
          targets: ['js-runtime'],
          hasWasm: false,
          hasGpu: false,
          hasWarmCli: false,
        },
      },
      rows: [
        {
          id: 'wasm',
          name: 'wasm',
          description: 'WASM distribution.',
          category: 'distribution',
          required: true,
          matrix_files: ['wasm.json'],
          ports: {
            rust: { status: 'implemented' },
            typescript: {
              status: 'not-applicable',
              reason: 'Platform N/A verified in test/real.test.mts',
            },
          },
        },
        {
          id: 'optional-extra',
          name: 'optional-extra',
          description: 'Optional module.',
          category: 'ui',
          matrix_files: ['wasm.json'],
          ports: {
            rust: { status: 'implemented' },
            typescript: {
              status: 'opt-out',
              reason: 'Pending parity tracked in test/real.test.mts',
            },
          },
        },
      ],
    }),
    '.pulk/canon/wasm.json': JSON.stringify({
      area: 'wasm',
      rows: [
        {
          id: 'target-wasm32',
          name: 'wasm32',
          description: 'WASM target.',
          category: 'build',
          assertions: [],
          ports: {
            rust: { status: 'implemented' },
            typescript: {
              status: 'not-applicable',
              reason: 'JS runtime does not emit wasm',
            },
          },
        },
      ],
    }),
  })

  try {
    const okSuite = runCanonSuite(root, { pillars: ['parity'] })
    assert.equal(okSuite.ok, true)
    assert.match(okSuite.pillars[0]!.summary, /optOuts=1, notApplicable=2/)
    assert.deepEqual(
      {
        optOutCount: okSuite.pillars[0]!.details?.optOutCount,
        notApplicableCount: okSuite.pillars[0]!.details?.notApplicableCount,
      },
      { optOutCount: 1, notApplicableCount: 2 },
    )

    // Broken citation inside a not-applicable reason must still fail parity
    writeFileSync(
      join(root, '.pulk/canon/wasm.json'),
      JSON.stringify({
        area: 'wasm',
        rows: [
          {
            id: 'target-wasm32',
            name: 'wasm32',
            description: 'WASM target.',
            category: 'build',
            assertions: [],
            ports: {
              rust: { status: 'implemented' },
              typescript: {
                status: 'not-applicable',
                reason: 'See test/does-not-exist.test.mts',
              },
            },
          },
        ],
      }),
    )
    const brokenSuite = runCanonSuite(root, { pillars: ['parity'] })
    assert.equal(brokenSuite.ok, false)
    assert.ok(
      brokenSuite.pillars[0]!.errors.some(
        e =>
          e.includes('[broken-citation]') &&
          e.includes('test/does-not-exist.test.mts'),
      ),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

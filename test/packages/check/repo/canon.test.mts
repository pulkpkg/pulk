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
  normalizeTestCaseName,
  ratchetCanonCoverBudget,
  runCanonCoverAudit,
  scanCoverageIgnoresInFile,
  scanDuplicatedPortTests,
} from '../../../../packages/check/repo/canon/cover.mts'
import {
  extractReasonFileRefs,
  formatCanonSuiteReport,
  isMainModule,
  parseCanonCheckArgs,
  runCanonCheck,
  runCanonCliIfMain,
  runCanonSuite,
  runMain,
} from '../../../../packages/check/repo/canon/run.mts'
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

    // Ratchet cover downward via commands.mts check:canon:cover
    const code = runTask('check:canon:cover', ['--ratchet'], root, {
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

    // Full check:canon + --only + --json
    assert.equal(
      runTask('check:canon', ['--only=dry,perf,cover', '--json'], root, {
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
          matrixDir: '.pulk/lockstep',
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
    '.pulk/lockstep/modules.json': JSON.stringify({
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
    '.pulk/lockstep/sample.json': JSON.stringify({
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
    '.pulk/lockstep/bad.json': '{ invalid json',
    '.pulk/lockstep/extra.json': JSON.stringify({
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
        parity: { matrixDir: '.pulk/lockstep' },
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

    // Full suite exercises: missing dry budget, lockstep invalid JSON + rejected + no-ports,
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

    // Single-file .pulk/lockstep.json without .pulk/lockstep/ dir hits collectParityOptOuts missing-dir return
    rmSync(join(root, '.pulk/lockstep'), { recursive: true, force: true })
    writeFileSync(
      join(root, '.pulk/lockstep.json'),
      JSON.stringify({ area: 'single', rows: [] }),
    )
    const singleParity = runCanonSuite(root, { pillars: ['parity'] })
    assert.equal(singleParity.pillars.length, 1)

    // Direct CLI entrypoint guard helper (including default exitCode setter)
    const prevExitCode = process.exitCode
    const ran = runCanonCliIfMain(
      [
        process.execPath,
        join(process.cwd(), 'packages/check/repo/canon/run.mts'),
        '--only=dry',
      ],
      root,
      new URL('../../../../packages/check/repo/canon/run.mts', import.meta.url)
        .href,
    )
    assert.equal(ran, true)
    assert.equal(process.exitCode, 0)
    assert.equal(
      runCanonCliIfMain(
        [
          process.execPath,
          join(process.cwd(), 'packages/check/repo/canon/run.mts'),
          '--describe',
        ],
        root,
        new URL(
          '../../../../packages/check/repo/canon/run.mts',
          import.meta.url,
        ).href,
      ),
      true,
    )
    assert.equal(
      runCanonCliIfMain(
        [
          process.execPath,
          join(process.cwd(), 'packages/check/repo/canon/run.mts'),
          '--help',
        ],
        root,
        new URL(
          '../../../../packages/check/repo/canon/run.mts',
          import.meta.url,
        ).href,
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
    join(process.cwd(), 'packages/check/repo/lockstep.mts'),
    join(repoScriptsDir, 'lockstep.mts'),
  )
  copyFileSync(
    join(process.cwd(), 'packages/check/repo/canon/cover.mts'),
    join(canonDir, 'cover.mts'),
  )
  copyFileSync(
    join(process.cwd(), 'packages/check/repo/canon/run.mts'),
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
    assert.match(bogus.stderr, /Unknown option for check:canon: --bogus/)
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
    assert.match(errPayload.error, /Unknown option for check:canon: --bogus/)
  } finally {
    rmSync(consumerRoot, { recursive: true, force: true })
  }
})

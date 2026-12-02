import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runTask } from '../../../../packages/check/repo/commands.mts'
import {
  collectCanonReportData,
  generateCanonReport,
  resolveCommandsScript,
  resolveReportAssetPath,
  runCanonReport,
} from '../../../../packages/check/canon/report.mts'

function makeMultiRepo(
  files: Record<string, unknown>,
  reportConfig?: unknown,
): string {
  const root = mkdtempSync(join(tmpdir(), 'pulk-canon-report-'))
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: '@demo/widget' }, null, 2),
    'utf8',
  )
  mkdirSync(join(root, '.pulk/canon'), { recursive: true })
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(
      join(root, '.pulk/canon', name),
      JSON.stringify(data, null, 2),
      'utf8',
    )
  }
  if (reportConfig !== undefined) {
    mkdirSync(join(root, '.config'), { recursive: true })
    writeFileSync(
      join(root, '.config/canon-report.json'),
      JSON.stringify(reportConfig, null, 2),
      'utf8',
    )
  }
  return root
}

test('generates interactive HTML report from .pulk/canon/*.json with OS-synced SVG theme toggle', () => {
  const root = makeMultiRepo(
    {
      'core.json': {
        area: 'core',
        rows: [
          {
            id: 'parse-fast',
            name: 'Fast Parse',
            description: 'Implemented in all ports.',
            category: 'core',
            ports: {
              rust: { status: 'implemented' },
              go: { status: 'implemented' },
            },
          },
          {
            id: 'extra-query',
            name: 'Extra Query',
            description: 'Planned parity feature.',
            category: 'feature',
            ports: {
              rust: { status: 'implemented' },
              go: { status: 'opt-out', reason: 'Planned for Stage 1' },
            },
          },
          {
            id: 'gpu-accel',
            name: 'GPU Accel',
            description: 'Hardware-specific opt-out.',
            category: 'feature',
            ports: {
              rust: { status: 'opt-out', reason: 'GPU optional' },
              go: { status: 'opt-out', reason: 'No GPU' },
            },
          },
          {
            id: 'bad-heuristic',
            name: 'Bad Heuristic',
            description: 'Measured regression.',
            category: 'rejected',
            ports: {
              rust: { status: 'opt-out', reason: 'Regressed 15%' },
              go: { status: 'opt-out', reason: 'Rejected' },
            },
          },
        ],
      },
    },
    {
      title: 'Widget Canon Parity Report',
      verifiedChips: ['Suite 100% pass'],
      portStages: {
        'core:extra-query': { stage: 'Stage 1', group: 'Query Engine' },
      },
      skipRules: [{ idPrefix: 'gpu-', group: 'Hardware Specific' }],
    },
  )

  try {
    const data = collectCanonReportData(root)
    assert.equal(data.repoName, 'widget')
    assert.equal(data.reportTitle, 'Widget Canon Parity Report')
    assert.deepEqual(data.totals, {
      all: 4,
      keep: 1,
      port: 1,
      skip: 1,
      rejected: 1,
    })

    const { outPath } = generateCanonReport(root)
    assert.equal(outPath, join(root, '.pulk/reports/canon.html'))
    const html = readFileSync(outPath, 'utf8')
    assert.match(html, /Widget Canon Parity Report/)
    assert.match(html, /Suite 100% pass/)
    assert.match(html, /prefers-color-scheme: dark/)
    assert.match(html, /pulk-canon-theme/)
    assert.match(html, /<svg class="icon-sun"/)
    assert.match(html, /<svg class="icon-moon"/)
    assert.match(html, /Copy My Scope Decisions/)
    assert.match(html, /Stage 1 · Query Engine/)
    assert.match(html, /Hardware Specific/)
    assert.match(html, /1 Blocked Guardrails · 0 Present in Code/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('supports single-file .pulk/canon.json and routes via commands.mts canon:report', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-canon-single-report-'))
  try {
    mkdirSync(join(root, '.pulk'), { recursive: true })
    writeFileSync(
      join(root, '.pulk/canon.json'),
      JSON.stringify({
        area: 'single',
        rows: [
          {
            id: 'alpha',
            name: 'Alpha',
            description: 'Done everywhere.',
            category: 'core',
            ports: {
              rust: { status: 'implemented' },
              ts: { status: 'implemented' },
            },
          },
        ],
      }),
      'utf8',
    )

    const exitCode = runTask(
      'canon:report',
      ['--out', 'docs/custom-report.html'],
      root,
      {
        tasks: {},
        testPatterns: [],
        fuzzPatterns: [],
      },
    )
    assert.equal(exitCode, 0)
    const html = readFileSync(join(root, 'docs/custom-report.html'), 'utf8')
    assert.match(html, /100\.0% active parity/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rejects unknown canon:report flags', () => {
  assert.throws(
    () => runCanonReport(process.cwd(), ['--bogus']),
    /Unknown canon:report option: --bogus/,
  )
})

test('resolves report-local assets under .pulk/reports/assets/ and blocks path traversal', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-report-assets-'))
  try {
    const reportDir = join(root, '.pulk/reports')
    mkdirSync(join(reportDir, 'assets/sub'), { recursive: true })
    writeFileSync(join(reportDir, 'assets/sub/icon.svg'), '<svg/>', 'utf8')
    writeFileSync(join(root, 'secret.txt'), 'nope', 'utf8')

    const found = resolveReportAssetPath(reportDir, '/assets/sub/icon.svg?v=1')
    assert.deepEqual(found, {
      filePath: join(reportDir, 'assets/sub/icon.svg'),
      contentType: 'image/svg+xml; charset=utf-8',
    })
    assert.equal(
      resolveReportAssetPath(reportDir, '/assets/../../secret.txt'),
      null,
    )
    assert.equal(resolveReportAssetPath(reportDir, '/assets/missing.png'), null)
    assert.equal(resolveReportAssetPath(reportDir, '/other/icon.svg'), null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('treats implemented + not-applicable rows as full parity, all-not-applicable rows as skip, and classifies warmCli capability opt-outs', () => {
  const root = makeMultiRepo({
    'modules.json': {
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
          name: 'WASM',
          description: 'WASM module.',
          category: 'distribution',
          ports: {
            rust: { status: 'implemented' },
            typescript: {
              status: 'not-applicable',
              reason: 'JS runtime ships natively.',
            },
          },
        },
        {
          id: 'all-na-row',
          name: 'All N/A Row',
          description: 'Zero implemented ports.',
          category: 'core',
          ports: {
            rust: { status: 'not-applicable', reason: 'N/A.' },
            typescript: { status: 'not-applicable', reason: 'N/A.' },
          },
        },
      ],
    },
    'cli.json': {
      area: 'cli',
      rows: [
        {
          id: 'flag-test262-server',
          name: 'Warm test262 server',
          description: 'Warm stdio server.',
          category: 'protocol',
          ports: {
            rust: { status: 'implemented' },
            typescript: {
              status: 'opt-out',
              reason: 'No warm CLI server needed in Node.',
            },
          },
        },
      ],
    },
  })

  try {
    const data = collectCanonReportData(root)
    assert.deepEqual(data.totals, {
      all: 3,
      keep: 1,
      port: 0,
      skip: 2,
      rejected: 0,
    })

    // With parityPorts set, implemented + not-applicable within parityPorts counts as keep
    // even when a non-parity port is opt-out, while all-not-applicable within parityPorts does not.
    const parityRoot = makeMultiRepo({
      'modules.json': {
        area: 'modules',
        rows: [
          {
            id: 'mixed-parity',
            name: 'Mixed Parity',
            description: 'Implemented + not-applicable in parityPorts.',
            category: 'distribution',
            ports: {
              rust: { status: 'implemented' },
              typescript: { status: 'not-applicable', reason: 'N/A in JS.' },
              experimental: { status: 'opt-out', reason: 'Not started.' },
            },
          },
          {
            id: 'all-na-parity',
            name: 'All N/A Parity',
            description: 'All not-applicable in parityPorts.',
            category: 'distribution',
            ports: {
              rust: { status: 'not-applicable', reason: 'N/A.' },
              typescript: { status: 'not-applicable', reason: 'N/A.' },
              experimental: { status: 'implemented' },
            },
          },
        ],
      },
    })
    try {
      const parityData = collectCanonReportData(parityRoot, {
        parityPorts: ['rust', 'typescript'],
      })
      assert.deepEqual(parityData.totals, {
        all: 2,
        keep: 1,
        port: 1,
        skip: 0,
        rejected: 0,
      })
    } finally {
      rmSync(parityRoot, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveCommandsScript handles consumer and pulk layouts, and --serve invokes portless with report:canon', () => {
  const root = makeMultiRepo({
    'core.json': {
      area: 'core',
      rows: [
        {
          id: 'alpha',
          name: 'Alpha',
          description: 'Done.',
          category: 'core',
          ports: { rust: { status: 'implemented' } },
        },
      ],
    },
  })
  try {
    const consumerCanonDir = join(root, '.pulk/scripts/repository/canon')
    mkdirSync(consumerCanonDir, { recursive: true })
    const consumerCmd = join(root, '.pulk/scripts/repository/commands.mts')
    writeFileSync(consumerCmd, '', 'utf8')
    assert.equal(resolveCommandsScript(consumerCanonDir), consumerCmd)

    const pulkCanonDir = join(root, 'packages/check/canon')
    mkdirSync(pulkCanonDir, { recursive: true })
    assert.equal(
      resolveCommandsScript(pulkCanonDir),
      join(root, 'packages/check/repo/commands.mts'),
    )

    const binDir = join(root, 'node_modules/.bin')
    mkdirSync(binDir, { recursive: true })
    const captureFile = join(root, '.pulk/reports/portless-args.txt')
    const stubBin = join(binDir, 'portless')
    writeFileSync(
      stubBin,
      `#!/bin/sh\nprintf '%s\\n' "$@" > "${captureFile}"\n`,
      'utf8',
    )
    chmodSync(stubBin, 0o755)

    const exitCode = runCanonReport(root, ['--serve', '--name', 'demo-canon'])
    assert.equal(exitCode, 0)
    const args = readFileSync(captureFile, 'utf8').trim().split('\n')
    assert.equal(args[0], 'demo-canon')
    assert.equal(args[1], process.execPath)
    assert.ok(args[2]?.endsWith('packages/check/repo/commands.mts'))
    assert.equal(args[3], 'report:canon')
    assert.equal(args[4], '--serve-direct')
    assert.equal(args[5], '--out')
    assert.equal(args[6], join(root, '.pulk/reports/canon.html'))

    // Defaults --serve slug to .pulk/config.json portless.app when --name is omitted.
    writeFileSync(
      join(root, '.pulk/config.json'),
      JSON.stringify(
        {
          schemaVersion: 2,
          snippets: [],
          contexts: [],
          portless: {
            app: 'xn--th8h',
            serveCommand: 'pnpm run serve:reports',
          },
        },
        null,
        2,
      ),
      'utf8',
    )
    const defaultServeCode = runCanonReport(root, ['--serve'])
    assert.equal(defaultServeCode, 0)
    const defaultArgs = readFileSync(captureFile, 'utf8').trim().split('\n')
    assert.equal(defaultArgs[0], 'xn--th8h')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

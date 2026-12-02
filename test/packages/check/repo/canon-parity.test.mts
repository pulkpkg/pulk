import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runTask } from '../../../../packages/check/repo/commands.mts'
import {
  runCanonParityCheck,
  validateCanonMatrices,
  validateCanonPorts,
} from '../../../../packages/check/canon/parity.mts'

function makeMultiRepo(files: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), 'pulk-canon-parity-'))
  mkdirSync(join(root, '.pulk/canon'), { recursive: true })
  for (const [name, data] of Object.entries(files)) {
    writeFileSync(
      join(root, '.pulk/canon', name),
      JSON.stringify(data, null, 2),
      'utf8',
    )
  }
  return root
}

function baseModules() {
  return {
    area: 'modules',
    port_capabilities: {
      rust: {
        targets: ['darwin-arm64', 'linux-x64'],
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
      go: {
        targets: ['darwin-arm64', 'linux-x64'],
        hasWasm: true,
        hasGpu: false,
        hasWarmCli: true,
      },
      cpp: {
        targets: ['darwin-arm64', 'linux-x64'],
        hasWasm: true,
        hasGpu: false,
        hasWarmCli: true,
      },
    },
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
  }
}

test('canon parity supports single-file .pulk/canon.json, canon:ports, and rejects legacy conformance/matrix/', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-canon-single-'))
  try {
    mkdirSync(join(root, '.pulk'), { recursive: true })
    writeFileSync(
      join(root, '.pulk/canon.json'),
      JSON.stringify({
        area: 'core',
        rows: [
          {
            id: 'basic-row',
            name: 'Basic row',
            description: 'Valid single-file Canon row.',
            category: 'core',
            assertions: [],
            ports: {
              rust: { status: 'implemented' },
              typescript: { status: 'implemented' },
              go: { status: 'implemented' },
              cpp: { status: 'implemented' },
            },
          },
        ],
      }),
    )
    const ok = validateCanonMatrices(root)
    assert.equal(ok.filesChecked, 1)
    assert.equal(ok.errors.length, 0)
    assert.equal(
      runTask('canon:parity', [], root, {
        tasks: {},
        testPatterns: [],
        fuzzPatterns: [],
      }),
      0,
    )
    assert.equal(
      runTask('canon:ports', [], root, {
        tasks: {},
        testPatterns: [],
        fuzzPatterns: [],
      }),
      0,
    )

    mkdirSync(join(root, 'conformance/matrix'), { recursive: true })
    const legacy = validateCanonMatrices(root)
    assert.ok(legacy.errors.some(e => e.file === 'conformance/matrix'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon parity enforces rejected exit code 2, bans speculative ideas, validates ports, and keeps .pulk/canon JSON-only', () => {
  const root = makeMultiRepo({
    'modules.json': baseModules(),
    'sample.json': {
      area: 'sample',
      rows: [
        {
          id: 'anti-pattern',
          name: 'Rejected pattern',
          description: 'Must stay opt-out.',
          category: 'rejected',
          assertions: [],
          ports: {
            rust: { status: 'opt-out', reason: 'Correctly clear.' },
            typescript: { status: 'opt-out', reason: 'Correctly clear.' },
            go: { status: 'implemented' },
            cpp: { status: 'opt-out', reason: 'Correctly clear.' },
          },
        },
        {
          id: 'unbuilt-idea',
          name: 'Speculative idea',
          description: 'Not implemented anywhere.',
          category: 'core',
          assertions: [],
          ports: {
            rust: { status: 'opt-out', reason: 'Not built.' },
            typescript: { status: 'opt-out', reason: 'Not built.' },
            go: { status: 'opt-out', reason: 'Not built.' },
            cpp: { status: 'opt-out', reason: 'Not built.' },
          },
        },
      ],
    },
  })
  try {
    writeFileSync(join(root, '.pulk/canon/README.md'), '# stray\n')
    const report = validateCanonMatrices(root)
    assert.equal(report.rejectedViolations.length, 1)
    assert.ok(report.errors.some(e => e.rowId === 'unbuilt-idea'))
    assert.ok(report.errors.some(e => e.file === '.pulk/canon/README.md'))
    assert.equal(runCanonParityCheck(root), 2)
    assert.equal(
      runTask('canon:parity', [], root, {
        tasks: {},
        testPatterns: [],
        fuzzPatterns: [],
      }),
      2,
    )
    const portsReport = validateCanonPorts(root)
    assert.equal(portsReport.hasCapabilities, true)
    assert.equal(portsReport.ok, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('canon parity separates not-applicable from opt-out and enforces capability-backed N/A rules', () => {
  const capabilities = {
    rust: {
      targets: ['linux-x64', 'wasm32'],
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
  }

  const validRoot = makeMultiRepo({
    'modules.json': {
      area: 'modules',
      port_capabilities: capabilities,
      rows: [
        {
          id: 'wasm',
          name: 'wasm',
          description: 'WASM distribution.',
          category: 'distribution',
          required: true,
          matrix_files: ['wasm.json'],
          ports: {
            rust: { status: 'implemented', path: 'lang/rs/crates/wasm' },
            typescript: {
              status: 'not-applicable',
              reason: 'JS runtime ships natively without WASM.',
            },
          },
        },
        {
          id: 'cli',
          name: 'cli',
          description: 'CLI surface.',
          category: 'ui',
          required: true,
          matrix_files: ['cli.json'],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'implemented' },
          },
        },
        {
          id: 'parallel',
          name: 'parallel',
          description: 'Parallel & GPU.',
          category: 'analysis',
          matrix_files: ['parallel.json'],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'implemented' },
          },
        },
      ],
    },
    'wasm.json': {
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
            typescript: { status: 'not-applicable', reason: 'No wasm.' },
          },
        },
      ],
    },
    'cli.json': {
      area: 'cli',
      rows: [
        {
          id: 'flag-test262-server',
          name: 'test262 server',
          description: 'Warm stdio server.',
          category: 'protocol',
          assertions: [],
          ports: {
            rust: { status: 'implemented' },
            typescript: {
              status: 'not-applicable',
              reason: 'Runs in-process in Node.js.',
            },
          },
        },
      ],
    },
    'parallel.json': {
      area: 'parallel',
      rows: [
        {
          id: 'gpu-byte-classification',
          name: 'GPU byte classification',
          description: 'GPU pipeline.',
          category: 'gpu-accel',
          assertions: [],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'not-applicable', reason: 'No GPU.' },
          },
        },
      ],
    },
  })

  const invalidRoot = makeMultiRepo({
    'modules.json': {
      area: 'modules',
      port_capabilities: capabilities,
      rows: [
        {
          id: 'wasm',
          name: 'wasm',
          description: 'WASM distribution.',
          category: 'distribution',
          required: true,
          matrix_files: ['wasm.json'],
          ports: {
            rust: { status: 'not-applicable', reason: 'Trying to skip.' },
            typescript: { status: 'not-applicable', reason: '   ' },
          },
        },
        {
          id: 'cli',
          name: 'cli',
          description: 'CLI surface.',
          category: 'ui',
          matrix_files: ['cli.json'],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'implemented' },
          },
        },
        {
          id: 'parallel',
          name: 'parallel',
          description: 'Parallel & GPU.',
          category: 'analysis',
          matrix_files: ['parallel.json'],
          ports: {
            rust: { status: 'implemented' },
            typescript: { status: 'implemented' },
          },
        },
      ],
    },
    'wasm.json': {
      area: 'wasm',
      rows: [
        {
          id: 'anti-pattern',
          name: 'Anti pattern',
          description: 'Rejected row.',
          category: 'rejected',
          assertions: [],
          ports: {
            rust: { status: 'opt-out', reason: 'Correctly clear.' },
            typescript: { status: 'not-applicable', reason: 'No wasm.' },
          },
        },
      ],
    },
    'cli.json': {
      area: 'cli',
      rows: [
        {
          id: 'flag-test262-server',
          name: 'test262 server',
          description: 'Warm stdio server.',
          category: 'protocol',
          assertions: [],
          ports: {
            rust: { status: 'not-applicable', reason: 'Dodging.' },
            typescript: { status: 'implemented' },
          },
        },
        {
          id: 'cmd-parse',
          name: 'parse subcommand',
          description: 'Non-capability-gated CLI command.',
          category: 'subcommand',
          assertions: [],
          ports: {
            rust: { status: 'implemented' },
            typescript: {
              status: 'not-applicable',
              reason: 'Trying to bypass maxOptOuts.',
            },
          },
        },
      ],
    },
    'parallel.json': {
      area: 'parallel',
      rows: [
        {
          id: 'gpu-byte-classification',
          name: 'GPU byte classification',
          description: 'GPU pipeline.',
          category: 'gpu-accel',
          assertions: [],
          ports: {
            rust: { status: 'not-applicable', reason: 'Dodging GPU.' },
            typescript: { status: 'not-applicable', reason: 'No GPU.' },
          },
        },
      ],
    },
  })

  try {
    const validReport = validateCanonMatrices(validRoot)
    assert.deepEqual(validReport.errors, [])
    assert.equal(validateCanonPorts(validRoot).ok, true)

    const invalidReport = validateCanonMatrices(invalidRoot)
    assert.deepEqual(invalidReport.rejectedViolations, [])
    const hasError = (
      list: typeof invalidReport.errors,
      kind: string,
      file: string,
      rowId: string,
      port?: string,
    ) =>
      list.some(
        e =>
          e.kind === kind &&
          e.file === file &&
          e.rowId === rowId &&
          (port === undefined || e.port === port),
      )

    assert.equal(
      hasError(invalidReport.errors, 'schema', 'modules.json', 'wasm', 'rust'),
      true,
    )
    assert.equal(
      hasError(
        invalidReport.errors,
        'schema',
        'modules.json',
        'wasm',
        'typescript',
      ),
      true,
    )
    assert.equal(
      hasError(
        invalidReport.errors,
        'schema',
        'wasm.json',
        'anti-pattern',
        'typescript',
      ),
      true,
    )
    assert.equal(
      hasError(
        invalidReport.errors,
        'schema',
        'cli.json',
        'flag-test262-server',
        'rust',
      ),
      true,
    )
    assert.equal(
      hasError(
        invalidReport.errors,
        'schema',
        'cli.json',
        'flag-test262-server',
        'typescript',
      ),
      true,
    )
    assert.equal(
      hasError(
        invalidReport.errors,
        'schema',
        'cli.json',
        'cmd-parse',
        'typescript',
      ),
      true,
    )
    assert.equal(
      hasError(
        invalidReport.errors,
        'schema',
        'parallel.json',
        'gpu-byte-classification',
        'rust',
      ),
      true,
    )
    assert.equal(
      hasError(
        validateCanonPorts(invalidRoot).errors,
        'schema',
        'cli.json',
        'cmd-parse',
        'typescript',
      ),
      true,
    )
  } finally {
    rmSync(validRoot, { recursive: true, force: true })
    rmSync(invalidRoot, { recursive: true, force: true })
  }
})

test('canon parity enforces 0 opt-outs on required core modules in modules.json', () => {
  const root = makeMultiRepo({
    'modules.json': {
      area: 'modules',
      rows: [
        {
          id: 'parser',
          name: 'parser',
          description: 'Core parser.',
          category: 'core',
          matrix_files: ['sample.json'],
          ports: {
            rust: { status: 'implemented' },
            zig: { status: 'opt-out', reason: 'Not implemented yet.' },
          },
        },
        {
          id: 'lexer',
          name: 'lexer',
          description: 'Core lexer.',
          category: 'core',
          matrix_files: ['sample.json'],
          ports: {
            rust: { status: 'implemented' },
            zig: { status: 'not-applicable', reason: 'Trying to dodge.' },
          },
        },
        {
          id: 'ids',
          name: 'ids',
          description: 'Required analysis module.',
          category: 'analysis',
          required: true,
          matrix_files: ['sample.json'],
          ports: {
            rust: { status: 'implemented' },
            zig: { status: 'opt-out', reason: 'Not implemented yet.' },
          },
        },
        {
          id: 'locs',
          name: 'locs',
          description: 'Required locs module.',
          category: 'analysis',
          required: true,
          matrix_files: ['sample.json'],
          ports: {
            rust: { status: 'implemented' },
            zig: { status: 'not-applicable', reason: 'No capability flag.' },
          },
        },
        {
          id: 'daemon',
          name: 'daemon',
          description: 'Optional UI daemon.',
          category: 'ui',
          required: 'invalid-bool',
          matrix_files: ['sample.json'],
          ports: {
            rust: { status: 'implemented' },
            zig: { status: 'opt-out', reason: 'Optional daemon.' },
          },
        },
      ],
    },
    'sample.json': {
      area: 'sample',
      rows: [
        {
          id: 'ok-row',
          name: 'OK',
          description: 'Sample.',
          category: 'core',
          assertions: [],
          ports: {
            rust: { status: 'implemented' },
            zig: { status: 'implemented' },
          },
        },
      ],
    },
  })

  try {
    const report = validateCanonMatrices(root)
    const hasError = (
      list: typeof report.errors,
      kind: string,
      rowId: string,
      port?: string,
    ) =>
      list.some(
        e =>
          e.kind === kind &&
          e.file === 'modules.json' &&
          e.rowId === rowId &&
          (port === undefined || e.port === port),
      )

    assert.equal(hasError(report.errors, 'coverage', 'parser', 'zig'), true)
    assert.equal(hasError(report.errors, 'coverage', 'lexer', 'zig'), true)
    assert.equal(hasError(report.errors, 'coverage', 'ids', 'zig'), true)
    assert.equal(hasError(report.errors, 'coverage', 'locs', 'zig'), true)
    assert.equal(hasError(report.errors, 'schema', 'daemon'), true)
    assert.deepEqual(
      report.errors.filter(e => e.rowId === 'daemon' && e.kind === 'coverage'),
      [],
    )

    const portsReport = validateCanonPorts(root)
    assert.equal(portsReport.ok, false)
    assert.equal(
      hasError(portsReport.errors, 'coverage', 'parser', 'zig'),
      true,
    )
    assert.equal(hasError(portsReport.errors, 'schema', 'daemon'), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

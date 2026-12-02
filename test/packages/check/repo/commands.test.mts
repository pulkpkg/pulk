import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  main,
  runTask,
  runCoverage,
  coveragePlan,
  discoverTests,
  packageManagerCommand,
} from '../../../../packages/check/repo/commands.mts'

const config = {
  tasks: {
    check: [
      ['pnpm', 'run', 'lint'],
      ['pnpm', 'run', 'test'],
    ],
    lint: [['pnpm', 'exec', 'oxlint', '.']],
  },
  testPatterns: ['test/**/*.test.mts'],
  fuzzPatterns: ['test/fuzz/**/*.test.mts'],
}

test('umbrella commands stop on failure and single commands forward arguments literally', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-commands-'))
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          check: 'node check.mts',
          lint: 'node lint.mts',
          test: 'node test.mts',
        },
      }),
    )
    const calls: string[][] = []
    const execute = (command: string[]) => {
      calls.push(command)
      return 2
    }
    assert.equal(runTask('check', [], root, config, execute), 2)
    assert.equal(calls.length, 1)
    assert.equal(
      runTask('lint', ['--fix', 'a file.mts'], '.', config, execute),
      2,
    )
    assert.deepEqual(calls[1]!.slice(-2), ['--fix', 'a file.mts'])
    assert.throws(
      () => runTask('check', ['--fix'], root, config, execute),
      /Unknown scope/,
    )
    assert.throws(
      () => runTask('missing', [], '.', config, execute),
      /unconfigured/,
    )

    const directCalls: string[][] = []
    const directConfig = {
      ...config,
      tasks: {
        check: [
          ['node', '.pulk/scripts/repository/commands.mts', 'format:check'],
          ['pnpm', 'run', 'lint'],
          ['node', '.pulk/scripts/repository/commands.mts', 'check:docs'],
        ],
      },
    }
    assert.equal(
      runTask('check', ['--all'], root, directConfig, command => {
        directCalls.push(command)
        return 0
      }),
      0,
    )
    assert.deepEqual(directCalls[0], [
      process.execPath,
      '.pulk/scripts/repository/commands.mts',
      'format:check',
      '--all',
    ])
    assert.deepEqual(directCalls[1]!.slice(-3), ['run', 'lint', '--all'])
    assert.deepEqual(directCalls[2], [
      process.execPath,
      '.pulk/scripts/repository/commands.mts',
      'check:docs',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('check rejects script forwarding aliases before running configured tools', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-command-alias-'))
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          check: 'node check.mts',
          test: 'node --test',
          'test:all': 'pnpm run test',
        },
      }),
    )
    const calls: string[][] = []
    assert.throws(
      () =>
        runTask('check', [], root, config, command => {
          calls.push(command)
          return 0
        }),
      /test:all only aliases test/,
    )
    assert.deepEqual(calls, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('test and fuzz discovery require real files and support separate corpora', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-corpus-'))
  try {
    assert.throws(
      () => discoverTests(root, config.fuzzPatterns, 'fuzz'),
      /No fuzz tests/,
    )
    mkdirSync(join(root, 'test/fuzz'), { recursive: true })
    writeFileSync(join(root, 'test/fuzz/parser.test.mts'), '')
    let command: string[] = []
    assert.equal(
      runTask('fuzz', ['--test-name-pattern=parser'], root, config, args => {
        command = args
        return 0
      }),
      0,
    )
    assert.deepEqual(command.slice(1), [
      '--test',
      '--test-name-pattern=parser',
      'test/fuzz/parser.test.mts',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('coverage creates an explicit per-platform plan and still gates failed collection', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-coverage-command-'))
  try {
    const calls: string[][] = []
    assert.equal(
      runCoverage(root, command => {
        calls.push(command)
        return calls.length === 1 ? 2 : 0
      }),
      2,
    )
    assert.equal(calls.length, 2)
    const plan = JSON.parse(readFileSync(calls[1]![2]!, 'utf8'))
    assert.equal(plan.expected.length, 1)
    assert.match(
      plan.receipts[0],
      new RegExp(`${process.platform}-${process.arch}`),
    )
    assert.deepEqual(
      coveragePlan('/repo', 'attempt', 'linux', 'arm64').expected,
      ['attempt/all/1'],
    )
    assert.throws(
      () => runTask('coverage', ['--filter'], root, config),
      /complete check/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('coverage includes optional integration/E2E suites and package manager JS uses Node', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-suites-'))
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: { 'test:integration': 'test', 'test:e2e': 'test' },
      }),
    )
    const calls: string[][] = []
    assert.equal(
      runTask('coverage:run', [], root, config, command => {
        calls.push(command)
        return 0
      }),
      0,
    )
    assert.deepEqual(
      calls.map(command => command.at(-1)),
      ['check', 'test:integration', 'test:e2e'],
    )
    assert.deepEqual(
      packageManagerCommand(['run', 'test'], {
        npm_execpath: '/tool/pnpm.cjs',
      }),
      [process.execPath, '/tool/pnpm.cjs', 'run', 'test'],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('check forwards scope to lint/format but never sends Git scope flags to the test runner', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-command-scope-'))
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        scripts: {
          check: 'node check.mts',
          lint: 'node lint.mts',
          test: 'node test.mts',
        },
      }),
    )
    const calls: string[][] = []
    assert.equal(
      runTask('check', ['--staged'], root, config, command => {
        calls.push(command)
        return 0
      }),
      0,
    )
    assert.deepEqual(calls[0]!.slice(-3), ['run', 'lint', '--staged'])
    assert.deepEqual(calls[1]!.slice(-2), ['run', 'test'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('main handles --describe --json and update supports --dry-run --json', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-command-meta-'))
  try {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ version: '1.2.3' }),
    )
    const chunks: string[] = []
    const origWrite = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      )
      return true
    }) as typeof process.stdout.write
    try {
      assert.equal(main(['--describe', '--json'], root), 0)
      const meta = JSON.parse(chunks.join(''))
      assert.equal(meta.name, 'commands.mts')
      assert.equal(meta.version, '1.2.3')
      assert.equal(meta.json, 'native')
      assert.ok(
        typeof meta.description === 'string' && meta.description.length > 0,
      )

      chunks.length = 0
      assert.equal(main(['--', '--describe', '--json'], root), 0)
      assert.equal(JSON.parse(chunks.join('')).name, 'commands.mts')

      chunks.length = 0
      const code = runTask(
        'update',
        ['--dry-run', '--json'],
        root,
        {
          ...config,
          updateStages: [{ name: 'deps', run: [['pnpm', 'up']], verify: [] }],
        },
        () => 0,
      )
      assert.equal(code, 0)
      const parsedUpdate = JSON.parse(chunks.join(''))
      assert.equal(parsedUpdate.ok, true)
      assert.equal(parsedUpdate.task, 'update')
      assert.equal(parsedUpdate.verdict, 'dry-run')
      assert.equal(parsedUpdate.dryRun, true)
      assert.deepEqual(parsedUpdate.stages, ['deps'])

      chunks.length = 0
      const fixDryCode = runTask(
        'fix',
        ['--dry-run', '--json'],
        root,
        {
          ...config,
          tasks: {
            ...config.tasks,
            fix: [
              ['pnpm', 'run', 'format'],
              ['pnpm', 'run', 'lint:fix'],
            ],
          },
        },
        () => 0,
      )
      assert.equal(fixDryCode, 0)
      const parsedFix = JSON.parse(chunks.join(''))
      assert.equal(parsedFix.ok, true)
      assert.equal(parsedFix.task, 'fix')
      assert.equal(parsedFix.verdict, 'dry-run')
      assert.equal(parsedFix.dryRun, true)
      assert.equal(parsedFix.steps.length, 2)

      assert.throws(
        () => runTask('check', ['--dry-run'], root, config, () => 0),
        /read-only/,
      )
      assert.throws(
        () => runTask('check:publish', ['--dry-run'], root, config, () => 0),
        /read-only/,
      )
      assert.throws(
        () => runTask('check:release', ['--dry-run'], root, config, () => 0),
        /read-only/,
      )
      assert.throws(
        () => runTask('coverage', ['--dry-run'], root, config, () => 0),
        /read-only/,
      )
      assert.throws(
        () => runTask('lint', ['--dry-run'], root, config, () => 0),
        /read-only/,
      )
      assert.throws(
        () => runTask('check:docs', ['--dry-run'], root, config, () => 0),
        /read-only/,
      )
      assert.throws(
        () =>
          runTask('canon:parity', ['--dry-run'], root, config, () => 0),
        /read-only/,
      )

      writeFileSync(
        join(root, 'README.md'),
        '# Sample tool\n\nYou run this tool on your code. It prints the result fast.\n',
      )
      chunks.length = 0
      assert.equal(main(['check:docs', '--json'], root), 0)
      const parsedDocs = JSON.parse(chunks.join(''))
      assert.equal(parsedDocs.ok, true)
      assert.equal(parsedDocs.task, 'check:docs')
      assert.equal(parsedDocs.verdict, 'pass')

      mkdirSync(join(root, '.pulk'), { recursive: true })
      writeFileSync(join(root, '.pulk/canon.json'), '{bad json')
      chunks.length = 0
      assert.equal(main(['canon:parity', '--json'], root), 1)
      const parsedCanon = JSON.parse(chunks.join(''))
      assert.equal(parsedCanon.ok, false)
      assert.equal(parsedCanon.pillars[0].pillar, 'parity')
      rmSync(join(root, '.pulk/canon.json'))

      mkdirSync(join(root, 'test'), { recursive: true })
      writeFileSync(join(root, 'test/sample.test.mts'), '')
      chunks.length = 0
      const testJsonCode = runTask('test', ['--json'], root, config, () => 0)
      assert.equal(testJsonCode, 0)
      const parsedTest = JSON.parse(chunks.join(''))
      assert.equal(parsedTest.ok, true)
      assert.equal(parsedTest.task, 'test')
      assert.equal(parsedTest.verdict, 'pass')
    } finally {
      process.stdout.write = origWrite
    }

    // Built-in check tasks (like check:docs) run via main() without .config/repository-commands.json.
    writeFileSync(
      join(root, 'README.md'),
      '# Sample tool\n\nYou run this tool on your code. It prints the result fast.\n',
    )
    assert.equal(main(['check:docs'], root), 0)
    assert.throws(() => main(['lint'], root), /ENOENT/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

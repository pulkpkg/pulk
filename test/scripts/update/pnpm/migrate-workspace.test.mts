import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  migrateWorkspaces,
  runMigrateWorkspacesCli,
} from '../../../../scripts/update/pnpm/migrate-workspace.mts'
import {
  bumpStaleWorkflowPnpmPins,
  detectStaleWorkflowPnpmPins,
  rewriteWorkflowPnpmPinsText,
} from '../../../../scripts/update/pnpm/migrate-workspace-helpers.mts'

test('migrateWorkspaces discovers adopted sibling repos and migrates them in one pass', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-ws-migrate-all-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const siblingA = path.join(base, 'repo-a')
    const siblingB = path.join(base, 'repo-b')
    mkdirSync(pulkRoot, { recursive: true })
    mkdirSync(path.join(siblingA, '.pulk'), { recursive: true })
    mkdirSync(path.join(siblingB, '.pulk'), { recursive: true })

    writeFileSync(
      path.join(pulkRoot, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - packages/*',
        'autoDedupe: true',
        'failIfNoMatch: true',
        'lockfile:',
        '  includeResolutionSettings: true',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(siblingA, 'pnpm-workspace.yaml'),
      'allowBuilds:\n  esbuild: true\nenableGlobalVirtualStore: true\n',
    )
    writeFileSync(
      path.join(siblingB, 'pnpm-workspace.yaml'),
      'packages:\n  - app\n',
    )

    // --check does not mutate disk
    const checkSummary = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: false,
    })
    assert.equal(checkSummary.ok, true)
    assert.equal(checkSummary.mode, 'check')
    assert.equal(checkSummary.changedCount, 2)
    assert.match(
      readFileSync(path.join(siblingA, 'pnpm-workspace.yaml'), 'utf8'),
      /^allowBuilds:/mu,
    )

    // --apply mutates siblings cleanly with zero remaining warnings/violations
    const applySummary = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: true,
    })
    assert.equal(applySummary.ok, true)
    assert.equal(applySummary.changedCount, 2)
    assert.equal(
      applySummary.repos.every(
        r => r.violations === 0 && r.remainingWarnings === 0,
      ),
      true,
    )
    const wsA = readFileSync(path.join(siblingA, 'pnpm-workspace.yaml'), 'utf8')
    assert.match(wsA, /^permissions:\n {2}esbuild:\n {4}build: true$/mu)
    assert.match(wsA, /^virtualStoreType: global$/mu)
    assert.match(wsA, /^autoDedupe: true$/mu)
    assert.match(wsA, /^failIfNoMatch: true$/mu)
    assert.match(wsA, /^lockfile:\n {2}includeResolutionSettings: true$/mu)

    // Idempotent second run
    const second = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: false,
    })
    assert.equal(second.changedCount, 0)

    // Conflicting CLI flags fail cleanly
    assert.equal(
      runMigrateWorkspacesCli(['--check', '--apply', '--json'], pulkRoot),
      1,
    )
    assert.equal(
      runMigrateWorkspacesCli(
        ['--adopted', '--check', '--base-dir', base, '--json'],
        pulkRoot,
      ),
      0,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['scripts/update/pnpm/migrate-workspace.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.match(desc.stdout, /pnpm 13-aligned/u)
})

test('migrateWorkspaces bumps stale package.json pnpm pins, flags stale workflow pins, and generates :optional overrides for unpublished workspace optionalDependencies', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-ws-migrate-pitfalls-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const doktLike = path.join(base, 'dokt-like')
    const cleanSibling = path.join(base, 'clean-repo')

    mkdirSync(pulkRoot, { recursive: true })
    writeFileSync(
      path.join(pulkRoot, 'pnpm-workspace.yaml'),
      'autoDedupe: true\nfailIfNoMatch: true\nlockfile:\n  includeResolutionSettings: true\n',
    )

    mkdirSync(path.join(doktLike, '.pulk'), { recursive: true })
    mkdirSync(path.join(doktLike, 'crates/dokt-node'), { recursive: true })
    mkdirSync(path.join(doktLike, '.github/workflows'), { recursive: true })
    writeFileSync(
      path.join(doktLike, 'pnpm-workspace.yaml'),
      [
        'packages:',
        "  - 'crates/dokt-node'",
        'allowBuilds:',
        '  node-pty: true',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(doktLike, 'package.json'),
      JSON.stringify(
        {
          name: 'dokt-like',
          packageManager: 'pnpm@12.6.0',
          engines: { pnpm: '>=12.6.0' },
          devEngines: {
            packageManager: [
              { name: 'npm', version: '>=11.0.0' },
              { name: 'pnpm', version: '>=12.25.1' },
            ],
          },
        },
        null,
        2,
      ) + '\n',
    )
    writeFileSync(
      path.join(doktLike, 'crates/dokt-node/package.json'),
      JSON.stringify({
        name: '@spriggs/dokt',
        version: '0.1.0',
        optionalDependencies: {
          '@spriggs/dokt.rs.node-darwin-arm64': '0.1.0',
          '@spriggs/dokt.rs.node-linux-x64-gnu': '0.1.0',
          'published-pkg-linux-x64': '1.0.0',
        },
        napi: {
          package: { name: '@spriggs/dokt.rs.node' },
        },
      }),
    )
    writeFileSync(
      path.join(doktLike, 'pnpm-lock.yaml'),
      [
        "lockfileVersion: '9.0'",
        'packages:',
        "  'published-pkg-linux-x64@1.0.0':",
        '    resolution: { integrity: sha512-abc }',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(doktLike, '.github/workflows/ci.yml'),
      [
        'jobs:',
        '  test:',
        '    env:',
        '      PNPM_VERSION: 12.20.0',
        '    steps:',
        '      - uses: pnpm/action-setup@v4',
        '        with:',
        '          version: 12.25.1',
        '      - run: npm install -g pnpm@12.25.1',
        '      # comment pnpm@12.0.0 should be ignored',
        '      - run: npm install -g pnpm@12.30.1',
        '',
      ].join('\n'),
    )

    // Clean sibling with no packageManager field must NOT have packageManager introduced
    mkdirSync(path.join(cleanSibling, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(cleanSibling, 'pnpm-workspace.yaml'),
      'packages:\n  - packages/*\n',
    )
    writeFileSync(
      path.join(cleanSibling, 'package.json'),
      JSON.stringify({ name: 'clean-repo', engines: { pnpm: '>=12.30.1' } }),
    )

    // --check plans changes without mutating disk
    const checkSummary = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: false,
    })
    assert.equal(checkSummary.ok, true)
    const doktCheck = checkSummary.repos.find(r => r.repo === 'dokt-like')
    assert.ok(doktCheck)
    assert.equal(doktCheck.packageManagerChanged, true)
    assert.deepEqual(doktCheck.unpublishedOptionalDeps, [
      '@spriggs/dokt.rs.node-darwin-arm64',
      '@spriggs/dokt.rs.node-linux-x64-gnu',
    ])
    assert.equal(doktCheck.staleWorkflowPins.length, 3)
    assert.match(
      readFileSync(path.join(doktLike, 'package.json'), 'utf8'),
      /"packageManager": "pnpm@12\.6\.0"/u,
    )

    // --apply mutates pnpm-workspace.yaml and package.json cleanly
    const applySummary = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: true,
    })
    assert.equal(applySummary.ok, true)
    const updatedWs = readFileSync(
      path.join(doktLike, 'pnpm-workspace.yaml'),
      'utf8',
    )
    assert.match(
      updatedWs,
      /'@spriggs\/dokt\.rs\.node-darwin-arm64:optional': '-'/u,
    )
    assert.match(
      updatedWs,
      /'@spriggs\/dokt\.rs\.node-linux-x64-gnu:optional': '-'/u,
    )
    assert.doesNotMatch(updatedWs, /published-pkg-linux-x64/u)

    const updatedPkg = JSON.parse(
      readFileSync(path.join(doktLike, 'package.json'), 'utf8'),
    ) as {
      packageManager: string
      engines: { pnpm: string }
      devEngines: { packageManager: Array<{ name: string; version: string }> }
    }
    assert.equal(updatedPkg.packageManager, 'pnpm@12.30.1')
    assert.equal(updatedPkg.engines.pnpm, '>=12.30.1')
    assert.equal(updatedPkg.devEngines.packageManager[1]?.version, '>=12.30.1')

    const cleanPkg = JSON.parse(
      readFileSync(path.join(cleanSibling, 'package.json'), 'utf8'),
    ) as { packageManager?: string }
    assert.equal(cleanPkg.packageManager, undefined)

    // Strictly idempotent on re-run
    const rerun = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: false,
    })
    assert.equal(rerun.changedCount, 0)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('migrateWorkspaces handles flow overrides, colon comments, caret engines, and multi-job workflow boundaries', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-ws-migrate-edge-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const edgeRepo = path.join(base, 'edge-repo')
    mkdirSync(pulkRoot, { recursive: true })
    writeFileSync(
      path.join(pulkRoot, 'pnpm-workspace.yaml'),
      'autoDedupe: true\nfailIfNoMatch: true\nlockfile:\n  includeResolutionSettings: true\n',
    )

    mkdirSync(path.join(edgeRepo, '.pulk'), { recursive: true })
    mkdirSync(path.join(edgeRepo, 'pkg'), { recursive: true })
    mkdirSync(path.join(edgeRepo, '.github/workflows'), { recursive: true })
    writeFileSync(
      path.join(edgeRepo, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - pkg',
        "overrides: { foo: '1.0.0', '@acme/native-linux-x64-gnu:optional': '-' }",
        'autoDedupe: true',
        'failIfNoMatch: true',
        'lockfile:',
        '  includeResolutionSettings: true',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(edgeRepo, 'package.json'),
      JSON.stringify({
        name: 'edge-repo',
        engines: { pnpm: '^12.6.0' },
        devEngines: { packageManager: { name: 'pnpm', version: '~12.10.0' } },
      }),
    )
    writeFileSync(
      path.join(edgeRepo, 'pkg/package.json'),
      JSON.stringify({
        name: '@acme/native',
        version: '0.1.0',
        optionalDependencies: {
          '@acme/native-darwin-arm64': '0.1.0',
          '@acme/native-linux-x64-gnu': '0.1.0',
        },
      }),
    )
    writeFileSync(
      path.join(edgeRepo, '.github/workflows/ci.yml'),
      [
        'jobs:',
        '  build:',
        '    steps:',
        "      - uses: 'pnpm/action-setup@v4'",
        '        with: { version: 12.6.0 }',
        '      - run: pnpm install # migrated from pnpm@12.0.0',
        '  deploy:',
        '    with:',
        '      version: 1.0.0',
        '',
      ].join('\n'),
    )

    const applied = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: true,
    })
    const entry = applied.repos.find(r => r.repo === 'edge-repo')
    assert.ok(entry)
    assert.equal(applied.ok, true)
    // Only the flow `with: { version: 12.6.0 }` is stale; inline comment and next job's `version: 1.0.0` are ignored
    assert.equal(entry.staleWorkflowPins.length, 1)
    assert.equal(entry.staleWorkflowPins[0]?.version, '12.6.0')

    const updatedWs = readFileSync(
      path.join(edgeRepo, 'pnpm-workspace.yaml'),
      'utf8',
    )
    assert.match(updatedWs, /^ {2}foo: '1\.0\.0'$/mu)
    assert.match(
      updatedWs,
      /^ {2}'@acme\/native-linux-x64-gnu:optional': '-'$/mu,
    )
    assert.match(
      updatedWs,
      /^ {2}'@acme\/native-darwin-arm64:optional': '-'$/mu,
    )
    assert.equal(
      updatedWs.match(/@acme\/native-linux-x64-gnu:optional/gu)?.length,
      1,
    )

    const updatedPkg = JSON.parse(
      readFileSync(path.join(edgeRepo, 'package.json'), 'utf8'),
    ) as {
      engines: { pnpm: string }
      devEngines: { packageManager: { version: string } }
    }
    assert.equal(updatedPkg.engines.pnpm, '^12.30.1')
    assert.equal(updatedPkg.devEngines.packageManager.version, '~12.30.1')

    // Inline comment containing a colon on an unquoted :optional key must not duplicate on re-run
    writeFileSync(
      path.join(edgeRepo, 'pnpm-workspace.yaml'),
      [
        'packages:',
        '  - pkg',
        'overrides:',
        '  @acme/native-darwin-arm64:optional: - # note: local napi',
        '  @acme/native-linux-x64-gnu:optional: - # note: local napi',
        'autoDedupe: true',
        'failIfNoMatch: true',
        'lockfile:',
        '  includeResolutionSettings: true',
        '',
      ].join('\n'),
    )
    const rerun = migrateWorkspaces({
      rootDir: pulkRoot,
      baseDir: base,
      adopted: true,
      apply: false,
    })
    assert.equal(rerun.changedCount, 0)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('workflow pnpm pin detection and auto-fix handle with-before-uses, dash-with, flow-with, comments, and CRLF', () => {
  const workflow = [
    'jobs:',
    '  ci:',
    '    env:',
    "      PNPM_VERSION: '12.12.0' # legacy pin",
    '    steps:',
    '      - name: Setup pnpm (with before uses)',
    '        with:',
    '          version: 12.6.0 # pinned old',
    '          run_install: false',
    '        uses: pnpm/action-setup@v4',
    '      - with:',
    "          version: '12.25.1'",
    '        uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115',
    '      - with: { run_install: false, version: "12.8.0" }',
    "        uses: 'pnpm/action-setup@v4'",
    '      - with:',
    '          version: 1.0.0',
    '        uses: actions/setup-node@v4',
    '      - name: Install',
    '        run: |',
    '          echo - flag',
    '          npm install -g pnpm@12.20.0 # old pnpm@12.0.0 comment',
    '          npm install -g pnpm@12.30.1',
    '',
  ].join('\r\n')

  const res = rewriteWorkflowPnpmPinsText(workflow, {
    rel: '.github/workflows/ci.yml',
  })
  assert.equal(res.changed, true)
  assert.deepEqual(
    res.stalePins.map(p => ({ line: p.line, version: p.version })),
    [
      { line: 4, version: '12.12.0' },
      { line: 8, version: '12.6.0' },
      { line: 12, version: '12.25.1' },
      { line: 14, version: '12.8.0' },
      { line: 22, version: '12.20.0' },
    ],
  )
  // Preserves CRLF, quoting style, inline comments, and non-pnpm action version
  assert.equal(res.updated.includes('\r\n'), true)
  assert.match(res.updated, /PNPM_VERSION: '12\.30\.1' # legacy pin/u)
  assert.match(res.updated, /version: 12\.30\.1 # pinned old/u)
  assert.match(res.updated, /version: '12\.30\.1'/u)
  assert.match(
    res.updated,
    /with: \{ run_install: false, version: "12\.30\.1" \}/u,
  )
  assert.match(
    res.updated,
    /npm install -g pnpm@12\.30\.1 # old pnpm@12\.0\.0 comment/u,
  )
  // Non-pnpm action's with.version is untouched
  assert.match(
    res.updated,
    /version: 1\.0\.0\r\n {8}uses: actions\/setup-node@v4/u,
  )

  // Strictly idempotent
  const second = rewriteWorkflowPnpmPinsText(res.updated, {
    rel: '.github/workflows/ci.yml',
  })
  assert.equal(second.changed, false)
  assert.deepEqual(second.stalePins, [])

  // Disk round-trip via bumpStaleWorkflowPnpmPins and detectStaleWorkflowPnpmPins
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-ws-wf-fix-'))
  try {
    mkdirSync(path.join(base, '.github/workflows'), { recursive: true })
    const wfPath = path.join(base, '.github/workflows/ci.yml')
    writeFileSync(wfPath, workflow)

    assert.equal(detectStaleWorkflowPnpmPins(base).length, 5)
    const dryRun = bumpStaleWorkflowPnpmPins(base, { apply: false })
    assert.equal(dryRun.changed, true)
    assert.equal(dryRun.stalePins.length, 5)
    assert.equal(readFileSync(wfPath, 'utf8'), workflow)

    const applied = bumpStaleWorkflowPnpmPins(base, { apply: true })
    assert.equal(applied.changed, true)
    assert.equal(applied.changes.length, 5)
    assert.deepEqual(detectStaleWorkflowPnpmPins(base), [])
    assert.equal(
      bumpStaleWorkflowPnpmPins(base, { apply: false }).changed,
      false,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('workflow pnpm pin rewriter handles multi-line flow with, expressions, sibling *-version keys, scoped/action pnpm refs, corepack hashes, and block scalars inside with', () => {
  const workflow = [
    'env:',
    '  OLD-PNPM_VERSION: 12.0.0',
    "  'PNPM_VERSION': '12.12.0'",
    'jobs:',
    '  ci:',
    '    steps:',
    '      - uses: acme/setup-pnpm@1.2.0',
    '      - run: npm install @acme/pnpm@1.0.0',
    '      - run: corepack prepare pnpm@12.6.0+sha512.deadbeef --activate',
    '      - uses: pnpm/action-setup@v4',
    '        with: { cache-version: 1.0.0, version: 12.30.1 }',
    '      - uses: pnpm/action-setup@v4',
    '        with: { version: 12.30.1, cache-version: 1.0.0 }',
    '      - uses: pnpm/action-setup@v4',
    '        with: { node-version: 22.0.0, version: 12.6.0 }',
    '      - uses: pnpm/action-setup@v4',
    '        with: { dest: "${{ runner.temp }}/pnpm", version: 12.7.0 }',
    '      - with: {',
    '          nested: { version: 1.0.0 },',
    '          run_install: [{ version: 2.0.0 }],',
    '          version: 12.8.0,',
    '        }',
    '        uses: pnpm/action-setup@v4',
    '      - with: {',
    '          version: 1.0.0,',
    '        }',
    '        uses: actions/setup-node@v4',
    '      - with:',
    '          run_install: |',
    '            - recursive: true',
    '            version: 1.0.0',
    '          "version": "12.9.0"',
    '        uses: pnpm/action-setup@v4',
    '',
  ].join('\n')

  const res = rewriteWorkflowPnpmPinsText(workflow, {
    rel: '.github/workflows/ci.yml',
  })
  assert.equal(res.changed, true)
  assert.deepEqual(
    res.stalePins.map(p => ({ line: p.line, version: p.version })),
    [
      { line: 3, version: '12.12.0' },
      { line: 9, version: '12.6.0' },
      { line: 15, version: '12.6.0' },
      { line: 17, version: '12.7.0' },
      { line: 21, version: '12.8.0' },
      { line: 32, version: '12.9.0' },
    ],
  )

  // Unrelated refs, sibling *-version keys, nested objects, and non-pnpm actions stay intact
  assert.match(res.updated, /OLD-PNPM_VERSION: 12\.0\.0/u)
  assert.match(res.updated, /'PNPM_VERSION': '12\.30\.1'/u)
  assert.match(res.updated, /uses: acme\/setup-pnpm@1\.2\.0/u)
  assert.match(res.updated, /npm install @acme\/pnpm@1\.0\.0/u)
  assert.match(res.updated, /corepack prepare pnpm@12\.30\.1 --activate/u)
  assert.doesNotMatch(res.updated, /deadbeef/u)
  assert.match(
    res.updated,
    /with: \{ cache-version: 1\.0\.0, version: 12\.30\.1 \}/u,
  )
  assert.match(
    res.updated,
    /with: \{ version: 12\.30\.1, cache-version: 1\.0\.0 \}/u,
  )
  assert.match(
    res.updated,
    /with: \{ node-version: 22\.0\.0, version: 12\.30\.1 \}/u,
  )
  assert.match(
    res.updated,
    /with: \{ dest: "\$\{\{ runner\.temp \}\}\/pnpm", version: 12\.30\.1 \}/u,
  )
  assert.match(res.updated, /nested: \{ version: 1\.0\.0 \},/u)
  assert.match(res.updated, /run_install: \[\{ version: 2\.0\.0 \}\],/u)
  assert.match(res.updated, / {10}version: 12\.30\.1,/u)
  assert.match(
    res.updated,
    / {10}version: 1\.0\.0,\n {8}\}\n {8}uses: actions\/setup-node@v4/u,
  )
  assert.match(
    res.updated,
    / {12}version: 1\.0\.0\n {10}"version": "12\.30\.1"/u,
  )

  // Strictly idempotent
  const second = rewriteWorkflowPnpmPinsText(res.updated, {
    rel: '.github/workflows/ci.yml',
  })
  assert.equal(second.changed, false)
  assert.deepEqual(second.stalePins, [])
})

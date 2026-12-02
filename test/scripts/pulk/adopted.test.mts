import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  auditAdoptedRepos,
  auditAndFixAdoptedHooks,
  discoverAdoptedRepos,
  formatRepoLabel,
  runAdoptedCli,
} from '../../../scripts/pulk/adopted.mts'
import { CANONICAL_ADOPTED_PRE_COMMIT } from '../../../scripts/pulk/adopted-hooks.mts'
import { parseCatalogHolds } from '../../../scripts/pulk/pin-policy.mts'
import {
  parseWorkspacePackagePatterns,
  resolveWorkspacePackageJsonPaths,
} from '../../../scripts/pulk/workspace-packages.mts'

test('discoverAdoptedRepos and auditAdoptedRepos find sibling adopted repos and report pin drift', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const appA = path.join(base, 'app-a')
    const appB = path.join(base, 'app-b')
    const unrelated = path.join(base, 'unrelated')

    mkdirSync(path.join(pulkRoot, '.config'), { recursive: true })
    writeFileSync(
      path.join(pulkRoot, '.config/pnpm-workspace.pulk.yaml'),
      [
        'catalog:',
        "  'typescript': 7.1.2",
        "  'vitest': 5.1.2",
        'catalogOptional:',
        "  'sharp': 0.35.6",
        '',
      ].join('\n'),
    )

    mkdirSync(path.join(appA, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(appA, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        "  'typescript': 7.1.0-beta",
        "  'vitest': 5.1.2",
        'catalogs:',
        '  media:',
        "    'sharp': 0.35.4",
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(appA, 'package.json'),
      JSON.stringify({
        name: 'app-a',
        devDependencies: {
          typescript: 'catalog:',
          sharp: '0.35.5',
        },
      }),
    )

    mkdirSync(appB, { recursive: true })
    writeFileSync(path.join(appB, 'pulk.config.json'), '{}')
    writeFileSync(
      path.join(appB, 'package.json'),
      JSON.stringify({
        name: 'app-b',
        devDependencies: {
          '@pulk/cli': '0.1.0',
          typescript: '7.1.2',
        },
      }),
    )

    mkdirSync(unrelated, { recursive: true })
    writeFileSync(
      path.join(unrelated, 'package.json'),
      JSON.stringify({
        name: 'unrelated',
        devDependencies: { typescript: '5.0.0' },
      }),
    )

    const discovered = discoverAdoptedRepos({
      baseDir: base,
      excludeDir: pulkRoot,
    })
    assert.deepEqual(
      discovered.map(r => r.name),
      ['app-a', 'app-b'],
    )

    const auditAll = auditAdoptedRepos({ rootDir: pulkRoot, baseDir: base })
    assert.equal(auditAll.ok, false)
    assert.equal(auditAll.drifts.length, 3)
    assert.ok(
      auditAll.drifts.some(
        d =>
          d.repo === 'app-a' &&
          d.pkg === 'typescript' &&
          d.source === 'catalog' &&
          d.repoVersion === '7.1.0-beta' &&
          d.canonicalVersion === '7.1.2',
      ),
    )
    assert.ok(
      auditAll.drifts.some(
        d =>
          d.repo === 'app-a' &&
          d.pkg === 'sharp' &&
          d.source === 'package.json' &&
          d.repoVersion === '0.35.5' &&
          d.canonicalVersion === '0.35.6',
      ),
    )

    const auditVitest = auditAdoptedRepos({
      rootDir: pulkRoot,
      baseDir: base,
      pkg: 'vitest',
    })
    assert.equal(auditVitest.ok, true)
    assert.equal(auditVitest.drifts.length, 0)

    assert.equal(
      runAdoptedCli(['--list', '--base-dir', base, '--json'], pulkRoot),
      0,
    )
    assert.equal(
      runAdoptedCli(['--audit', '--base-dir', base, '--json'], pulkRoot),
      1,
    )
    assert.equal(
      runAdoptedCli(
        ['--audit', '--base-dir', base, '--pkg', 'vitest'],
        pulkRoot,
      ),
      0,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('discoverAdoptedRepos and auditAdoptedRepos inspect workspace member package.json pins', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-ws-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const frakt = path.join(base, 'frakt')
    const globMono = path.join(base, 'glob-mono')

    mkdirSync(path.join(pulkRoot, '.config'), { recursive: true })
    writeFileSync(
      path.join(pulkRoot, '.config/pnpm-workspace.pulk.yaml'),
      ['catalog:', "  'typescript': 7.1.2", ''].join('\n'),
    )

    mkdirSync(path.join(frakt, '.pulk'), { recursive: true })
    mkdirSync(path.join(frakt, 'app/report-ui'), { recursive: true })
    writeFileSync(
      path.join(frakt, 'pnpm-workspace.yaml'),
      'packages: [app, app/report-ui]\n',
    )
    writeFileSync(
      path.join(frakt, 'package.json'),
      JSON.stringify({ name: 'frakt', private: true }),
    )
    writeFileSync(
      path.join(frakt, 'app/package.json'),
      JSON.stringify({
        name: 'frakt-app',
        devDependencies: { typescript: '7.1.0' },
      }),
    )
    writeFileSync(
      path.join(frakt, 'app/report-ui/package.json'),
      JSON.stringify({
        name: 'frakt-report-ui',
        devDependencies: { typescript: '7.1.2' },
      }),
    )

    mkdirSync(path.join(globMono, '.pulk'), { recursive: true })
    mkdirSync(path.join(globMono, 'packages/core'), { recursive: true })
    mkdirSync(path.join(globMono, 'packages/fixtures'), { recursive: true })
    writeFileSync(
      path.join(globMono, 'pnpm-workspace.yaml'),
      ['packages:', "  - 'packages/*'", "  - '!packages/fixtures'", ''].join(
        '\n',
      ),
    )
    writeFileSync(
      path.join(globMono, 'packages/core/package.json'),
      JSON.stringify({
        name: 'core',
        devDependencies: { typescript: '7.0.0' },
      }),
    )
    writeFileSync(
      path.join(globMono, 'packages/fixtures/package.json'),
      JSON.stringify({
        name: 'fixtures',
        devDependencies: { typescript: '5.0.0' },
      }),
    )

    const discovered = discoverAdoptedRepos({
      baseDir: base,
      excludeDir: pulkRoot,
    })
    const fraktInfo = discovered.find(r => r.name === 'frakt')
    assert.deepEqual(fraktInfo?.workspacePackages, [
      'app/package.json',
      'app/report-ui/package.json',
    ])
    assert.equal(
      fraktInfo?.workspacePackagePins['app/package.json']?.['typescript'],
      '7.1.0',
    )

    const globInfo = discovered.find(r => r.name === 'glob-mono')
    assert.deepEqual(globInfo?.workspacePackages, [
      'packages/core/package.json',
    ])

    const audit = auditAdoptedRepos({
      rootDir: pulkRoot,
      baseDir: base,
      pkg: 'typescript',
    })
    assert.equal(audit.ok, false)
    assert.deepEqual(
      audit.drifts.map(d => ({
        repo: d.repo,
        source: d.source,
        repoVersion: d.repoVersion,
      })),
      [
        { repo: 'frakt', source: 'app/package.json', repoVersion: '7.1.0' },
        {
          repo: 'glob-mono',
          source: 'packages/core/package.json',
          repoVersion: '7.0.0',
        },
      ],
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('workspace-packages parser handles header comments, brace globs in flow arrays, character classes, and skips dot-dirs', () => {
  assert.deepEqual(
    parseWorkspacePackagePatterns(
      'packages: # workspace members\n  - app\n  - app/report-ui\n',
    ),
    ['app', 'app/report-ui'],
  )
  assert.deepEqual(
    parseWorkspacePackagePatterns('packages: ["packages/{a,b}", app]\n'),
    ['packages/{a,b}', 'app'],
  )

  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-ws-globs-'))
  try {
    mkdirSync(path.join(dir, '.pulk'), { recursive: true })
    mkdirSync(path.join(dir, 'packages/alpha'), { recursive: true })
    mkdirSync(path.join(dir, 'packages/beta'), { recursive: true })
    mkdirSync(path.join(dir, 'packages/gamma'), { recursive: true })
    writeFileSync(path.join(dir, '.pulk/package.json'), '{}')
    writeFileSync(path.join(dir, 'packages/alpha/package.json'), '{}')
    writeFileSync(path.join(dir, 'packages/beta/package.json'), '{}')
    writeFileSync(path.join(dir, 'packages/gamma/package.json'), '{}')

    assert.deepEqual(
      resolveWorkspacePackageJsonPaths(dir, 'packages:\n  - "*"\n'),
      [],
    )
    assert.deepEqual(
      resolveWorkspacePackageJsonPaths(dir, 'packages: ["packages/[ab]*"]\n'),
      ['packages/alpha/package.json', 'packages/beta/package.json'],
    )
    assert.deepEqual(
      resolveWorkspacePackageJsonPaths(
        dir,
        'packages: ["packages/{alpha,gamma}"]\n',
      ),
      ['packages/alpha/package.json', 'packages/gamma/package.json'],
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('adopted CLI supports --describe', () => {
  const desc = spawnSync(
    process.execPath,
    ['scripts/pulk/adopted.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
  assert.match(desc.stdout, /adopted/i)
})

test('auditAdoptedRepos detects exact override pin drift while ignoring :peer, scoped, and range overrides', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-overrides-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const sibling = path.join(base, 'acorn-ag')
    mkdirSync(path.join(pulkRoot, '.config'), { recursive: true })
    writeFileSync(
      path.join(pulkRoot, '.config/pnpm-workspace.pulk.yaml'),
      [
        'catalog:',
        "  'rolldown': 1.5.1",
        "  'typescript': 7.1.2",
        "  'oxfmt': 0.82.0",
        "  'oxlint': 1.97.0",
        '',
      ].join('\n'),
    )

    mkdirSync(path.join(sibling, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(sibling, 'pnpm-workspace.yaml'),
      [
        'overrides:',
        '  rolldown: 1.5.0',
        "  'typescript:peer': '5 || 6 || 7'",
        "  'parent>rolldown': 1.4.0",
        "  'rolldown@1': 1.4.9",
        "  oxfmt: '^0.80.0'",
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(sibling, 'package.json'),
      JSON.stringify({ name: 'acorn-ag' }),
    )

    const audit = auditAdoptedRepos({ rootDir: pulkRoot, baseDir: base })
    assert.equal(audit.ok, false)
    assert.deepEqual(
      audit.drifts.map(d => ({
        repo: d.repo,
        source: d.source,
        pkg: d.pkg,
        repoVersion: d.repoVersion,
        canonicalVersion: d.canonicalVersion,
        status: d.status,
      })),
      [
        {
          repo: 'acorn-ag',
          source: 'overrides',
          pkg: 'rolldown',
          repoVersion: '1.5.0',
          canonicalVersion: '1.5.1',
          status: 'behind',
        },
      ],
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('auditAdoptedRepos classifies ahead, held, patched, and behind drifts and only fails on behind', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-classify-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const aheadRepo = path.join(base, 'acorn-ag')
    const patchedRepo = path.join(base, 'aiah')
    const heldRepo = path.join(base, 'ffi-pty')
    const behindHeldRepo = path.join(base, 'old-nock')

    mkdirSync(path.join(pulkRoot, '.config'), { recursive: true })
    writeFileSync(
      path.join(pulkRoot, '.config/pnpm-workspace.pulk.yaml'),
      [
        'catalog:',
        "  '@types/node': 26.6.7",
        "  'magic-string': 1.4.3",
        "  'vitest': 5.1.2",
        "  'nock': 14.0.17",
        'catalogHolds:',
        "  'nock':",
        '    heldAt: 14.0.17',
        '',
      ].join('\n'),
    )

    mkdirSync(path.join(aheadRepo, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(aheadRepo, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        "  '@types/node': ^26.6.11",
        '  magic-string: 1.4.5',
        '  vitest: ^5.1.2',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(aheadRepo, 'package.json'),
      JSON.stringify({ name: 'acorn-ag' }),
    )

    mkdirSync(path.join(patchedRepo, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(patchedRepo, 'pnpm-workspace.yaml'),
      [
        'catalog:',
        '  vitest: 5.0.3',
        'patchedDependencies:',
        '  unused: error',
        '  rules:',
        '    vitest@5.0.3: patches/aiah/vitest@5.0.3.patch',
        '',
      ].join('\n'),
    )
    writeFileSync(
      path.join(patchedRepo, 'package.json'),
      JSON.stringify({ name: 'aiah' }),
    )

    mkdirSync(path.join(heldRepo, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(heldRepo, 'package.json'),
      JSON.stringify({
        name: 'ffi-pty',
        devDependencies: { nock: '15.0.7' },
      }),
    )

    // Without behindHeldRepo: only ahead / patched / held exist -> audit passes (ok: true, exit 0)
    const cleanAudit = auditAdoptedRepos({ rootDir: pulkRoot, baseDir: base })
    assert.equal(cleanAudit.ok, true)
    assert.equal(cleanAudit.actionableDrifts.length, 0)
    assert.deepEqual(cleanAudit.counts, {
      behind: 0,
      ahead: 3,
      held: 1,
      patched: 1,
    })
    assert.equal(runAdoptedCli(['--audit', '--base-dir', base], pulkRoot), 0)

    // A repo genuinely behind a held package's heldAt version IS flagged as behind
    mkdirSync(path.join(behindHeldRepo, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(behindHeldRepo, 'package.json'),
      JSON.stringify({
        name: 'old-nock',
        devDependencies: { nock: '14.0.16' },
      }),
    )
    const dirtyAudit = auditAdoptedRepos({ rootDir: pulkRoot, baseDir: base })
    assert.equal(dirtyAudit.ok, false)
    assert.equal(dirtyAudit.counts.behind, 1)
    assert.equal(dirtyAudit.actionableDrifts[0]?.repo, 'old-nock')
    assert.equal(dirtyAudit.actionableDrifts[0]?.status, 'behind')
    assert.equal(runAdoptedCli(['--audit', '--base-dir', base], pulkRoot), 1)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('parseCatalogHolds tolerates comments, inline comments, and flow mappings', () => {
  const yaml = [
    'catalogHolds: # deliberate holds',
    '  # note: keep nock pinned until 15.x fixes undici',
    "  'nock': # temporary hold",
    '    heldAt: 14.0.17 # exact',
    "  'legacy-pkg': { heldAt: '2.3.4' }",
    'catalogOptional:',
    "  'sharp': 0.35.6",
    '',
  ].join('\n')
  assert.deepEqual(parseCatalogHolds(yaml), {
    nock: '14.0.17',
    'legacy-pkg': '2.3.4',
  })
})

test('discoverAdoptedRepos resolves display names from package.json, git remotes, scopes, and Cargo.toml', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-names-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const legacyAcorn = path.join(base, 'acorn-ag')
    const scopedWithRemote = path.join(base, 'aiah-checkout')
    const scopedNoRemote = path.join(base, 'legacy-8h')
    const rustRepo = path.join(base, 'rust-dir')

    mkdirSync(path.join(pulkRoot, '.config'), { recursive: true })
    mkdirSync(path.join(legacyAcorn, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(legacyAcorn, 'package.json'),
      JSON.stringify({ name: 'th8h' }),
    )

    mkdirSync(path.join(scopedWithRemote, '.pulk'), { recursive: true })
    mkdirSync(path.join(scopedWithRemote, '.git'), { recursive: true })
    writeFileSync(
      path.join(scopedWithRemote, '.git/config'),
      '[remote "origin"]\n\turl = https://github.com/aiahpkg/aiah.git\n',
    )
    writeFileSync(
      path.join(scopedWithRemote, 'package.json'),
      JSON.stringify({ name: '@aiah/core' }),
    )

    mkdirSync(path.join(scopedNoRemote, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(scopedNoRemote, 'package.json'),
      JSON.stringify({ name: '@8h/parser' }),
    )

    mkdirSync(path.join(rustRepo, '.pulk'), { recursive: true })
    writeFileSync(
      path.join(rustRepo, 'Cargo.toml'),
      '[package]\nname = "pulk-rs"\nversion = "0.1.0"\n',
    )

    const discovered = discoverAdoptedRepos({
      baseDir: base,
      excludeDir: pulkRoot,
    })
    assert.deepEqual(
      discovered.map(r => ({
        name: r.name,
        dirName: r.dirName,
        label: formatRepoLabel(r),
      })),
      [
        { name: 'th8h', dirName: 'acorn-ag', label: 'th8h (acorn-ag)' },
        {
          name: 'aiah',
          dirName: 'aiah-checkout',
          label: 'aiah (aiah-checkout)',
        },
        { name: '8h', dirName: 'legacy-8h', label: '8h (legacy-8h)' },
        { name: 'pulk-rs', dirName: 'rust-dir', label: 'pulk-rs (rust-dir)' },
      ],
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('adopted --fix-hooks detects and auto-fixes broken legacy .githooks/pre-commit dispatches', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-hooks-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const brokenRepo = path.join(base, 'dokt-broken')
    const healthyRepo = path.join(base, 'dokt-ok')

    mkdirSync(path.join(pulkRoot, '.config'), { recursive: true })
    writeFileSync(
      path.join(pulkRoot, '.config/pnpm-workspace.pulk.yaml'),
      'catalog:\n  typescript: 7.1.2\n',
    )

    for (const dir of [brokenRepo, healthyRepo]) {
      mkdirSync(path.join(dir, '.githooks'), { recursive: true })
      mkdirSync(path.join(dir, '.pulk/scripts/hooks'), { recursive: true })
      mkdirSync(path.join(dir, '.pulk/scripts/repository'), {
        recursive: true,
      })
      writeFileSync(
        path.join(dir, '.pulk/scripts/hooks/dispatch.cjs'),
        'const handlers = { check }\n',
      )
      writeFileSync(
        path.join(dir, '.pulk/scripts/repository/commands.mts'),
        'export {}\n',
      )
    }

    const brokenHookPath = path.join(brokenRepo, '.githooks/pre-commit')
    writeFileSync(
      brokenHookPath,
      '#!/bin/sh\nset -eu\nexec node .pulk/scripts/hooks/dispatch.cjs pre-commit "$@"\n',
    )
    chmodSync(brokenHookPath, 0o755)
    const healthyHookPath = path.join(healthyRepo, '.githooks/pre-commit')
    writeFileSync(healthyHookPath, CANONICAL_ADOPTED_PRE_COMMIT)
    chmodSync(healthyHookPath, 0o755)

    // Dry-run check mode detects broken hook without modifying it
    assert.equal(
      runAdoptedCli(['--fix-hooks', '--base-dir', base, '--json'], pulkRoot),
      1,
    )
    assert.match(
      readFileSync(brokenHookPath, 'utf8'),
      /dispatch\.cjs pre-commit/,
    )

    // --audit also fails when a broken pre-commit hook exists
    const auditBefore = auditAdoptedRepos({ rootDir: pulkRoot, baseDir: base })
    assert.equal(auditBefore.ok, false)
    assert.equal(auditBefore.hooks.brokenCount, 1)

    // --fix-hooks --apply rewrites broken hook to canonical dispatch and keeps executable bit
    assert.equal(
      runAdoptedCli(
        ['--fix-hooks', '--apply', '--base-dir', base, '--json'],
        pulkRoot,
      ),
      0,
    )
    assert.equal(
      readFileSync(brokenHookPath, 'utf8'),
      CANONICAL_ADOPTED_PRE_COMMIT,
    )
    assert.notEqual(statSync(brokenHookPath).mode & 0o111, 0)

    // Re-running audit and fix-hooks is clean and idempotent
    const repos = discoverAdoptedRepos({ baseDir: base, excludeDir: pulkRoot })
    const after = auditAndFixAdoptedHooks(repos, {
      baseDir: base,
      apply: false,
    })
    assert.equal(after.ok, true)
    assert.equal(after.brokenCount, 0)
    assert.equal(
      auditAdoptedRepos({ rootDir: pulkRoot, baseDir: base }).ok,
      true,
    )
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('adopted --fix-hooks respects core.hooksPath (.git-hooks) and auto-fixes non-executable hooks', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-hookspath-'))
  try {
    const pulkRoot = path.join(base, 'pulk')
    const customRepo = path.join(base, 'aiah-like')
    mkdirSync(path.join(pulkRoot, '.config'), { recursive: true })
    mkdirSync(path.join(customRepo, '.git'), { recursive: true })
    mkdirSync(path.join(customRepo, '.git-hooks'), { recursive: true })
    mkdirSync(path.join(customRepo, '.pulk/scripts/repository'), {
      recursive: true,
    })
    writeFileSync(
      path.join(customRepo, '.git/config'),
      '[core]\n\thooksPath = .git-hooks\n',
    )
    writeFileSync(
      path.join(customRepo, '.pulk/scripts/repository/commands.mts'),
      'export {}\n',
    )
    const hookPath = path.join(customRepo, '.git-hooks/pre-commit')
    writeFileSync(
      hookPath,
      '#!/bin/sh\nset -eu\nnode .pulk/scripts/repository/commands.mts lint --staged\n',
    )
    chmodSync(hookPath, 0o644)

    const repos = discoverAdoptedRepos({ baseDir: base, excludeDir: pulkRoot })
    const before = auditAndFixAdoptedHooks(repos, {
      baseDir: base,
      apply: false,
    })
    assert.equal(before.checkedCount, 1)
    assert.equal(before.results[0]?.hookPath, '.git-hooks/pre-commit')
    if (process.platform !== 'win32') {
      assert.equal(before.ok, false)
      assert.equal(before.results[0]?.fixable, true)
      const applied = auditAndFixAdoptedHooks(repos, {
        baseDir: base,
        apply: true,
      })
      assert.equal(applied.ok, true)
      assert.equal(applied.fixedCount, 1)
      assert.notEqual(statSync(hookPath).mode & 0o111, 0)
    }
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

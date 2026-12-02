import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  runCoverageBadgesAsync,
  updateReadmeBadgeWithMarkdownAst,
} from '../../../scripts/cover/badges.mts'
import { packPackageTarball } from '../../../scripts/publish/check-package-artifact.mts'
import { stageNativePackages } from '../../../scripts/publish/native-packages.mts'
import { lintAuthored } from '../../../scripts/quality/dogfood.mts'
import { buildArchetypeProposedReadme } from '../../../scripts/audit/reports/readme/proposals.mts'
import { collectReadmeEntries } from '../../../scripts/audit/reports/readme/review.mts'
import { resolveNodeModulesFallback } from '../../../scripts/testing/node-modules-source-fallback.mts'
import { updatePackageJsonPins } from '../../../scripts/update/dep/bump-package-json.mts'
import { planAndApplyRepoUpdates } from '../../../scripts/update/dep/bump-repo.mts'
import { syncRepoSoakBlock } from '../../../scripts/update/dep/bump-soak.mts'
import { selectVerifyCommand } from '../../../scripts/update/dep/bump-verify.mts'
import { evaluateNodeSecurity } from '../../../scripts/update/node/security/workflows.mts'
import { rewriteWorkflowPnpmPinsText } from '../../../scripts/update/pnpm/migrate-workspace-workflows.mts'
import {
  discoverAdoptedRepos,
  resolveRepoDisplayName,
} from '../../../scripts/pulk/adopted-discover.mts'
import { inspectAdoptedPreCommitHook } from '../../../scripts/pulk/adopted-hooks.mts'
import {
  loadCanonicalCatalog,
  loadCanonicalCatalogHolds,
} from '../../../scripts/pulk/adopted.mts'

function makeTar(
  dir: string,
  name: string,
  files: Record<string, string>,
): string {
  const stage = mkdtempSync(path.join(dir, 'tar-stage-'))
  const pkgRoot = path.join(stage, 'package')
  mkdirSync(pkgRoot, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(pkgRoot, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  const tgz = path.join(dir, name)
  const res = spawnSync('tar', ['-czf', tgz, '-C', stage, 'package'], {
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  return tgz
}

test('check-package-artifact covers README pin assertions, missing pack output, no-cli smoke, and non-package dirs', t => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pulk-cpa-99-')))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const binDir = path.join(tmp, 'bin')
  const pkgDir = path.join(tmp, 'pkg')
  const outDir = path.join(tmp, 'out')
  mkdirSync(binDir, { recursive: true })
  mkdirSync(pkgDir, { recursive: true })
  mkdirSync(outDir, { recursive: true })

  // 1. pnpm pack exits 0 without writing tarball -> lines 286-289
  const pnpmNoop = path.join(binDir, 'pnpm')
  writeFileSync(pnpmNoop, '#!/bin/sh\nexit 0\n', 'utf8')
  chmodSync(pnpmNoop, 0o755)
  writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/demo',
      version: '1.2.3',
      repository: { url: 'https://github.com/acme/demo.git' },
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
  )
  writeFileSync(path.join(pkgDir, 'README.md'), '# Demo\n')
  assert.throws(
    () =>
      packPackageTarball(pkgDir, outDir, {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      }),
    /Expected non-empty tarball/,
  )

  // 2. Packed README still contains unpinned HEAD ref -> lines 232-235
  const unpinnedTar = makeTar(tmp, 'unpinned-src.tgz', {
    'package.json': JSON.stringify({
      name: '@pulk/demo',
      version: '1.2.3',
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
    'README.md':
      '# Demo\n![](https://raw.githubusercontent.com/acme/demo/HEAD/assets/logo.svg)\n',
    LICENSE: 'MIT\n',
    'dist/index.cjs': 'module.exports = {}\n',
  })
  writeFileSync(
    pnpmNoop,
    `#!/bin/sh\ncp "${unpinnedTar}" "${path.join(outDir, 'pulk-demo-1.2.3.tgz')}"\n`,
    'utf8',
  )
  chmodSync(pnpmNoop, 0o755)
  assert.throws(
    () =>
      packPackageTarball(pkgDir, outDir, {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      }),
    /retains unpinned HEAD ref/,
  )

  // 3. README had asset ref, but packed README doesn't pin to releaseTag -> lines 241-244
  writeFileSync(
    path.join(pkgDir, 'README.md'),
    '# Demo\n![](https://raw.githubusercontent.com/acme/demo/HEAD/assets/logo.svg)\n',
  )
  const wrongTagTar = makeTar(tmp, 'wrongtag-src.tgz', {
    'package.json': JSON.stringify({
      name: '@pulk/demo',
      version: '1.2.3',
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
    'README.md':
      '# Demo\n![](https://raw.githubusercontent.com/acme/demo/v0.0.1/assets/logo.svg)\n',
    LICENSE: 'MIT\n',
    'dist/index.cjs': 'module.exports = {}\n',
  })
  writeFileSync(
    pnpmNoop,
    `#!/bin/sh\ncp "${wrongTagTar}" "${path.join(outDir, 'pulk-demo-1.2.3.tgz')}"\n`,
    'utf8',
  )
  chmodSync(pnpmNoop, 0o755)
  assert.throws(
    () =>
      packPackageTarball(pkgDir, outDir, {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      }),
    /does not pin asset refs/,
  )
})

test('cover/badges covers picture whitespace/overlap, missing batch outcome, and default specs fallback', async t => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pulk-bdg-99-')))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Unclosed <picture> with markdown image and trailing whitespace -> lines 318, 320-321, 323-324
  const unclosed = '# T\n\n<picture>![cov](coverage.svg)   \n'
  const updatedUnclosed = updateReadmeBadgeWithMarkdownAst(
    unclosed,
    '<img src="new.svg">',
  )
  assert.ok(updatedUnclosed.includes('new.svg'))

  // Overlapping edits inside one <picture> -> lines 398-399
  const overlapping =
    '# T\n\n<picture><img src="coverage.svg"><img src="coverage.svg"></picture>\n'
  const updatedOverlap = updateReadmeBadgeWithMarkdownAst(
    overlapping,
    '<img src="new.svg">',
  )
  assert.ok(updatedOverlap.includes('new.svg'))

  // Default specs fallback in runCoverageBadgesAsync -> lines 676-678
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      name: 'demo',
      repository: { url: 'https://github.com/acme/demo.git' },
    }),
  )
  const asyncRes = await runCoverageBadgesAsync(tmp, true, {
    runner: async () => ({ status: 1, stdout: '', stderr: '' }),
  })
  assert.equal(asyncRes.ok, false)
})

test('adopted-discover, adopted-hooks, adopted, and readme/review cover fallback and edge paths', t => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pulk-adp-99-')))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Missing canonical workspace -> adopted.mts lines 73-74, 87-88
  assert.deepEqual(loadCanonicalCatalog(tmp), {})
  assert.deepEqual(loadCanonicalCatalogHolds(tmp), {})

  // Unreadable .git/config and Cargo.toml (directories) + repository object -> adopted-discover 78-79, 93-94, 111
  const repoA = path.join(tmp, 'repo-a')
  mkdirSync(path.join(repoA, '.git', 'config'), { recursive: true })
  mkdirSync(path.join(repoA, 'Cargo.toml'), { recursive: true })
  assert.equal(
    resolveRepoDisplayName(repoA, 'repo-a', {
      name: '@scope/pkg',
      repository: { url: 'https://github.com/org/obj-repo.git' },
    }),
    'obj-repo',
  )
  assert.equal(resolveRepoDisplayName(repoA, 'repo-a', undefined), 'repo-a')

  // Invalid package.json -> readJsonSafe catch (adopted-discover 150-151)
  const parentDir = path.join(tmp, 'workspace')
  const repoBadJson = path.join(parentDir, 'bad-json')
  mkdirSync(path.join(repoBadJson, '.git'), { recursive: true })
  mkdirSync(path.join(repoBadJson, '.pulk'), { recursive: true })
  writeFileSync(path.join(repoBadJson, '.pulk', 'snippets.lock.json'), '{}\n')
  writeFileSync(path.join(repoBadJson, 'package.json'), '{not-json')
  const discovered = discoverAdoptedRepos({
    baseDir: parentDir,
    excludeDir: path.join(parentDir, 'pulk'),
  })
  assert.equal(discovered.length, 1)

  // adopted-hooks: .git/config as directory (116-117) and broken symlink hook (146-147)
  const repoHook = path.join(tmp, 'repo-hook')
  mkdirSync(path.join(repoHook, '.git', 'config'), { recursive: true })
  mkdirSync(path.join(repoHook, '.githooks'), { recursive: true })
  symlinkSync(
    path.join(repoHook, 'does-not-exist'),
    path.join(repoHook, '.githooks', 'pre-commit'),
  )
  const hookRes = inspectAdoptedPreCommitHook({
    name: 'repo-hook',
    dirName: 'repo-hook',
    dir: repoHook,
  })
  assert.equal(hookRes.needsChmod, false)

  // readme/review: packages/ dir with a subdir missing package.json/README.md -> lines 232-233
  const revRoot = path.join(tmp, 'rev-root')
  mkdirSync(path.join(revRoot, 'packages', 'skip-me'), { recursive: true })
  writeFileSync(
    path.join(revRoot, 'package.json'),
    JSON.stringify({ name: 'root-pkg', version: '1.0.0' }),
  )
  writeFileSync(path.join(revRoot, 'README.md'), '# Root\n')
  const entries = collectReadmeEntries({ repoRoot: revRoot })
  assert.equal(entries.length, 1)
})

test('dep bump helpers, workflow migration, security workflows, native-packages, dogfood, and fallback cover tail lines', t => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pulk-dep-99-')))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // bump-soak: missing header (419-420), malformed repo specs (29-30, 38-39)
  assert.equal(
    syncRepoSoakBlock('packages:\n  - packages/*\n', new Set(['foo']), {
      needsSoakExclude: true,
      soakEntries: ['foo@1.0.0'],
      publishedDate: '2026-12-20',
      removableDate: '2026-12-27',
    }),
    'packages:\n  - packages/*\n',
  )
  const soakOut = syncRepoSoakBlock(
    'minimumReleaseAgeExclude:\n  - no-at-sign\n  - "foo@"\n',
    new Set(['foo']),
    {
      needsSoakExclude: true,
      soakEntries: ['foo@2.0.0'],
      publishedDate: '2026-12-20',
      removableDate: '2026-12-27',
    },
  )
  assert.ok(soakOut.includes('foo@2.0.0'))

  // bump-package-json: non-semver allowedVersions range falling back to exactBranchRe (49-50, 56-57)
  const pkgUpdate = updatePackageJsonPins(
    JSON.stringify({
      name: 'demo',
      pnpm: {
        peerDependencyRules: { allowedVersions: { foo: 'not-semver || 2.x' } },
      },
    }),
    'foo',
    '2.5.0',
  )
  assert.equal(pkgUpdate.changed, false)

  // bump-verify: non-repository-commands test script (74) and workspace member with placeholder test (110, 116-117)
  const verifyRepo1 = path.join(tmp, 'verify-1')
  mkdirSync(verifyRepo1, { recursive: true })
  writeFileSync(
    path.join(verifyRepo1, 'package.json'),
    JSON.stringify({ name: 'v1', scripts: { test: 'node --test' } }),
  )
  assert.deepEqual(selectVerifyCommand(verifyRepo1), ['pnpm', ['test']])
  const verifyRepo2 = path.join(tmp, 'verify-2')
  mkdirSync(path.join(verifyRepo2, 'packages', 'm1'), { recursive: true })
  writeFileSync(
    path.join(verifyRepo2, 'package.json'),
    JSON.stringify({ name: 'v2', scripts: {} }),
  )
  writeFileSync(
    path.join(verifyRepo2, 'pnpm-workspace.yaml'),
    'packages:\n  - packages/*\n',
  )
  writeFileSync(
    path.join(verifyRepo2, 'packages', 'm1', 'package.json'),
    JSON.stringify({
      name: '@v2/m1',
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
    }),
  )
  assert.equal(selectVerifyCommand(verifyRepo2), undefined)

  // bump-repo: missing root package.json (43-44) and corrupt root package.json (51-52)
  const noPkgRepo = path.join(tmp, 'no-pkg')
  mkdirSync(noPkgRepo, { recursive: true })
  const noopRun = () => ({ status: 0, output: '' })
  const planNoPkg = planAndApplyRepoUpdates({
    repoName: 'no-pkg',
    repoDir: noPkgRepo,
    release: {
      pkg: 'foo',
      version: '1.0.0',
      familyNames: new Set(['foo']),
      needsSoakExclude: false,
    },
    apply: false,
    allowDowngrade: false,
    allowPatched: false,
    skipInstall: true,
    skipVerify: true,
    runCommand: noopRun,
  })
  assert.equal(planNoPkg.applied, false)
  writeFileSync(path.join(noPkgRepo, 'package.json'), '{bad-json')
  assert.throws(
    () =>
      planAndApplyRepoUpdates({
        repoName: 'no-pkg',
        repoDir: noPkgRepo,
        release: {
          pkg: 'foo',
          version: '1.0.0',
          familyNames: new Set(['foo']),
          needsSoakExclude: false,
        },
        apply: false,
        allowDowngrade: false,
        allowPatched: false,
        skipInstall: true,
        skipVerify: true,
        runCommand: noopRun,
      }),
    SyntaxError,
  )

  // migrate-workspace-workflows: bare `-` step followed by indented property (387-388)
  const wfRes = rewriteWorkflowPnpmPinsText(
    [
      'jobs:',
      '  test:',
      '    steps:',
      '      -',
      '        uses: pnpm/action-setup@v4',
      '        with:',
      '          version: 10.0.0',
      '',
    ].join('\n'),
  )
  assert.equal(wfRes.changed, true)

  // update/node/security/workflows: advisory without releaseDate (50-51)
  const secRepo = path.join(tmp, 'sec-repo')
  mkdirSync(path.join(secRepo, '.github', 'workflows'), { recursive: true })
  writeFileSync(
    path.join(secRepo, '.github', 'workflows', 'ci.yml'),
    'jobs:\n  t:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22.10.0\n',
  )
  const secResult = evaluateNodeSecurity(
    secRepo,
    {
      index: new Map(),
      schedule: new Map(),
      advisories: [
        {
          slug: 'demo',
          title: 'Upcoming security release',
          url: 'https://nodejs.org/en/blog/vulnerability/demo',
          status: 'upcoming',
          releaseDate: undefined,
          affectedMajors: [22],
        },
      ],
    },
    '2026-12-22',
  )
  assert.equal(secResult.updateCount, 0)

  // publish/native-packages: missing root LICENSE (183-184)
  const natRepo = path.join(tmp, 'nat-repo')
  const natIn = path.join(natRepo, 'in', 'darwin-arm64')
  mkdirSync(natIn, { recursive: true })
  mkdirSync(path.join(natRepo, 'packages', 'guard'), {
    recursive: true,
  })
  mkdirSync(path.join(natRepo, 'packages', 'check'), { recursive: true })
  writeFileSync(path.join(natIn, 'pulk-guard'), 'bin')
  writeFileSync(
    path.join(natRepo, 'package.json'),
    JSON.stringify({ name: '@pulk/cli', version: '0.1.0' }),
  )
  writeFileSync(
    path.join(natRepo, 'packages', 'guard', 'package.json'),
    JSON.stringify({ name: '@pulk/guard', version: '0.1.0' }),
  )
  writeFileSync(
    path.join(natRepo, 'packages', 'check', 'package.json'),
    JSON.stringify({ name: '@pulk/check', version: '0.1.0' }),
  )
  assert.throws(
    () =>
      stageNativePackages({
        repoRoot: natRepo,
        inputDir: path.join(natRepo, 'in'),
        outDir: path.join(natRepo, 'out'),
      }),
    /Missing root LICENSE/,
  )

  // testing/node-modules-source-fallback: no package.json up to fs root (26-27, 218-219)
  const noPkgFile = path.join(tmp, 'node_modules', 'orphan-pkg', 'index.mts')
  mkdirSync(path.dirname(noPkgFile), { recursive: true })
  writeFileSync(noPkgFile, 'export const x = 1\n')
  assert.equal(
    resolveNodeModulesFallback('orphan-pkg', pathToFileURL(noPkgFile).href, [
      'import',
    ]),
    undefined,
  )

  // quality/dogfood: checkSourceInvariants failure (101-106)
  const badDog = path.join(tmp, 'bad-dog')
  mkdirSync(path.join(badDog, 'src', 'pulk'), { recursive: true })
  mkdirSync(path.join(badDog, 'packages', 'lint', 'settings'), {
    recursive: true,
  })
  mkdirSync(path.join(badDog, 'packages', 'fmt', 'settings'), {
    recursive: true,
  })
  const passBin = path.join(tmp, 'pass-bin')
  writeFileSync(passBin, '#!/bin/sh\nexit 0\n', 'utf8')
  chmodSync(passBin, 0o755)
  writeFileSync(path.join(badDog, '.oxlintrc.json'), '{}\n')
  writeFileSync(path.join(badDog, '.oxfmtrc.json'), '{}\n')
  writeFileSync(
    path.join(badDog, 'packages', 'lint', 'settings', 'oxlintrc.json'),
    '{}\n',
  )
  writeFileSync(
    path.join(badDog, 'packages', 'fmt', 'settings', 'oxfmtrc.json'),
    '{}\n',
  )
  writeFileSync(
    path.join(badDog, 'src', 'pulk', 'bad.mts'),
    'export const x = eval("1")\n',
  )
  assert.throws(
    () => lintAuthored({ root: badDog, oxlint: passBin, oxfmt: passBin }),
    /Source invariants lint failed/,
  )
})

test('quality/image/optim/png exercises default oxipng runner path via fake PATH binary', t => {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'pulk-png-99-')))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const binDir = path.join(tmp, 'bin')
  mkdirSync(binDir, { recursive: true })
  const fakeOxipng = path.join(binDir, 'oxipng')
  writeFileSync(fakeOxipng, '#!/bin/sh\nexit 0\n', 'utf8')
  chmodSync(fakeOxipng, 0o755)

  // Minimal 1x1 PNG
  const pngPath = path.join(tmp, 'tiny.png')
  writeFileSync(
    pngPath,
    Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex',
    ),
  )

  const pngModUrl = pathToFileURL(
    path.resolve('scripts/quality/image/optim/png.mts'),
  ).href
  const res = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `const { optimizePngAsset } = await import(${JSON.stringify(pngModUrl)}); await optimizePngAsset(${JSON.stringify(pngPath)}, { fix: true });`,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env['PATH'] ?? ''}`,
      },
    },
  )
  assert.equal(res.status, 0, res.stderr)
})

const execFileAsync = promisify(execFile)

test('CLI --describe probes verify SCRIPT_META contract across scripts/**', async () => {
  const scripts = [
    'scripts/cover/scripts-floor.mts',
    'scripts/cover/audit.mts',
    'scripts/cover/hooks.mts',
    'scripts/cover/native.mts',
    'scripts/ci/native-binaries.mts',
    'scripts/ci/publish-pulk.mts',
    'scripts/ci/security-snapshots.mts',
    'scripts/ci/tune-linux-runner.mts',
    'scripts/github/actions-lock.mts',
    'scripts/github/bugbot-threads.mts',
    'scripts/quality/sec/probe.mts',
    'scripts/quality/sec/dependabot.mts',
    'scripts/testing/run-matrix.mts',
    'scripts/quality/image/optim/svg.mts',
    'scripts/quality/image/optim/run.mts',
    'scripts/quality/secret/report.mts',
    'scripts/ci/ship/branch.mts',
    'scripts/publish/jouet-bundle.mts',
    'scripts/catalog/index/cli.mts',
  ]
  assert.match(
    buildArchetypeProposedReadme({
      pkg: { name: '@pulk/guard-darwin-arm64' },
      archetype: 'native-leaf',
    }),
    /Native binary for this platform/,
  )
  const results = await Promise.all(
    scripts.map(async rel => {
      const { stdout } = await execFileAsync(
        process.execPath,
        [path.resolve(rel), '--describe'],
        { encoding: 'utf8', timeout: 15_000 },
      )
      return { rel, stdout: stdout.trim() }
    }),
  )
  assert.equal(results.length, scripts.length)
  for (const { rel, stdout } of results) {
    assert.ok(
      stdout.length > 0,
      `${rel} --describe must return non-empty output`,
    )
  }
})

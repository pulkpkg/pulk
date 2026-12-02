import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  buildWorkspacePackage,
  discoverWorkspacePackagePlans,
} from '../../../scripts/build/packages.mts'
import {
  inspectPackedTarball,
  verifyUnpackedWorkspaceArtifacts,
} from '../../../scripts/publish/check-package-artifact.mts'
import { optimizePngAsset } from '../../../scripts/quality/image/optim/png.mts'
import { resolveSoakedPatchFromTimes } from '../../../scripts/quality/sec/soak.mts'
import {
  parseVulnerabilityRss,
  parseVulnerabilityRssAdvisories,
} from '../../../scripts/update/node/security/advisories.mts'
import {
  detectUnpublishedWorkspaceOptionalDeps,
  injectOptionalDepOverrides,
} from '../../../scripts/update/pnpm/migrate-workspace-optional.mts'
import { discoverAdoptedRepos } from '../../../scripts/pulk/adopted-discover.mts'
import { parseYamlFlowItems } from '../../../scripts/pulk/workspace-packages.mts'

function makeTar(
  rootDir: string,
  name: string,
  files: Record<string, string>,
): string {
  const stage = mkdtempSync(path.join(rootDir, 'st-'))
  const pkgRoot = path.join(stage, 'package')
  mkdirSync(pkgRoot, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(pkgRoot, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  const tarPath = path.join(rootDir, name)
  const res = spawnSync('tar', ['-czf', tarPath, '-C', stage, 'package'], {
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  return tarPath
}

test('publish/check-package-artifact covers missing export target, bad tar, bin smoke errors, and @pulk/cli packslip errors', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-art-99-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Corrupt tarball triggers runCommandChecked error
  const badTar = path.join(tmp, 'corrupt.tgz')
  writeFileSync(badTar, 'not a gzip tarball')
  assert.throws(
    () =>
      inspectPackedTarball(badTar, {
        name: '@pulk/demo',
        version: '0.1.0',
        pkgDir: tmp,
      }),
    /failed \(status/,
  )

  // Missing export target + non-object export entry
  const missExpTar = makeTar(tmp, 'miss-exp.tgz', {
    'package.json': JSON.stringify({
      name: '@pulk/demo',
      version: '0.1.0',
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: {
        './package.json': './package.json',
        './bad': null,
        '.': { default: './dist/missing.cjs' },
      },
    }),
    'README.md': '# Demo\n',
    LICENSE: 'MIT\n',
    'dist/index.cjs': 'module.exports = {}\n',
  })
  assert.throws(
    () =>
      inspectPackedTarball(missExpTar, {
        name: '@pulk/demo',
        version: '0.1.0',
        pkgDir: tmp,
      }),
    /is missing from/,
  )

  const mkStub = (name: string, code: string, bin?: Record<string, string>) =>
    inspectPackedTarball(
      makeTar(tmp, `${name.replace('@pulk/', '')}.tgz`, {
        'package.json': JSON.stringify({
          name,
          version: '0.1.0',
          ...(bin ? { bin } : {}),
          files: ['dist'],
          publishConfig: { access: 'public', provenance: true },
          exports: {
            './package.json': './package.json',
            '.': { default: './dist/index.cjs' },
          },
        }),
        'README.md': '# Stub\n',
        LICENSE: 'MIT\n',
        'dist/index.cjs': code,
        ...(bin
          ? { 'dist/bin.cjs': '#!/usr/bin/env node\nconsole.log("ok")\n' }
          : {}),
      }),
      { name, version: '0.1.0', pkgDir: tmp },
    )

  const sharedStubs = [
    mkStub(
      '@pulk/sec/purl',
      'exports.PackageURL = { fromString: s => ({ toString: () => s }) }\n',
    ),
    mkStub(
      '@pulk/sec/bom',
      'exports.getSbomCapabilities = () => ({ formats: ["cyclonedx"] })\n',
      { 'pulk-bom': './dist/bin.cjs' },
    ),
    mkStub(
      '@pulk/core-security-scanner',
      'exports.scanner = (globalThis.__PULK_S ||= { id: 1 })\n',
    ),
    mkStub(
      '@pulk/bun-security-scanner',
      'exports.scanner = (globalThis.__PULK_S ||= { id: 1 })\n',
    ),
    mkStub(
      '@pulk/aube-security-scanner',
      'exports.scanner = (globalThis.__PULK_S ||= { id: 1 })\n',
    ),
    mkStub('@pulk/prim', 'exports.lintSource = () => []\n', {
      'pulk-prim': './dist/bin.cjs',
    }),
  ]

  const dummyCli = makeTar(tmp, 'dummy-cli.tgz', {
    'package.json': JSON.stringify({
      name: '@pulk/cli',
      version: '0.1.0',
      bin: {
        pulk: './dist/bin/pulk.cjs',
        'pulk-mcp': './dist/bin/pulk-mcp.cjs',
      },
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
    'README.md': '# CLI\n',
    LICENSE: 'MIT\n',
    'dist/bin/pulk.cjs': '#!/usr/bin/env node\nconsole.log("pulk help")\n',
    'dist/bin/pulk-mcp.cjs':
      '#!/usr/bin/env node\nconsole.log("pulk-mcp help")\n',
    'dist/scripts/registry/npm/scan/run.cjs':
      'exports.preflightPulkScanAuth = () => ({ ok: true })\n',
  })
  const dummyCliRec = inspectPackedTarball(dummyCli, {
    name: '@pulk/cli',
    version: '0.1.0',
    pkgDir: tmp,
  })

  // @pulk/guard missing bin in verifyUnpackedWorkspaceArtifacts
  const guardNoBin = makeTar(tmp, 'guard-nobin.tgz', {
    'package.json': JSON.stringify({
      name: '@pulk/guard',
      version: '0.1.0',
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
    'README.md': '# Guard\n',
    LICENSE: 'MIT\n',
    'dist/index.cjs': 'module.exports = {}\n',
  })
  const guardNoBinRec = inspectPackedTarball(guardNoBin, {
    name: '@pulk/guard',
    version: '0.1.0',
    pkgDir: tmp,
  })
  assert.throws(
    () =>
      verifyUnpackedWorkspaceArtifacts([
        ...sharedStubs,
        dummyCliRec,
        guardNoBinRec,
      ]),
    /Missing bin/,
  )

  // @pulk/guard string bin returning mismatched stdout
  const guardBadOut = makeTar(tmp, 'guard-badout.tgz', {
    'package.json': JSON.stringify({
      name: '@pulk/guard',
      version: '0.1.0',
      bin: './dist/bin.cjs',
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
    'README.md': '# Guard\n',
    LICENSE: 'MIT\n',
    'dist/bin.cjs': '#!/usr/bin/env node\nconsole.log("unexpected")\n',
  })
  const guardBadOutRec = inspectPackedTarball(guardBadOut, {
    name: '@pulk/guard',
    version: '0.1.0',
    pkgDir: tmp,
  })
  assert.throws(
    () =>
      verifyUnpackedWorkspaceArtifacts([
        ...sharedStubs,
        dummyCliRec,
        guardBadOutRec,
      ]),
    /output mismatch/,
  )

  // @pulk/cli with wrong packslip-verify.mjs SHA-256
  const cliBadHash = makeTar(tmp, 'cli-badhash.tgz', {
    'package.json': JSON.stringify({
      name: '@pulk/cli',
      version: '0.1.0',
      bin: {
        pulk: './dist/bin/pulk.cjs',
        'pulk-mcp': './dist/bin/pulk-mcp.cjs',
      },
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
    'README.md': '# CLI\n',
    LICENSE: 'MIT\n',
    'dist/bin/pulk.cjs': '#!/usr/bin/env node\nconsole.log("pulk help")\n',
    'dist/bin/pulk-mcp.cjs':
      '#!/usr/bin/env node\nconsole.log("pulk-mcp help")\n',
    'dist/scripts/registry/npm/scan/run.cjs':
      'exports.preflightPulkScanAuth = () => ({ ok: true })\n',
    'dist/scripts/setup/jouet.cjs': 'console.log("help")\n',
    'dist/scripts/setup/vendor/packslip-verify.mjs': '// tampered\n',
  })
  const cliBadHashRec = inspectPackedTarball(cliBadHash, {
    name: '@pulk/cli',
    version: '0.1.0',
    pkgDir: tmp,
  })
  assert.throws(
    () => verifyUnpackedWorkspaceArtifacts([...sharedStubs, cliBadHashRec]),
    /packslip-verify\.mjs SHA-256 mismatch/,
  )
})

test('update/pnpm/migrate-workspace-optional covers napi binaryName, lockfile break, unnamed pkg, and plain values', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-opt-99-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, 'packages/napi-pkg'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/unnamed'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/missing-pkg'), { recursive: true })

  writeFileSync(
    path.join(tmp, 'pnpm-lock.yaml'),
    "lockfileVersion: '9.0'\npackages:\n  'other@1.0.0':\n    resolution: {}\nsnapshots:\n  other@1.0.0: {}\n",
  )
  writeFileSync(
    path.join(tmp, 'packages/napi-pkg/package.json'),
    JSON.stringify({
      name: '@pulk/host',
      version: '0.1.0',
      napi: { binaryName: 'native-bin' },
      optionalDependencies: {
        '@pulk/native-bin-linux-x64': '0.1.0',
        'unrelated-dep': '1.0.0',
      },
    }),
  )
  writeFileSync(
    path.join(tmp, 'packages/unnamed/package.json'),
    JSON.stringify({
      optionalDependencies: { foo: '1.0.0' },
    }),
  )

  const found = detectUnpublishedWorkspaceOptionalDeps(
    tmp,
    "packages:\n  - 'packages/*'\n",
  )
  assert.deepEqual(found, ['@pulk/native-bin-linux-x64'])

  const plainFlow = injectOptionalDepOverrides(
    'overrides: { plain: 1.0.0 }\n',
    ['@pulk/native-bin-linux-x64'],
  )
  assert.match(plainFlow.updated, /plain: 1\.0\.0/)
})

test('update/node/security/advisories covers missing XML tag, non-date title, invalid month, and released security date', () => {
  const items = parseVulnerabilityRss(
    '<rss><channel><item><title>Security Update</title><link>https://nodejs.org/en/blog/vulnerability/sec-1</link></item></channel></rss>',
  )
  assert.equal(items.length, 1)
  assert.equal(items[0]?.pubDate, '')

  const distIdx = new Map([
    [
      24,
      {
        major: 24,
        latestStable: undefined,
        latestSecurityStable: undefined,
        latestPrerelease: undefined,
        latestSecurityPrerelease: undefined,
        allVersions: [
          {
            version: '24.2.0',
            major: 24,
            date: '2026-05-12',
            lts: false as const,
            security: true,
            prerelease: false,
          },
        ],
      },
    ],
  ])
  const advs = parseVulnerabilityRssAdvisories(
    [
      {
        title: 'No Date Here',
        link: 'https://nodejs.org/en/blog/vulnerability/no-date',
        pubDate: '',
        slug: 'no-date',
      },
      {
        title: 'Tuesday, Smarch 12, 2026 Security Releases',
        link: 'https://nodejs.org/en/blog/vulnerability/bad-month',
        pubDate: '',
        slug: 'bad-month',
      },
      {
        title: 'Tuesday, May 12, 2026 Security Releases',
        link: 'https://nodejs.org/en/blog/vulnerability/may-12',
        pubDate: '',
        slug: 'may-12',
      },
    ],
    distIdx,
    new Map(),
    '2026-05-12',
  )
  assert.equal(advs.length, 0)
})

test('build/packages covers package without expectedTypeOutputs and nested src/ dts emission', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-pkgs-nodts-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const pkgA = path.join(tmp, 'packages/no-types')
  mkdirSync(path.join(pkgA, 'src'), { recursive: true })
  writeFileSync(path.join(pkgA, 'src/index.mts'), 'export const v = 1\n')
  writeFileSync(
    path.join(pkgA, 'package.json'),
    JSON.stringify({
      name: '@pulk/no-types',
      version: '0.1.0',
      exports: {
        '.': { source: './src/index.mts', default: './dist/index.cjs' },
      },
    }),
  )
  const pkgB = path.join(tmp, 'packages/nested-types')
  mkdirSync(path.join(pkgB, 'src'), { recursive: true })
  writeFileSync(
    path.join(pkgB, 'src/index.mts'),
    'export const v: number = 2\n',
  )
  writeFileSync(
    path.join(pkgB, 'package.json'),
    JSON.stringify({
      name: '@pulk/nested-types',
      version: '0.1.0',
      exports: {
        '.': {
          source: './src/index.mts',
          default: './dist/src/index.cjs',
          types: './dist/src/index.d.cts',
        },
      },
    }),
  )

  for (const plan of discoverWorkspacePackagePlans(tmp)) {
    const res = await buildWorkspacePackage(plan, process.cwd())
    assert.ok(res.files >= 1)
  }
})

test('CLI --describe probes and misc helpers cover remaining small branches', async t => {
  // Fast --describe subprocess probes cover isMainModule entry guards
  for (const script of [
    'scripts/build/packages.mts',
    'scripts/build/prim.mts',
    'scripts/cover/all.mts',
    'scripts/cover/badges.mts',
    'scripts/cover/native.mts',
    'scripts/publish/check-package-artifact.mts',
    'scripts/publish/native-packages.mts',
    'scripts/quality/lint.mts',
    'scripts/audit/reports/readme/review.mts',
    'scripts/quality/sec/soak.mts',
  ]) {
    const res = spawnSync(process.execPath, [script, '--describe'], {
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, `${script}: ${res.stderr}`)
  }

  // npm-soak-target invalid minVersion & invalid date entries
  const badMin = resolveSoakedPatchFromTimes('demo', 'not-semver', {})
  assert.equal(badMin.ok, false)
  const badTime = resolveSoakedPatchFromTimes('demo', '1.0.0', {
    '1.0.0': 'not-a-date',
    '1.0.1-alpha.1': '2020-01-01T00:00:00Z',
  })
  assert.equal(badTime.ok, false)

  // workspace-packages braced flow item
  assert.deepEqual(parseYamlFlowItems('apps/{a,b}, tools'), [
    'apps/{a,b}',
    'tools',
  ])

  // adopted-discover Cargo.toml and git remote name fallbacks
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-disc-99-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const rCargo = path.join(tmp, 'dir-cargo')
  mkdirSync(path.join(rCargo, '.pulk'), { recursive: true })
  writeFileSync(
    path.join(rCargo, 'Cargo.toml'),
    '[package]\nname = "cargo-name"\n',
  )
  const rGit = path.join(tmp, 'dir-git')
  mkdirSync(path.join(rGit, '.pulk'), { recursive: true })
  mkdirSync(path.join(rGit, '.git'), { recursive: true })
  writeFileSync(
    path.join(rGit, '.git/config'),
    '[remote "origin"]\n  url = https://github.com/org/git-repo.git\n',
  )
  const discovered = discoverAdoptedRepos({
    baseDir: tmp,
    excludeDir: path.join(tmp, 'none'),
  })
  assert.ok(discovered.some(r => r.name === 'cargo-name'))
  assert.ok(discovered.some(r => r.name === 'git-repo'))

  // quality/image/optim/png: oxipng candidate missing file & failing similarity
  const pngFile = path.join(tmp, 'sample.png')
  writeFileSync(pngFile, Buffer.alloc(100, 1))
  const fakeSlimdeerRun = (args: readonly string[]) => {
    const outIdx = args.indexOf('-o')
    const outPath = outIdx >= 0 ? args[outIdx + 1] : args.at(-1)
    if (outPath) {
      writeFileSync(outPath, Buffer.alloc(200, 2))
    }
    return { status: 0, stdout: '', stderr: '' } as never
  }
  await optimizePngAsset(pngFile, {
    run: fakeSlimdeerRun,
    runOxipng: () => ({ status: 0, stdout: '', stderr: '' }) as never,
  })
  await optimizePngAsset(pngFile, {
    run: fakeSlimdeerRun,
    runOxipng: (args: readonly string[]) => {
      const outIdx = args.indexOf('--out')
      if (outIdx >= 0 && args[outIdx + 1]) {
        writeFileSync(args[outIdx + 1]!, Buffer.alloc(50, 3))
      }
      return { status: 0, stdout: '', stderr: '' } as never
    },
    compare: async () => ({
      rgb: 0.5,
      alpha: 0.5,
      pixelDiffs: 100,
      width: 10,
      height: 10,
    }),
  })
})

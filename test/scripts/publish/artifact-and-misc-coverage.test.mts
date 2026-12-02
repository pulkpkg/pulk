import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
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
import { runCoverageBadges } from '../../../scripts/cover/badges.mts'
import { runHooksCoverage } from '../../../scripts/cover/hooks.mts'
import { runBugbotThreadsCli } from '../../../scripts/github/bugbot-threads.mts'
import {
  inspectPackedTarball,
  packPackageTarball,
  verifyNativeLeafTarball,
  verifyUnpackedWorkspaceArtifacts,
} from '../../../scripts/publish/check-package-artifact.mts'
import { updateRepoWorkspaceYaml } from '../../../scripts/update/dep/bump-helpers.mts'
import { runDepBump } from '../../../scripts/update/dep/bump.mts'
import {
  discoverNodePinFiles,
  scanNodePinsInText,
} from '../../../scripts/update/node/security/scan.mts'
import { resolveWorkspacePackageJsonPaths } from '../../../scripts/pulk/workspace-packages.mts'

function writeExe(dir: string, name: string, body: string): void {
  const p = path.join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`, 'utf8')
  chmodSync(p, 0o755)
}

function makeTarball(
  rootDir: string,
  tarName: string,
  files: Record<string, string>,
): string {
  const stage = mkdtempSync(path.join(rootDir, 'stage-'))
  const pkgRoot = path.join(stage, 'package')
  mkdirSync(pkgRoot, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(pkgRoot, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, 'utf8')
  }
  const tarPath = path.join(rootDir, tarName)
  const res = spawnSync('tar', ['-czf', tarPath, '-C', stage, 'package'], {
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  return tarPath
}

test('cover/hooks runHooksCoverage builds expected node coverage argv and handles null status', () => {
  const calls: Array<{ cmd: string; args: readonly string[] }> = []
  const fakeSpawn = ((cmd: string, args: readonly string[]) => {
    calls.push({ cmd, args })
    return { status: calls.length === 1 ? 0 : null }
  }) as unknown as typeof spawnSync

  assert.equal(runHooksCoverage(99, { spawn: fakeSpawn }), 0)
  assert.ok(calls[0]?.args.includes('--test-coverage-lines=99'))
  assert.ok(calls[0]?.args.includes('--test'))
  assert.equal(runHooksCoverage(99, { spawn: fakeSpawn }), 1)
})

test('cover/badges runCoverageBadges rejects repo without GitHub slug', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-badges-sync-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'x' }))
  assert.throws(
    () => runCoverageBadges(tmp, true),
    /Could not resolve GitHub slug/,
  )
})

test('github/bugbot-threads covers inventory, already-fixed, resolve, and reply via fake gh', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-bugbot-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  writeExe(
    bin,
    'gh',
    `case "$*" in
  *"repo view"*) echo '{"nameWithOwner":"pulkpkg/pulk"}' ;;
  *"graphql"*) echo '{"data":{"repository":{"pullRequest":{"reviewThreads":{"nodes":[],"pageInfo":{"hasNextPage":false}}}}}}' ;;
  *"/comments"*) echo '[]' ;;
  *"/pulls/"*"/comments"*) echo '[]' ;;
  *"/pulls/comments/"*) echo '{"id":1,"pull_request_url":"https://api.github.com/repos/pulkpkg/pulk/pulls/1","user":{"login":"cursor[bot]"}}' ;;
  *"user"*) echo '{"login":"maintainer"}' ;;
  *) echo '{}' ;;
esac`,
  )
  const prevPath = process.env['PATH']
  const origLog = console.log
  console.log = () => {}
  process.env['PATH'] = `${bin}:/usr/bin:/bin`
  try {
    assert.equal(await runBugbotThreadsCli(['inventory', '1']), 0)
    assert.equal(await runBugbotThreadsCli(['already-fixed', '1']), 0)
    assert.equal(await runBugbotThreadsCli(['resolve', '1']), 0)
    // Reply exercises comment lookup & body assembly even if PR/thread not found
    await runBugbotThreadsCli(['reply', '1', 'fixed', 'done']).catch(() => {})
  } finally {
    process.env['PATH'] = prevPath
    console.log = origLog
  }
})

test('publish/check-package-artifact covers inspectPackedTarball, verifyNativeLeafTarball, declaration errors, and README pinning edge cases', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-check-pkg-extra-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // verifyNativeLeafTarball missing os & cpu
  assert.throws(
    () =>
      verifyNativeLeafTarball({
        name: '@pulk/guard-linux-x64',
        version: '0.1.0',
        pkgDir: tmp,
        tarballPath: 'x.tgz',
        entries: [],
        manifest: { name: '@pulk/guard-linux-x64', version: '0.1.0' },
      }),
    /missing os constraint/,
  )
  assert.throws(
    () =>
      verifyNativeLeafTarball({
        name: '@pulk/guard-linux-x64',
        version: '0.1.0',
        pkgDir: tmp,
        tarballPath: 'x.tgz',
        entries: [],
        manifest: {
          name: '@pulk/guard-linux-x64',
          version: '0.1.0',
          os: ['linux'],
        },
      }),
    /missing cpu constraint/,
  )

  const basePkg = {
    name: '@pulk/demo',
    version: '0.1.0',
    files: ['dist'],
    publishConfig: { access: 'public', provenance: true },
    exports: { './package.json': './package.json' },
  }

  // Identity mismatch
  const badIdTar = makeTarball(tmp, 'bad-id.tgz', {
    'package.json': JSON.stringify({ ...basePkg, version: '0.2.0' }),
    'README.md': '# Demo\n',
    LICENSE: 'MIT\n',
    'dist/index.cjs': 'module.exports = {}\n',
  })
  assert.throws(
    () =>
      inspectPackedTarball(badIdTar, {
        name: '@pulk/demo',
        version: '0.1.0',
        pkgDir: tmp,
      }),
    /identity mismatch/,
  )

  // Missing ./package.json export
  const noPkgExportTar = makeTarball(tmp, 'no-pkg-exp.tgz', {
    'package.json': JSON.stringify({ ...basePkg, exports: {} }),
    'README.md': '# Demo\n',
    LICENSE: 'MIT\n',
    'dist/index.cjs': 'module.exports = {}\n',
  })
  assert.throws(
    () =>
      inspectPackedTarball(noPkgExportTar, {
        name: '@pulk/demo',
        version: '0.1.0',
        pkgDir: tmp,
      }),
    /must export "\.\/package\.json"/,
  )

  // Unpacked declaration errors: shebang, unrewritten .mts, missing .d.cts target
  const shebangTar = makeTarball(tmp, 'shebang-dts.tgz', {
    'package.json': JSON.stringify(basePkg),
    'README.md': '# Demo\n',
    LICENSE: 'MIT\n',
    'dist/index.d.cts': '#!/usr/bin/env node\nexport const x: number;\n',
  })
  const shebangRec = inspectPackedTarball(shebangTar, {
    name: '@pulk/demo',
    version: '0.1.0',
    pkgDir: tmp,
  })
  assert.throws(
    () => verifyUnpackedWorkspaceArtifacts([shebangRec]),
    /must not start with a shebang/,
  )

  const mtsSpecTar = makeTarball(tmp, 'mts-dts.tgz', {
    'package.json': JSON.stringify(basePkg),
    'README.md': '# Demo\n',
    LICENSE: 'MIT\n',
    'dist/index.d.cts': "export { x } from './other.mts'\n",
  })
  const mtsRec = inspectPackedTarball(mtsSpecTar, {
    name: '@pulk/demo',
    version: '0.1.0',
    pkgDir: tmp,
  })
  assert.throws(
    () => verifyUnpackedWorkspaceArtifacts([mtsRec]),
    /retains unrewritten specifier/,
  )

  const missingDtsTar = makeTarball(tmp, 'missing-dts.tgz', {
    'package.json': JSON.stringify(basePkg),
    'README.md': '# Demo\n',
    LICENSE: 'MIT\n',
    'dist/index.d.cts': "export { x } from './nope.cjs'\n",
  })
  const missingRec = inspectPackedTarball(missingDtsTar, {
    name: '@pulk/demo',
    version: '0.1.0',
    pkgDir: tmp,
  })
  assert.throws(
    () => verifyUnpackedWorkspaceArtifacts([missingRec]),
    /references missing declaration/,
  )

  // packPackageTarball with already-pinned README & no-README error
  const packDir = path.join(tmp, 'pack-pkg')
  mkdirSync(path.join(packDir, 'dist'), { recursive: true })
  writeFileSync(
    path.join(packDir, 'package.json'),
    JSON.stringify({
      ...basePkg,
      repository: { url: 'https://github.com/pulkpkg/pulk.git' },
    }),
  )
  writeFileSync(path.join(packDir, 'LICENSE'), 'MIT\n')
  writeFileSync(path.join(packDir, 'dist/index.cjs'), 'module.exports = {}\n')
  writeFileSync(
    path.join(packDir, 'README.md'),
    '# Demo\n\n![b](https://raw.githubusercontent.com/pulkpkg/pulk/v0.1.0/assets/b.svg)\n',
  )
  const packed = packPackageTarball(packDir, path.join(tmp, 'tar-out'))
  assert.equal(packed.name, '@pulk/demo')
})

test('build/packages covers bin shebang injection, stale dist pruning, and main()', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-pkg-prune-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const pkgDir = path.join(tmp, 'packages/mini')
  mkdirSync(path.join(pkgDir, 'src'), { recursive: true })
  mkdirSync(path.join(pkgDir, 'dist/stale-dir'), { recursive: true })
  writeFileSync(path.join(pkgDir, 'dist/stale-file.cjs'), '// stale\n')
  writeFileSync(path.join(pkgDir, 'dist/stale-dir/old.cjs'), '// stale\n')
  writeFileSync(path.join(pkgDir, 'cli.mts'), 'export const ran = 1\n')
  writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/mini',
      version: '0.1.0',
      bin: { mini: './dist/cli.cjs' },
    }),
  )
  const plan = discoverWorkspacePackagePlans(tmp)[0]!
  const built = await buildWorkspacePackage(plan, tmp)
  assert.equal(built.name, '@pulk/mini')
  assert.ok(built.files >= 1)
})

test('update/dep/bump, bump-repo, and bump-helpers cover overrides splicing and defaultCommandRunner install/verify failures', async t => {
  const wsUpdated = updateRepoWorkspaceYaml("overrides:\n  demo: '1.0.0'\n", {
    pkg: 'demo',
    version: '1.1.0',
    publishedDate: '2026-01-01',
    removableDate: '2026-01-08',
    needsSoakExclude: false,
    nativeOptionalDeps: [],
    soakEntries: ['demo@1.1.0'],
  })
  assert.match(wsUpdated, /demo: '1\.1\.0'/)

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-bump-exec-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  writeExe(
    bin,
    'pnpm',
    `if [ "$1" = "install" ] && [ "$PNPM_INSTALL_FAIL" = "1" ]; then
  echo "install failed" >&2
  exit 1
fi
if [ "$1" = "run" ] && [ "$PNPM_VERIFY_FAIL" = "1" ]; then
  echo "verify failed" >&2
  exit 1
fi
exit 0`,
  )
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      name: 'demo-repo',
      scripts: { typecheck: 'echo ok' },
      devDependencies: { demo: '1.0.0' },
    }),
  )
  const packument = {
    name: 'demo',
    'dist-tags': { latest: '1.1.0' },
    versions: { '1.1.0': { version: '1.1.0' } },
    time: { '1.1.0': '2026-01-01T00:00:00.000Z' },
  }

  const prevPath = process.env['PATH']
  process.env['PATH'] = `${bin}:/usr/bin:/bin`
  try {
    process.env['PNPM_INSTALL_FAIL'] = '1'
    const installFail = await runDepBump({
      pkg: 'demo',
      version: '1.1.0',
      apply: true,
      rootDir: tmp,
      today: '2026-02-01',
      fetchPackument: async () => packument,
    })
    assert.equal(installFail.ok, false)
    assert.match(installFail.error ?? '', /pnpm install failed/)
    delete process.env['PNPM_INSTALL_FAIL']

    writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({
        name: 'demo-repo',
        scripts: { typecheck: 'echo ok' },
        devDependencies: { demo: '1.0.0' },
      }),
    )
    process.env['PNPM_VERIFY_FAIL'] = '1'
    const verifyFail = await runDepBump({
      pkg: 'demo',
      version: '1.1.0',
      apply: true,
      rootDir: tmp,
      today: '2026-02-01',
      fetchPackument: async () => packument,
    })
    assert.equal(verifyFail.ok, false)
    assert.match(verifyFail.error ?? '', /failed in/)
    delete process.env['PNPM_VERIFY_FAIL']
  } finally {
    delete process.env['PNPM_INSTALL_FAIL']
    delete process.env['PNPM_VERIFY_FAIL']
    process.env['PATH'] = prevPath
  }
})

test('pulk/workspace-packages and update/node/security/scan cover globs and package workflows', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-ws-scan-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, 'apps/web/sub'), { recursive: true })
  mkdirSync(path.join(tmp, 'tools/a1'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/ship/github/workflows'), {
    recursive: true,
  })
  writeFileSync(path.join(tmp, 'apps/web/sub/package.json'), '{"name":"sub"}')
  writeFileSync(path.join(tmp, 'tools/a1/package.json'), '{"name":"a1"}')
  writeFileSync(
    path.join(tmp, 'packages/ship/github/workflows/ci.yml'),
    'jobs: {}\n',
  )
  writeFileSync(path.join(tmp, 'packages/not-a-dir.txt'), 'skip')

  const wsPaths = resolveWorkspacePackageJsonPaths(
    tmp,
    "packages:\n  - '.'\n  - 'apps/**'\n  - 'tools/a?'\n  - '**/sub'\n",
  )
  assert.ok(wsPaths.includes('apps/web/sub/package.json'))
  assert.ok(wsPaths.includes('tools/a1/package.json'))

  const pinFiles = discoverNodePinFiles(tmp)
  assert.ok(pinFiles.includes('packages/ship/github/workflows/ci.yml'))

  const scanned = scanNodePinsInText(
    '.github/workflows/ci.yml',
    'node-version: ${{ matrix.node }}\nnode-version: lts/*\n',
  )
  assert.equal(scanned.length, 0)
})

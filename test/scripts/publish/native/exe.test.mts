import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { REPO_ROOT } from '../../../../.pulk/scripts/paths.mts'
import {
  detectCheckNativePlatformSlug,
} from '../../../../packages/check/native/resolve.mts'
import {
  buildPublishPlan,
  injectOptionalDependencies,
  NATIVE_PLATFORM_SPECS,
  NATIVE_PRODUCT_SPECS,
  stageNativePackages,
} from '../../../../scripts/publish/native-packages.mts'
import {
  cliPlatformPackageName,
  resolveCliNativeBinary,
} from '../../../../src/pulk/runtime/resolve-cli.mts'

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createFakeBinaries(inputDir: string): void {
  for (const spec of NATIVE_PLATFORM_SPECS) {
    const dir = path.join(inputDir, spec.slug)
    mkdirSync(dir, { recursive: true })
    for (const product of NATIVE_PRODUCT_SPECS) {
      for (const bin of product.binaries) {
        const filePath = path.join(dir, `${bin.fileBase}${spec.ext}`)
        writeFileSync(filePath, `fake-${bin.fileBase}-${spec.slug}\n`, 'utf8')
        if (spec.ext === '') {
          chmodSync(filePath, 0o755)
        }
      }
    }
  }
}

test('stageNativePackages stages all 24 EXE leaf packages across 8 platforms without bin collisions', () => {
  const tempRoot = makeTempDir('pulk-native-stage-')
  try {
    const inputDir = path.join(tempRoot, 'artifacts')
    const outDir = path.join(tempRoot, 'npm-leaves')
    createFakeBinaries(inputDir)

    const staged = stageNativePackages({
      repoRoot: REPO_ROOT,
      inputDir,
      outDir,
      requireAll: true,
    })

    assert.equal(
      staged.length,
      NATIVE_PRODUCT_SPECS.length * NATIVE_PLATFORM_SPECS.length,
    )
    assert.equal(staged.length, 24)

    for (const pkgDir of staged) {
      const manifest = JSON.parse(
        readFileSync(path.join(pkgDir, 'package.json'), 'utf8'),
      ) as Record<string, unknown>
      assert.equal(manifest['bin'], undefined, `${pkgDir} must not own bin`)
      assert.equal(
        manifest['scripts'],
        undefined,
        `${pkgDir} must not declare lifecycle scripts`,
      )
      assert.ok(Array.isArray(manifest['os']))
      assert.ok(Array.isArray(manifest['cpu']))
      assert.ok(existsSync(path.join(pkgDir, 'LICENSE')))
      assert.ok(existsSync(path.join(pkgDir, 'README.md')))
    }

    const guardArm = JSON.parse(
      readFileSync(path.join(outDir, 'guard-darwin-arm64/package.json'), 'utf8'),
    ) as Record<string, unknown>
    assert.equal(guardArm['name'], '@pulk/guard-darwin-arm64')
    assert.deepEqual(guardArm['files'], ['pulk-guard'])

    const checkWin = JSON.parse(
      readFileSync(path.join(outDir, 'check-win32-x64/package.json'), 'utf8'),
    ) as Record<string, unknown>
    assert.equal(checkWin['name'], '@pulk/check-win32-x64')
    assert.deepEqual(checkWin['files'], ['pulk-check.exe', 'pulk-scan.exe'])

    const cliLinuxMusl = JSON.parse(
      readFileSync(
        path.join(outDir, 'cli-linux-x64-musl/package.json'),
        'utf8',
      ),
    ) as Record<string, unknown>
    assert.equal(cliLinuxMusl['name'], '@pulk/cli-exe-linux-x64-musl')
    assert.deepEqual(cliLinuxMusl['libc'], ['musl'])
    assert.deepEqual(cliLinuxMusl['files'], ['pulk'])
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('stageNativePackages rejects 0-byte binaries and fails closed under requireAll', () => {
  const tempRoot = makeTempDir('pulk-native-empty-')
  try {
    const inputDir = path.join(tempRoot, 'artifacts')
    const outDir = path.join(tempRoot, 'npm-leaves')
    createFakeBinaries(inputDir)
    writeFileSync(path.join(inputDir, 'win32-arm64/pulk-guard.exe'), '', 'utf8')

    assert.throws(
      () =>
        stageNativePackages({
          repoRoot: REPO_ROOT,
          inputDir,
          outDir,
          requireAll: true,
        }),
      /Missing or empty native binary artifacts.*@pulk\/guard-win32-arm64/u,
    )
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('injectOptionalDependencies pins all 8 platform leaves on @pulk/guard, @pulk/check, and @pulk/cli', () => {
  const tempRoot = makeTempDir('pulk-native-inject-')
  try {
    for (const product of NATIVE_PRODUCT_SPECS) {
      const dest = path.join(tempRoot, product.parentManifestRel)
      mkdirSync(path.dirname(dest), { recursive: true })
      cpSync(path.join(REPO_ROOT, product.parentManifestRel), dest)
    }

    const updated = injectOptionalDependencies(tempRoot)
    assert.deepEqual(updated, [
      'packages/guard/package.json',
      'packages/check/package.json',
      'package.json',
    ])

    for (const product of NATIVE_PRODUCT_SPECS) {
      const manifest = JSON.parse(
        readFileSync(path.join(tempRoot, product.parentManifestRel), 'utf8'),
      ) as {
        version: string
        optionalDependencies?: Record<string, string>
      }
      for (const platform of NATIVE_PLATFORM_SPECS) {
        assert.equal(
          manifest.optionalDependencies?.[`${product.scopePrefix}-${platform.slug}`],
          manifest.version,
        )
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('buildPublishPlan orders workspace dependencies topologically across all 24 EXE leaves and workspace packages', () => {
  const plan = buildPublishPlan(REPO_ROOT)
  assert.equal(plan.phase1NativeLeaves.length, 24)
  assert.equal(plan.phase2WorkspacePackages.length, 9)
  assert.equal(plan.phase3RootCli, '@pulk/cli@0.1.0')
  assert.ok(
    plan.phase2WorkspacePackages.some(entry =>
      entry.startsWith('@pulk/pnpm-patches@'),
    ),
  )

  const idx = (name: string) =>
    plan.phase2WorkspacePackages.findIndex(entry =>
      entry.startsWith(`${name}@`),
    )
  assert.ok(idx('@pulk/guard') < idx('@pulk/sec'))
})

test('all publishable workspace manifests stay canon with root @pulk/cli', () => {
  const rootPkg = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'),
  ) as Record<string, unknown>
  assert.equal(rootPkg['name'], '@pulk/cli')
  assert.deepEqual(rootPkg['publishConfig'], {
    access: 'public',
    provenance: true,
  })
  assert.deepEqual(rootPkg['exports'], { './package.json': './package.json' })
  const rootPrepublish = String(
    (rootPkg['scripts'] as Record<string, unknown>)['prepublishOnly'],
  )
  assert.equal(rootPrepublish, 'node scripts/publish/assert-ci.mts')
  assert.match(
    readFileSync(path.join(REPO_ROOT, 'scripts/publish/assert-ci.mts'), 'utf8'),
    /GITHUB_ACTIONS['"]?\]\s*===\s*'true'/u,
  )

  const packagesDir = path.join(REPO_ROOT, 'packages')
  for (const dir of readdirSync(packagesDir).toSorted()) {
    const pkgDir = path.join(packagesDir, dir)
    const manifestPath = path.join(pkgDir, 'package.json')
    if (!existsSync(manifestPath)) {
      continue
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      name: string
      version: string
      license?: string
      publishConfig?: { access?: string; provenance?: boolean }
      repository?: { directory?: string; url?: string }
      exports?: Record<string, unknown>
      scripts?: Record<string, string>
      files?: string[]
      bin?: Record<string, string>
    }
    assert.equal(manifest.version, rootPkg['version'], manifest.name)
    assert.equal(manifest.license, 'MIT', manifest.name)
    assert.equal(manifest.publishConfig?.access, 'public', manifest.name)
    assert.equal(manifest.publishConfig?.provenance, true, manifest.name)
    assert.equal(
      manifest.exports?.['./package.json'],
      './package.json',
      manifest.name,
    )
    assert.match(
      manifest.scripts?.['prepublishOnly'] ?? '',
      /GITHUB_ACTIONS !== 'true'/u,
      manifest.name,
    )
    assert.equal(
      manifest.repository?.directory,
      `packages/${dir}`,
      manifest.name,
    )
    for (const fileEntry of manifest.files ?? []) {
      assert.ok(
        existsSync(path.join(pkgDir, fileEntry)),
        `${manifest.name} files entry missing on disk: ${fileEntry}`,
      )
    }
    for (const binTarget of Object.values(manifest.bin ?? {})) {
      assert.ok(
        binTarget.endsWith('.cjs'),
        `${manifest.name} bin target must be compiled .cjs: ${binTarget}`,
      )
      assert.ok(
        existsSync(path.join(pkgDir, binTarget)),
        `${manifest.name} bin target missing on disk: ${binTarget}`,
      )
    }
  }
})

test('CLI bin wrappers execute resolved binaries and report actionable errors when missing', () => {
  const tempRoot = makeTempDir('pulk-bin-wrappers-')
  try {
    const fakeBin = path.join(tempRoot, 'fake-bin.sh')
    writeFileSync(fakeBin, '#!/bin/sh\necho "ok:$*"\nexit 0\n', 'utf8')
    chmodSync(fakeBin, 0o755)

    const cases = [
      {
        binPath: path.join(REPO_ROOT, 'packages/guard/bin/pulk-guard.mts'),
        envKey: 'PULK_GUARD_BIN',
        label: 'pulk-guard',
      },
      {
        binPath: path.join(REPO_ROOT, 'packages/check/repo/bin/pulk-scan.mts'),
        envKey: 'PULK_SCAN_BIN',
        label: 'pulk-scan',
      },
      {
        binPath: path.join(REPO_ROOT, 'packages/check/repo/bin/pulk-check.mts'),
        envKey: 'PULK_CHECK_BIN',
        label: 'pulk-check',
      },
    ]

    for (const item of cases) {
      const okRun = spawnSync(process.execPath, [item.binPath, '--probe'], {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '', [item.envKey]: fakeBin },
      })
      assert.equal(okRun.status, 0, `${item.label}: ${okRun.stderr}`)
      assert.equal(okRun.stdout.trim(), 'ok:--probe')
    }

    const isolatedPkg = path.join(tempRoot, 'isolated-check')
    mkdirSync(path.join(isolatedPkg, 'repo/bin'), { recursive: true })
    mkdirSync(path.join(isolatedPkg, 'native'), { recursive: true })
    writeFileSync(
      path.join(isolatedPkg, 'package.json'),
      JSON.stringify({ name: '@pulk/check-isolated', type: 'module' }),
      'utf8',
    )
    copyFileSync(
      path.join(REPO_ROOT, 'packages/check/repo/bin/pulk-scan.mts'),
      path.join(isolatedPkg, 'repo/bin/pulk-scan.mts'),
    )
    copyFileSync(
      path.join(REPO_ROOT, 'packages/check/native/resolve.mts'),
      path.join(isolatedPkg, 'native/resolve.mts'),
    )
    const missingRun = spawnSync(
      process.execPath,
      [path.join(isolatedPkg, 'repo/bin/pulk-scan.mts')],
      {
        encoding: 'utf8',
        env: { PATH: process.env['PATH'] ?? '' },
      },
    )
    assert.equal(missingRun.status, 1)
    assert.match(missingRun.stderr, /PULK_SCAN_BIN/u)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('@pulk/check and @pulk/cli platform resolvers cover all 8 platforms', () => {
  assert.equal(detectCheckNativePlatformSlug('darwin', 'arm64'), 'darwin-arm64')
  assert.equal(detectCheckNativePlatformSlug('darwin', 'x64'), 'darwin-x64')
  assert.equal(
    detectCheckNativePlatformSlug('linux', 'arm64', false),
    'linux-arm64',
  )
  assert.equal(
    detectCheckNativePlatformSlug('linux', 'arm64', true),
    'linux-arm64-musl',
  )
  assert.equal(
    detectCheckNativePlatformSlug('linux', 'x64', false),
    'linux-x64',
  )
  assert.equal(
    detectCheckNativePlatformSlug('linux', 'x64', true),
    'linux-x64-musl',
  )
  assert.equal(detectCheckNativePlatformSlug('win32', 'arm64'), 'win32-arm64')
  assert.equal(detectCheckNativePlatformSlug('win32', 'x64'), 'win32-x64')

  assert.equal(cliPlatformPackageName('darwin-arm64'), '@pulk/cli-exe-darwin-arm64')
  assert.equal(cliPlatformPackageName('win32-x64'), '@pulk/cli-exe-win32-x64')
  assert.equal(resolveCliNativeBinary({ PULK_CLI_USE_JS: '1' }), undefined)
})

import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  packageNativeBinaries,
  publishNativeArtifact,
  publishGuardIndex,
  runNativeBinariesCli,
  smokeNativeBinaries,
} from '../../../scripts/ci/native-binaries.mts'
import {
  createOrVerifyReleaseTag,
  enforceTrustedPublishingPosture,
  normalizeDownloadedArtifacts,
  runPublishPulkCiCli,
} from '../../../scripts/ci/publish-pulk.mts'
import { checkZizmorSnapshotActive } from '../../../scripts/ci/security-snapshots.mts'
import {
  runTuneLinuxRunnerCli,
  tuneLinuxRunner,
} from '../../../scripts/ci/tune-linux-runner.mts'

test('tuneLinuxRunner skips non-linux and applies remount+sysctl+git on linux', () => {
  const mac = tuneLinuxRunner({}, { platform: 'darwin' })
  assert.equal(mac.skipped, true)

  const calls: string[] = []
  const linux = tuneLinuxRunner(
    {},
    {
      platform: 'linux',
      exec: (cmd, args) => {
        calls.push(`${cmd} ${args.join(' ')}`)
        if (cmd === 'findmnt') {
          return { status: 0, stdout: 'rw,relatime,discard' }
        }
        return { status: 0, stdout: '' }
      },
    },
  )
  assert.equal(linux.skipped, false)
  assert.deepEqual(linux.applied, [
    'remount-nodiscard',
    'sysctl-dirty-ratios',
    'git-checkout-workers',
  ])
  assert.equal(calls.length, 4)
  assert.equal(
    runTuneLinuxRunnerCli(['--dry-run', '--json'], { platform: 'darwin' }),
    0,
  )
})

test('publishNativeArtifact and publishGuardIndex construct expected GHCR tags', () => {
  const env = {
    GITHUB_SHA: 'deadbeef',
    GH_TOKEN: 'tok',
    GH_ACTOR: 'bot',
  }
  const res = publishNativeArtifact(
    {
      kind: 'check',
      platform: 'linux-x64',
      repository: 'ghcr.io/pulkpkg/pulk/check',
      dryRun: true,
    },
    { env },
  )
  assert.deepEqual(res.tags, [
    'ghcr.io/pulkpkg/pulk/check:build-deadbeef-linux-x64',
    'ghcr.io/pulkpkg/pulk/check:latest-linux-x64',
  ])

  const idx = publishGuardIndex(
    { repository: 'ghcr.io/pulkpkg/pulk/guard', dryRun: true },
    { env },
  )
  assert.equal(idx.tag, 'ghcr.io/pulkpkg/pulk/guard:build-deadbeef')
  assert.equal(idx.members.length, 8)
  assert.equal(
    runNativeBinariesCli(
      [
        'publish-index',
        '--repo',
        'ghcr.io/pulkpkg/pulk/guard',
        '--dry-run',
        '--json',
      ],
      { env },
    ),
    0,
  )
})

test('publish-pulk CI helpers enforce OIDC posture, normalize artifacts, and verify release tags', async () => {
  assert.equal(
    enforceTrustedPublishingPosture({ NPM_TOKEN: 'secret', DRY_RUN: 'true' })
      .ok,
    false,
  )
  assert.equal(
    enforceTrustedPublishingPosture({
      DRY_RUN: 'false',
      RUN_ATTEMPT: '2',
      REPO: 'pulkpkg/pulk',
      REF: 'refs/heads/main',
    }).ok,
    false,
  )
  assert.equal(
    enforceTrustedPublishingPosture({
      DRY_RUN: 'false',
      RUN_ATTEMPT: '1',
      REPO: 'pulkpkg/pulk',
      REF: 'refs/heads/main',
    }).ok,
    true,
  )

  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-ci-publish-'))
  try {
    mkdirSync(path.join(root, 'pulk-native-linux-x64'), { recursive: true })
    writeFileSync(path.join(root, 'pulk-native-linux-x64/bin'), 'ok')
    mkdirSync(path.join(root, 'pulk-cli-native-linux-x64'), {
      recursive: true,
    })
    writeFileSync(path.join(root, 'pulk-cli-native-linux-x64/pulk'), 'cli')
    const norm = normalizeDownloadedArtifacts(root)
    assert.equal(norm.ok, true)
    assert.deepEqual(norm.renamed, ['linux-x64'])
    assert.equal(
      existsSync(path.join(root, 'linux-x64/bin')),
      true,
    )
    assert.equal(
      existsSync(path.join(root, 'linux-x64/pulk')),
      true,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  const verified = await createOrVerifyReleaseTag({
    env: {
      VERSION: '1.2.3',
      GITHUB_REPOSITORY: 'pulkpkg/pulk',
      GITHUB_SHA: 'abc123',
      GH_TOKEN: 'tok',
    },
    fetchImpl: async () =>
      new Response(JSON.stringify({ object: { sha: 'abc123' } }), {
        status: 200,
      }),
  })
  assert.equal(verified.ok, true)
  assert.equal(verified.action, 'verified')

  assert.equal(
    await runPublishPulkCiCli(['enforce-oidc', '--json'], {
      env: { DRY_RUN: 'true' },
    }),
    0,
  )
})

test('checkZizmorSnapshotActive parses live external-tools and snapshots config', () => {
  const active = checkZizmorSnapshotActive()
  assert.equal(typeof active.enabled, 'boolean')
})

test('packageNativeBinaries preserves Windows .exe name for guard and passes relative tar paths', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-pkg-native-'))
  try {
    const tempDir = path.join(root, 'tmp')
    const guardRelease = path.join(
      root,
      'packages/guard/target/x86_64-pc-windows-msvc/release',
    )
    const checkRelease = path.join(
      root,
      'packages/check/native/target/x86_64-pc-windows-msvc/release',
    )
    mkdirSync(guardRelease, { recursive: true })
    mkdirSync(checkRelease, { recursive: true })
    writeFileSync(path.join(guardRelease, 'pulk-guard.exe'), 'mz')
    writeFileSync(path.join(checkRelease, 'pulk-scan.exe'), 'mz')
    writeFileSync(path.join(checkRelease, 'pulk-check.exe'), 'mz')

    const tarCalls: Array<{
      cmd: string
      args: readonly string[]
      cwd?: string
    }> = []
    const exec = (
      cmd: string,
      args: readonly string[],
      opts?: { cwd?: string },
    ) => {
      tarCalls.push({ cmd, args, cwd: opts?.cwd })
      return { status: 0, stderr: '' }
    }

    const pg = packageNativeBinaries(
      {
        kind: 'guard',
        platform: 'win32-x64',
        rustTarget: 'x86_64-pc-windows-msvc',
        binary: 'pulk-guard.exe',
        tempDir,
        repoRoot: root,
      },
      { exec },
    )
    assert.deepEqual(pg.files, ['pulk-guard.exe'])
    assert.equal(tarCalls[0]?.cwd, tempDir)
    assert.deepEqual(tarCalls[0]?.args, [
      '-C',
      'guard',
      '-czf',
      'pulk-guard-win32-x64.tar.gz',
      'pulk-guard.exe',
    ])

    const cn = packageNativeBinaries(
      {
        kind: 'check',
        platform: 'win32-x64',
        rustTarget: 'x86_64-pc-windows-msvc',
        ext: '.exe',
        tempDir,
        repoRoot: root,
      },
      { exec },
    )
    assert.deepEqual(cn.files, ['pulk-scan.exe', 'pulk-check.exe'])
    assert.equal(tarCalls[1]?.cwd, tempDir)
    assert.deepEqual(tarCalls[1]?.args, [
      '-C',
      'check',
      '-czf',
      'pulk-check-win32-x64.tar.gz',
      'pulk-scan.exe',
      'pulk-check.exe',
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('smokeNativeBinaries executes built guard and check binaries', () => {
  const calls: Array<{ cmd: string; args: readonly string[] }> = []
  const res = smokeNativeBinaries(
    { kind: 'all', rustTarget: 'x86_64-unknown-linux-gnu', repoRoot: '/repo' },
    {
      exec: (cmd, args) => {
        calls.push({ cmd, args })
        return { status: cmd.includes('pulk-check') ? 75 : 0, stderr: '' }
      },
    },
  )
  assert.equal(res.smoked.length, 3)
  assert.equal(calls.length, 3)
})

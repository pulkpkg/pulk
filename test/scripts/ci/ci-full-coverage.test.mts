import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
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
import { test } from 'node:test'

import {
  packageNativeBinaries,
  publishNativeArtifact,
  publishGuardIndex,
  runNativeBinariesCli,
} from '../../../scripts/ci/native-binaries.mts'
import {
  downloadFile,
  ensureOrasBinary,
  execOrThrow,
  findFirstDir,
  findFirstFile,
  orasLoginAndPush,
  sha256File,
  sha512SriFile,
} from '../../../scripts/ci/oras-helpers.mts'
import {
  collectPlatformNativeBinaries,
  createOrVerifyReleaseTag,
  enforceTrustedPublishingPosture,
  normalizeDownloadedArtifacts,
  runPublishPulkCiCli,
} from '../../../scripts/ci/publish-pulk.mts'
import {
  buildSkillspectorSnapshot,
  publishAgentShield,
} from '../../../scripts/ci/security-snapshots-builders.mts'
import {
  checkZizmorSnapshotActive,
  runSecuritySnapshotsCli,
} from '../../../scripts/ci/security-snapshots.mts'
import { runTuneLinuxRunnerCli } from '../../../scripts/ci/tune-linux-runner.mts'

function writeExecutable(dir: string, name: string, script: string): string {
  const filePath = path.join(dir, name)
  writeFileSync(filePath, `#!/bin/sh\n${script}\n`, 'utf8')
  chmodSync(filePath, 0o755)
  return filePath
}

async function withPatchedEnvAndFetch<T>(
  overrides: {
    env?: Record<string, string | undefined>
    fetchImpl?: typeof fetch
  },
  fn: () => Promise<T> | T,
): Promise<T> {
  const prevEnv: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(overrides.env ?? {})) {
    prevEnv[k] = process.env[k]
    if (v === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = v
    }
  }
  const origFetch = globalThis.fetch
  if (overrides.fetchImpl) {
    globalThis.fetch = overrides.fetchImpl
  }
  try {
    return await fn()
  } finally {
    globalThis.fetch = origFetch
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = v
      }
    }
  }
}

test('oras-helpers covers hashing, execOrThrow, findFirstFile/Dir, downloadFile, ensureOrasBinary, and orasLoginAndPush', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-oras-helpers-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const sample = path.join(tmp, 'sample.bin')
  writeFileSync(sample, 'hello-pulk')
  const expectedSha = createHash('sha256').update('hello-pulk').digest('hex')
  const expectedSri = `sha512-${createHash('sha512').update('hello-pulk').digest('base64')}`
  assert.equal(sha256File(sample), expectedSha)
  assert.equal(sha512SriFile(sample), expectedSri)

  const out = execOrThrow(
    process.execPath,
    ['-e', 'process.stdout.write("ok")'],
    {
      capture: true,
    },
  )
  assert.equal(out, 'ok')
  const piped = execOrThrow(
    process.execPath,
    [
      '-e',
      'let d="";process.stdin.on("data",c=>d+=c);process.stdin.on("end",()=>process.stdout.write(d))',
    ],
    { input: 'stdin-data', capture: true },
  )
  assert.equal(piped, 'stdin-data')
  assert.throws(
    () =>
      execOrThrow(process.execPath, [
        '-e',
        'console.error("boom"); process.exit(2)',
      ]),
    /failed \(exit 2\): boom/,
  )

  mkdirSync(path.join(tmp, 'tree/a/b/site-packages'), { recursive: true })
  writeFileSync(path.join(tmp, 'tree/a/b/target.txt'), 'found')
  assert.equal(
    findFirstFile(path.join(tmp, 'tree'), 'target.txt'),
    path.join(tmp, 'tree/a/b/target.txt'),
  )
  assert.equal(findFirstFile(path.join(tmp, 'tree'), 'missing.txt'), undefined)
  assert.equal(
    findFirstDir(path.join(tmp, 'tree'), 'site-packages'),
    path.join(tmp, 'tree/a/b/site-packages'),
  )
  assert.equal(findFirstDir(path.join(tmp, 'tree'), 'nope'), undefined)

  let attempts = 0
  const dlDest = path.join(tmp, 'downloaded.bin')
  await withPatchedEnvAndFetch(
    {
      fetchImpl: (async () => {
        attempts += 1
        if (attempts === 1) {
          return new Response('err', { status: 503 })
        }
        return new Response('downloaded-body', { status: 200 })
      }) as typeof fetch,
    },
    async () => {
      await downloadFile('https://example.test/a.bin', dlDest)
    },
  )
  assert.equal(attempts, 2)
  assert.equal(readFileSync(dlDest, 'utf8'), 'downloaded-body')

  await withPatchedEnvAndFetch(
    {
      fetchImpl: (async () => {
        throw 'non-error-failure'
      }) as unknown as typeof fetch,
    },
    async () => {
      await assert.rejects(
        () => downloadFile('https://example.test/fail.bin', dlDest),
        /non-error-failure/,
      )
    },
  )

  const binWithOras = path.join(tmp, 'bin-oras')
  mkdirSync(binWithOras, { recursive: true })
  const orasLog = path.join(tmp, 'oras.log')
  const fakeOras = writeExecutable(
    binWithOras,
    'oras',
    `echo "$*" >> "${orasLog}"
if [ "$1" = "version" ]; then exit 0; fi
if [ "$1" = "manifest" ] && [ "$3" = "ghcr.io/pulk/already:tag" ]; then exit 0; fi
if [ "$1" = "manifest" ]; then exit 1; fi
exit 0`,
  )
  await withPatchedEnvAndFetch(
    { env: { PATH: `${binWithOras}:${process.env['PATH'] ?? ''}` } },
    async () => {
      assert.equal(await ensureOrasBinary(tmp), 'oras')
    },
  )

  const skipRes = orasLoginAndPush({
    orasBin: fakeOras,
    tempDir: tmp,
    tag: 'ghcr.io/pulk/already:tag',
    archive: 'a.tar.gz',
    mediaType: 'application/gzip',
    env: { GH_ACTOR: 'bot', GH_TOKEN: 'secret', GITHUB_SHA: 'abc' },
  })
  assert.deepEqual(skipRes, { skipped: true, tag: 'ghcr.io/pulk/already:tag' })

  const pushRes = orasLoginAndPush({
    orasBin: fakeOras,
    tempDir: tmp,
    tag: 'ghcr.io/pulk/new:tag',
    archive: 'a.tar.gz',
    mediaType: 'application/gzip',
    env: { GH_ACTOR: 'bot', GH_TOKEN: 'secret', GITHUB_SHA: 'abc' },
  })
  assert.deepEqual(pushRes, { skipped: false, tag: 'ghcr.io/pulk/new:tag' })
  assert.match(readFileSync(orasLog, 'utf8'), /push --artifact-type/)

  const binNoOras = path.join(tmp, 'bin-no-oras')
  mkdirSync(binNoOras, { recursive: true })
  writeExecutable(binNoOras, 'oras', 'exit 1')
  writeExecutable(binNoOras, 'tar', 'touch oras')
  writeExecutable(binNoOras, '7z', 'touch oras.exe')
  const fakePayload = Buffer.from('fake-oras-archive')
  const fakePayloadSha = createHash('sha256').update(fakePayload).digest('hex')

  await withPatchedEnvAndFetch(
    {
      env: { PATH: `${binNoOras}:/usr/bin:/bin` },
      fetchImpl: (async () =>
        new Response(fakePayload, { status: 200 })) as typeof fetch,
    },
    async () => {
      const tarDir = path.join(tmp, 'oras-tar')
      mkdirSync(tarDir, { recursive: true })
      assert.equal(
        await ensureOrasBinary(tarDir, 'oras.tar.gz', fakePayloadSha),
        path.join(tarDir, 'oras'),
      )

      const zipDir = path.join(tmp, 'oras-zip')
      mkdirSync(zipDir, { recursive: true })
      assert.equal(
        await ensureOrasBinary(zipDir, 'oras.zip', fakePayloadSha),
        path.join(zipDir, 'oras.exe'),
      )

      await assert.rejects(
        () => ensureOrasBinary(tarDir, 'oras.tar.gz', '0'.repeat(64)),
        /ORAS SHA-256 mismatch/,
      )
    },
  )
})

test('publish-pulk CLI covers collect-native, normalize-artifacts errors, tag-release create/errors, and enforce-oidc text', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-pub-ci-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  assert.equal(
    enforceTrustedPublishingPosture({
      DRY_RUN: 'false',
      RUN_ATTEMPT: '1',
      REPO: 'other/repo',
      REF: 'refs/heads/feature',
    }).ok,
    false,
  )

  const rustTarget = 'x86_64-unknown-linux-gnu'
  const guardDir = path.join(
    tmp,
    'packages/guard/target',
    rustTarget,
    'release',
  )
  const checkDir = path.join(
    tmp,
    'packages/check/native/target',
    rustTarget,
    'release',
  )
  mkdirSync(guardDir, { recursive: true })
  mkdirSync(checkDir, { recursive: true })
  writeFileSync(path.join(guardDir, 'pulk-guard'), 'bin1')
  writeFileSync(path.join(checkDir, 'pulk-scan'), 'bin2')
  writeFileSync(path.join(checkDir, 'pulk-check-ctl'), 'bin3')

  const collected = collectPlatformNativeBinaries({
    platform: 'linux-x64',
    rustTarget,
    tempDir: path.join(tmp, 'out'),
    repoRoot: tmp,
  })
  assert.deepEqual(collected.copied, [
    'pulk-guard',
    'pulk-scan',
    'pulk-check-ctl',
  ])

  assert.equal(
    normalizeDownloadedArtifacts(path.join(tmp, 'missing')).ok,
    false,
  )
  const emptyDir = path.join(tmp, 'empty')
  mkdirSync(emptyDir, { recursive: true })
  assert.equal(normalizeDownloadedArtifacts(emptyDir).ok, false)

  const missingEnv = await createOrVerifyReleaseTag({ env: {} })
  assert.equal(missingEnv.ok, false)

  const baseEnv = {
    VERSION: '1.2.3',
    GITHUB_REPOSITORY: 'pulkpkg/pulk',
    GITHUB_SHA: 'sha-expected',
    GH_TOKEN: 'tok',
  }
  const mismatch = await createOrVerifyReleaseTag({
    env: baseEnv,
    fetchImpl: async () =>
      new Response(JSON.stringify({ object: { sha: 'sha-other' } }), {
        status: 200,
      }),
  })
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error ?? '', /expected sha-expected/)

  const unexpected = await createOrVerifyReleaseTag({
    env: baseEnv,
    fetchImpl: async () => new Response('fail', { status: 500 }),
  })
  assert.equal(unexpected.ok, false)

  let callCount = 0
  const created = await createOrVerifyReleaseTag({
    env: baseEnv,
    fetchImpl: async () => {
      callCount += 1
      return callCount === 1
        ? new Response('not found', { status: 404 })
        : new Response('{}', { status: 201 })
    },
  })
  assert.deepEqual(created, { ok: true, tag: 'v1.2.3', action: 'created' })

  callCount = 0
  const createFail = await createOrVerifyReleaseTag({
    env: baseEnv,
    fetchImpl: async () => {
      callCount += 1
      return callCount === 1
        ? new Response('not found', { status: 404 })
        : new Response('err', { status: 422 })
    },
  })
  assert.equal(createFail.ok, false)

  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  try {
    assert.equal(
      await runPublishPulkCiCli(['enforce-oidc', '--run-attempt', '2'], {
        env: {
          DRY_RUN: 'false',
          REPO: 'pulkpkg/pulk',
          REF: 'refs/heads/main',
        },
      }),
      1,
    )
    assert.equal(await runPublishPulkCiCli(['collect-native'], { env: {} }), 1)
    assert.equal(
      await runPublishPulkCiCli([
        'normalize-artifacts',
        '--dir',
        path.join(tmp, 'missing'),
      ]),
      1,
    )
    assert.equal(
      await runPublishPulkCiCli([
        'normalize-artifacts',
        '--dir',
        path.join(tmp, 'missing'),
        '--json',
      ]),
      1,
    )
    const artDir = path.join(tmp, 'arts')
    mkdirSync(path.join(artDir, 'pulk-native-darwin-arm64'), {
      recursive: true,
    })
    assert.equal(
      await runPublishPulkCiCli(['normalize-artifacts', '--dir', artDir]),
      0,
    )
    assert.equal(
      await runPublishPulkCiCli(['tag-release'], {
        env: baseEnv,
        fetchImpl: async () =>
          new Response(JSON.stringify({ object: { sha: 'sha-expected' } }), {
            status: 200,
          }),
      }),
      0,
    )
    let step = 0
    assert.equal(
      await runPublishPulkCiCli(['tag-release', '--json'], {
        env: baseEnv,
        fetchImpl: async () => {
          step += 1
          return step === 1
            ? new Response('', { status: 404 })
            : new Response('{}', { status: 201 })
        },
      }),
      0,
    )
    assert.equal(await runPublishPulkCiCli(['tag-release'], { env: {} }), 1)
    assert.equal(await runPublishPulkCiCli(['unknown-cmd']), 1)

    const origCwd = process.cwd()
    process.chdir(tmp)
    try {
      assert.equal(
        await runPublishPulkCiCli(
          [
            'collect-native',
            '--platform',
            'linux-x64',
            '--rust-target',
            rustTarget,
          ],
          { env: {} },
        ),
        0,
      )
      assert.equal(
        await runPublishPulkCiCli(
          [
            'collect-native',
            '--platform',
            'linux-x64',
            '--rust-target',
            rustTarget,
            '--json',
          ],
          { env: {} },
        ),
        0,
      )
    } finally {
      process.chdir(origCwd)
    }
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

test('native-binaries covers live exec paths, failure reporting, and CLI subcommands', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-native-bins-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const calls: Array<{ cmd: string; args: readonly string[] }> = []
  const okExec = (cmd: string, args: readonly string[]) => {
    calls.push({ cmd, args })
    return { status: 0, stderr: '' }
  }
  const env = {
    GITHUB_SHA: 'abc123',
    GH_TOKEN: 'tok',
    GH_ACTOR: 'bot',
    RUNNER_TEMP: tmp,
  }

  publishNativeArtifact(
    {
      kind: 'guard',
      platform: 'linux-x64',
      repository: 'ghcr.io/pulkpkg/pulk/guard',
      tempDir: tmp,
    },
    { env, exec: okExec },
  )
  assert.equal(calls.length, 3)

  publishGuardIndex(
    { repository: 'ghcr.io/pulkpkg/pulk/guard' },
    { env, exec: okExec },
  )
  assert.equal(calls.length, 5)

  assert.throws(
    () =>
      publishGuardIndex(
        { repository: 'ghcr.io/pulkpkg/pulk/guard' },
        { env, exec: () => ({ status: 2, stderr: 'oras failed' }) },
      ),
    /failed \(exit 2\): oras failed/,
  )

  // Exercise defaultExec via real `tar` / failure
  const guardDir = path.join(
    tmp,
    'packages/guard/target/aarch64-apple-darwin/release',
  )
  mkdirSync(guardDir, { recursive: true })
  writeFileSync(path.join(guardDir, 'pulk-guard'), 'bin')
  const pkg = packageNativeBinaries({
    kind: 'guard',
    platform: 'darwin-arm64',
    rustTarget: 'aarch64-apple-darwin',
    tempDir: path.join(tmp, 'stage'),
    repoRoot: tmp,
  })
  assert.equal(pkg.ok, true)

  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  try {
    const origCwd = process.cwd()
    process.chdir(tmp)
    try {
      assert.equal(
        runNativeBinariesCli(
          [
            'package',
            '--kind',
            'guard',
            '--platform',
            'darwin-arm64',
            '--rust-target',
            'aarch64-apple-darwin',
          ],
          { env, exec: okExec },
        ),
        0,
      )
      assert.equal(
        runNativeBinariesCli(
          [
            'package',
            '--kind',
            'guard',
            '--platform',
            'darwin-arm64',
            '--rust-target',
            'aarch64-apple-darwin',
            '--json',
          ],
          { env, exec: okExec },
        ),
        0,
      )
    } finally {
      process.chdir(origCwd)
    }

    assert.equal(
      runNativeBinariesCli(
        [
          'publish',
          '--kind',
          'guard',
          '--platform',
          'linux-x64',
          '--repo',
          'ghcr.io/pulkpkg/pulk/guard',
          '--dry-run',
        ],
        { env, exec: okExec },
      ),
      0,
    )
    assert.equal(
      runNativeBinariesCli(
        [
          'publish',
          '--kind',
          'guard',
          '--platform',
          'linux-x64',
          '--repo',
          'ghcr.io/pulkpkg/pulk/guard',
          '--dry-run',
          '--json',
        ],
        { env, exec: okExec },
      ),
      0,
    )
    assert.equal(
      runNativeBinariesCli(
        [
          'publish-index',
          '--repo',
          'ghcr.io/pulkpkg/pulk/guard',
          '--dry-run',
        ],
        { env, exec: okExec },
      ),
      0,
    )
    assert.equal(runNativeBinariesCli(['invalid']), 1)
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

test('tune-linux-runner covers text output and defaultExec on linux', () => {
  const logs: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    assert.equal(runTuneLinuxRunnerCli([], { platform: 'darwin' }), 0)
    assert.match(logs.at(-1) ?? '', /Skipped Linux runner tuning/)
    assert.equal(
      runTuneLinuxRunnerCli(['--dry-run'], {
        platform: 'linux',
        exec: () => ({ status: 0, stdout: 'rw,relatime' }),
      }),
      0,
    )
    assert.match(logs.at(-1) ?? '', /Would apply Linux runner tuning/)
    assert.equal(
      runTuneLinuxRunnerCli([], {
        platform: 'linux',
        exec: () => ({ status: 0, stdout: 'rw,relatime' }),
      }),
      0,
    )
    assert.match(logs.at(-1) ?? '', /Applied Linux runner tuning/)
    assert.equal(runTuneLinuxRunnerCli(['--dry-run'], { platform: 'linux' }), 0)
  } finally {
    console.log = origLog
  }
})

test('security-snapshots and builders cover all snapshot build, publish, and verify subcommands', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-sec-snaps-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Fake repo config for checkZizmorSnapshotActive disabled case
  const fakeRepo = path.join(tmp, 'repo')
  mkdirSync(path.join(fakeRepo, '.pulk/scripts/setup/security'), {
    recursive: true,
  })
  writeFileSync(
    path.join(fakeRepo, '.pulk/scripts/setup/security/external-tools.json'),
    JSON.stringify({ tools: { zizmor: { version: '1.0.0' } } }),
  )
  writeFileSync(
    path.join(fakeRepo, '.pulk/scripts/setup/security/snapshots.json'),
    JSON.stringify({
      tools: { zizmor: { baseVersion: '0.9.0', commit: 'not-a-sha' } },
    }),
  )
  assert.deepEqual(checkZizmorSnapshotActive(fakeRepo), { enabled: false })
  writeFileSync(
    path.join(fakeRepo, '.pulk/scripts/setup/security/snapshots.json'),
    JSON.stringify({
      tools: { zizmor: { baseVersion: '1.0.0', commit: 'a'.repeat(40) } },
    }),
  )
  assert.deepEqual(checkZizmorSnapshotActive(fakeRepo), {
    enabled: true,
    commit: 'a'.repeat(40),
  })

  // Create fake tool binaries in binDir
  const binDir = path.join(tmp, 'bin')
  mkdirSync(binDir, { recursive: true })
  const runnerTemp = path.join(tmp, 'runner-temp')
  mkdirSync(runnerTemp, { recursive: true })

  writeExecutable(
    binDir,
    'rustup',
    'case "$(basename "$PWD")" in zizmor-src-*) exit 0 ;; *) echo "unexpected cwd: $PWD" >&2; exit 1 ;; esac',
  )
  writeExecutable(binDir, 'git', 'exit 0')
  writeExecutable(
    binDir,
    'cargo',
    `TARGET=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "--target" ]; then TARGET="$a"; fi
  PREV="$a"
done
mkdir -p "target/$TARGET/release"
printf 'zizmor-bin' > "target/$TARGET/release/zizmor"
printf 'zizmor-exe' > "target/$TARGET/release/zizmor.exe"`,
  )
  writeExecutable(
    binDir,
    '7z',
    `if [ "$1" = "a" ]; then printf 'zip-bytes' > "$3"; else mkdir -p extracted && printf 'uv' > extracted/uv.exe; fi`,
  )
  writeExecutable(
    binDir,
    'tar',
    `if [ "$1" = "-xzf" ]; then
  mkdir -p uv-bin/sub && printf '#!/bin/sh\\nexit 0\\n' > uv-bin/sub/uv && chmod +x uv-bin/sub/uv
  exit 0
fi
OUT=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "-czf" ]; then OUT="$a"; fi
  PREV="$a"
done
if [ -n "$OUT" ]; then printf 'tar-bytes' > "$OUT"; fi`,
  )
  writeExecutable(
    binDir,
    'oras',
    `if [ "$1" = "version" ]; then exit 0; fi
if [ "$1" = "manifest" ]; then
  if [ "$ORAS_MANIFEST_STATUS" = "0" ]; then exit 0; fi
  exit 1
fi
exit 0`,
  )
  writeExecutable(
    binDir,
    'npm',
    `PREFIX=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$a"; fi
  PREV="$a"
done
mkdir -p "$PREFIX/node_modules/.bin"
if [ "$NPM_SKIP_BIN" != "1" ]; then
  printf '#!/bin/sh\\nexit 0\\n' > "$PREFIX/node_modules/.bin/agentshield"
fi`,
  )
  writeExecutable(
    binDir,
    'uv',
    `if [ "$1" = "--version" ]; then
  if [ "$UV_VERSION_MATCH" = "1" ]; then
    echo "uv $UV_EXPECTED_VERSION"
    exit 0
  fi
  echo "uv 0.0.0"
  exit 0
fi
if [ "$UV_SKIP_SITE" != "1" ]; then
  mkdir -p "$UV_PROJECT_ENVIRONMENT/lib/python3.13/site-packages"
else
  mkdir -p "$UV_PROJECT_ENVIRONMENT/lib"
fi`,
  )

  const liveExt = JSON.parse(
    readFileSync('.pulk/scripts/setup/security/external-tools.json', 'utf8'),
  ) as {
    tools: {
      jactionlint: { version: string }
      uv: {
        version: string
        platforms: Record<string, { asset: string; integrity: string }>
      }
    }
  }
  const liveSnaps = JSON.parse(
    readFileSync('.pulk/scripts/setup/security/snapshots.json', 'utf8'),
  ) as {
    tools: {
      jactionlint: {
        platforms: Record<string, { archive: string; sha256: string }>
      }
    }
  }

  const ghOutput = path.join(tmp, 'github-output.txt')
  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))

  try {
    await withPatchedEnvAndFetch(
      {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          RUNNER_TEMP: runnerTemp,
          REPOSITORY: 'ghcr.io/pulkpkg/pulk/security-tools',
          GH_ACTOR: 'bot',
          GH_TOKEN: 'tok',
          GITHUB_SHA: 'deadbeef',
          GITHUB_OUTPUT: ghOutput,
          COMMIT: 'a'.repeat(40),
          RUST_TARGET: 'x86_64-unknown-linux-gnu',
          EXT: '',
          ARCHIVE: 'zizmor-linux-x64.tar.gz',
          PLATFORM: 'linux-x64',
          ORAS_MANIFEST_STATUS: '1',
          UV_VERSION_MATCH: '1',
          UV_EXPECTED_VERSION: liveExt.tools.uv.version,
        },
      },
      async () => {
        assert.equal(
          await runSecuritySnapshotsCli(['zizmor-active', '--json']),
          0,
        )
        assert.match(readFileSync(ghOutput, 'utf8'), /enabled=/)

        assert.equal(
          await runSecuritySnapshotsCli(['zizmor-build', '--json']),
          0,
        )

        process.env['EXT'] = '.exe'
        process.env['ARCHIVE'] = 'zizmor-win32-x64.zip'
        assert.equal(await runSecuritySnapshotsCli(['zizmor-build']), 0)

        assert.equal(
          await runSecuritySnapshotsCli(['publish-archive', '--tool', 'bad']),
          1,
        )
        assert.equal(
          await runSecuritySnapshotsCli([
            'publish-archive',
            '--tool',
            'zizmor',
            '--json',
          ]),
          0,
        )
        assert.equal(
          await runSecuritySnapshotsCli([
            'publish-archive',
            '--tool',
            'skillspector',
          ]),
          0,
        )

        assert.equal(
          await runSecuritySnapshotsCli(['agentshield-publish', '--json']),
          0,
        )

        process.env['NPM_SKIP_BIN'] = '1'
        await assert.rejects(
          () =>
            publishAgentShield({
              ...process.env,
              RUNNER_TEMP: path.join(tmp, 'as-miss'),
            }),
          /agentshield binary missing/,
        )
        delete process.env['NPM_SKIP_BIN']

        process.env['ARCHIVE'] = 'skillspector-linux-x64.tar.gz'
        assert.equal(
          await runSecuritySnapshotsCli(['skillspector-build', '--json']),
          0,
        )

        process.env['UV_SKIP_SITE'] = '1'
        await assert.rejects(
          () =>
            buildSkillspectorSnapshot({
              ...process.env,
              RUNNER_TEMP: path.join(tmp, 'sp-nosite'),
              ARCHIVE: 'sp.tar.gz',
            }),
          /Could not locate site-packages/,
        )
        delete process.env['UV_SKIP_SITE']

        // Unsupported uv platform when uv version doesn't match
        process.env['UV_VERSION_MATCH'] = '0'
        await assert.rejects(
          () =>
            buildSkillspectorSnapshot({
              ...process.env,
              PLATFORM: 'unknown-os',
              ARCHIVE: 'sp.tar.gz',
            }),
          /Unsupported uv platform/,
        )

        // verify-public fail (text) and pass (json)
        process.env['ORAS_MANIFEST_STATUS'] = '1'
        assert.equal(await runSecuritySnapshotsCli(['verify-public']), 1)
        process.env['ORAS_MANIFEST_STATUS'] = '0'
        assert.equal(
          await runSecuritySnapshotsCli(['verify-public', '--json']),
          0,
        )

        assert.equal(await runSecuritySnapshotsCli(['unknown']), 1)
      },
    )

    // Test buildSkillspectorSnapshot uv download path (SRI mismatch + tar/zip extraction + missing uv)
    const fakeRepoDir = path.join(tmp, 'fake-uv-repo')
    mkdirSync(path.join(fakeRepoDir, '.pulk/scripts/setup/security'), {
      recursive: true,
    })
    const uvTarBytes = Buffer.from('uv-tar-payload')
    const uvTarSri = `sha512-${createHash('sha512').update(uvTarBytes).digest('base64')}`
    const uvZipBytes = Buffer.from('uv-zip-payload')
    const uvZipSri = `sha512-${createHash('sha512').update(uvZipBytes).digest('base64')}`
    const wheelBytes = Buffer.from('wheel-payload')
    const wheelSha = createHash('sha256').update(wheelBytes).digest('hex')
    writeFileSync(
      path.join(
        fakeRepoDir,
        '.pulk/scripts/setup/security/external-tools.json',
      ),
      JSON.stringify({
        tools: {
          agentshield: { version: '1.0.0' },
          jactionlint: { version: '1.0.0' },
          uv: {
            version: '9.9.9',
            platforms: {
              'linux-x64': { asset: 'uv.tar.gz', integrity: uvTarSri },
              'win32-x64': { asset: 'uv.zip', integrity: uvZipSri },
            },
          },
        },
      }),
    )
    writeFileSync(
      path.join(fakeRepoDir, '.pulk/scripts/setup/security/snapshots.json'),
      JSON.stringify({
        tools: {
          jactionlint: {
            platforms: {
              'linux-x64': { archive: 'jactionlint.whl', sha256: wheelSha },
            },
          },
        },
      }),
    )

    // Test tar failure in publishAgentShield
    const failTarBin = path.join(tmp, 'bin-fail-tar')
    mkdirSync(failTarBin, { recursive: true })
    writeExecutable(
      failTarBin,
      'npm',
      `PREFIX=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "--prefix" ]; then PREFIX="$a"; fi
  PREV="$a"
done
mkdir -p "$PREFIX/node_modules/.bin"
printf '#!/bin/sh\\nexit 0\\n' > "$PREFIX/node_modules/.bin/agentshield"`,
    )
    writeExecutable(failTarBin, 'tar', 'exit 2')
    await withPatchedEnvAndFetch(
      {
        env: {
          PATH: `${failTarBin}:/usr/bin:/bin`,
          RUNNER_TEMP: path.join(tmp, 'as-tar-fail'),
          REPOSITORY: 'ghcr.io/pulkpkg/pulk/security-tools',
        },
      },
      async () => {
        mkdirSync(path.join(tmp, 'as-tar-fail'), { recursive: true })
        await assert.rejects(
          () => publishAgentShield(),
          /tar failed \(exit 2\)/,
        )
      },
    )

    const prevCwd = process.cwd()
    process.chdir(fakeRepoDir)
    try {
      await withPatchedEnvAndFetch(
        {
          env: {
            PATH: `${binDir}:/usr/bin:/bin`,
            RUNNER_TEMP: path.join(tmp, 'uv-dl-mismatch'),
            PLATFORM: 'linux-x64',
            ARCHIVE: 'sp-dl.tar.gz',
            UV_VERSION_MATCH: '0',
          },
          fetchImpl: (async () =>
            new Response('wrong-bytes', { status: 200 })) as typeof fetch,
        },
        async () => {
          mkdirSync(path.join(tmp, 'uv-dl-mismatch'), { recursive: true })
          await assert.rejects(
            () => buildSkillspectorSnapshot(),
            /uv SRI mismatch/,
          )
        },
      )

      // Matching tar download & extraction
      const uvTarTemp = path.join(tmp, 'uv-dl-tar')
      mkdirSync(uvTarTemp, { recursive: true })
      const binWithExtractedUv = path.join(tmp, 'bin-uv-extract')
      mkdirSync(binWithExtractedUv, { recursive: true })
      writeExecutable(binWithExtractedUv, 'uv', 'echo "uv 0.0.0"')
      writeExecutable(binWithExtractedUv, 'git', 'exit 0')
      writeExecutable(
        binWithExtractedUv,
        'tar',
        `if [ "$1" = "-xzf" ]; then
  if [ "$SKIP_UV_EXTRACT" != "1" ]; then
    mkdir -p uv-bin/nested
    printf '#!/bin/sh\\nmkdir -p "$UV_PROJECT_ENVIRONMENT/lib/site-packages"\\n' > uv-bin/nested/uv
    chmod +x uv-bin/nested/uv
  fi
  exit 0
fi
OUT=""
PREV=""
for a in "$@"; do
  if [ "$PREV" = "-czf" ]; then OUT="$a"; fi
  PREV="$a"
done
if [ -n "$OUT" ]; then printf 'tar-bytes' > "$OUT"; fi`,
      )
      writeExecutable(
        binWithExtractedUv,
        '7z',
        `mkdir -p nested
printf '#!/bin/sh\\nmkdir -p "$UV_PROJECT_ENVIRONMENT/lib/site-packages"\\n' > nested/uv.exe
chmod +x nested/uv.exe`,
      )

      await withPatchedEnvAndFetch(
        {
          env: {
            PATH: `${binWithExtractedUv}:/usr/bin:/bin`,
            RUNNER_TEMP: uvTarTemp,
            PLATFORM: 'linux-x64',
            ARCHIVE: 'sp-tar.tar.gz',
          },
          fetchImpl: (async () =>
            new Response(uvTarBytes, { status: 200 })) as typeof fetch,
        },
        async () => {
          const r = await buildSkillspectorSnapshot()
          assert.equal(r.archive, 'sp-tar.tar.gz')
        },
      )

      // Matching zip download & extraction
      const uvZipTemp = path.join(tmp, 'uv-dl-zip')
      mkdirSync(uvZipTemp, { recursive: true })
      await withPatchedEnvAndFetch(
        {
          env: {
            PATH: `${binWithExtractedUv}:/usr/bin:/bin`,
            RUNNER_TEMP: uvZipTemp,
            PLATFORM: 'win32-x64',
            ARCHIVE: 'sp-zip.tar.gz',
          },
          fetchImpl: (async () =>
            new Response(uvZipBytes, { status: 200 })) as typeof fetch,
        },
        async () => {
          const r = await buildSkillspectorSnapshot()
          assert.equal(r.archive, 'sp-zip.tar.gz')
        },
      )

      // Extracted archive missing uv binary
      const uvMissTemp = path.join(tmp, 'uv-dl-miss')
      mkdirSync(uvMissTemp, { recursive: true })
      await withPatchedEnvAndFetch(
        {
          env: {
            PATH: `${binWithExtractedUv}:/usr/bin:/bin`,
            RUNNER_TEMP: uvMissTemp,
            PLATFORM: 'linux-x64',
            ARCHIVE: 'sp-miss.tar.gz',
            SKIP_UV_EXTRACT: '1',
          },
          fetchImpl: (async () =>
            new Response(uvTarBytes, { status: 200 })) as typeof fetch,
        },
        async () => {
          await assert.rejects(
            () => buildSkillspectorSnapshot(),
            /Could not locate extracted uv binary/,
          )
        },
      )

      // jactionlint-publish success path
      await withPatchedEnvAndFetch(
        {
          env: {
            PATH: `${binDir}:/usr/bin:/bin`,
            RUNNER_TEMP: runnerTemp,
            REPOSITORY: 'ghcr.io/pulkpkg/pulk/security-tools',
            GH_ACTOR: 'bot',
            GH_TOKEN: 'tok',
            GITHUB_SHA: 'deadbeef',
            ORAS_MANIFEST_STATUS: '1',
          },
          fetchImpl: (async (url: string | URL | Request) => {
            if (String(url).includes('pypi.org')) {
              return new Response(
                JSON.stringify({
                  urls: [
                    {
                      filename: 'jactionlint.whl',
                      url: 'https://files.example.test/jactionlint.whl',
                    },
                  ],
                }),
                { status: 200 },
              )
            }
            return new Response(wheelBytes, { status: 200 })
          }) as typeof fetch,
        },
        async () => {
          assert.equal(
            await runSecuritySnapshotsCli(['jactionlint-publish', '--json']),
            0,
          )
        },
      )
    } finally {
      process.chdir(prevCwd)
    }

    // Test jactionlint-publish error paths (HTTP fail, missing wheel, sha mismatch)
    await withPatchedEnvAndFetch(
      {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          RUNNER_TEMP: runnerTemp,
          REPOSITORY: 'ghcr.io/pulkpkg/pulk/security-tools',
        },
        fetchImpl: (async () =>
          new Response('down', { status: 502 })) as typeof fetch,
      },
      async () => {
        await assert.rejects(
          () => runSecuritySnapshotsCli(['jactionlint-publish']),
          /PyPI lookup failed/,
        )
      },
    )

    await withPatchedEnvAndFetch(
      {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          RUNNER_TEMP: runnerTemp,
          REPOSITORY: 'ghcr.io/pulkpkg/pulk/security-tools',
        },
        fetchImpl: (async () =>
          new Response(JSON.stringify({ urls: [] }), {
            status: 200,
          })) as typeof fetch,
      },
      async () => {
        await assert.rejects(
          () => runSecuritySnapshotsCli(['jactionlint-publish']),
          /not found in PyPI response/,
        )
      },
    )

    const allUrls = Object.values(liveSnaps.tools.jactionlint.platforms).map(
      spec => ({
        filename: spec.archive,
        url: `https://files.example.test/${spec.archive}`,
      }),
    )
    await withPatchedEnvAndFetch(
      {
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          RUNNER_TEMP: runnerTemp,
          REPOSITORY: 'ghcr.io/pulkpkg/pulk/security-tools',
        },
        fetchImpl: (async (url: string | URL | Request) => {
          const s = String(url)
          if (s.includes('pypi.org')) {
            return new Response(JSON.stringify({ urls: allUrls }), {
              status: 200,
            })
          }
          return new Response('mismatched-wheel', { status: 200 })
        }) as typeof fetch,
      },
      async () => {
        await assert.rejects(
          () => runSecuritySnapshotsCli(['jactionlint-publish']),
          /Wheel SHA-256 mismatch/,
        )
      },
    )
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

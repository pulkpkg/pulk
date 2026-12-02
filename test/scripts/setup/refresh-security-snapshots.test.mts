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
  DEFAULT_SNAPSHOTS_PATH,
  fetchGhcrDigest,
  fetchGhcrDigestViaGh,
  fetchGhcrDigestViaOras,
  main,
  scriptMeta,
} from '../../../scripts/setup/refresh-security-snapshots.mts'

test('refresh-security-snapshots scriptMeta has describe, help, json, and intents', () => {
  assert.ok(scriptMeta.describe)
  assert.ok(scriptMeta.help)
  assert.equal(scriptMeta.json, 'native')
  assert.ok(Array.isArray(scriptMeta.intents) && scriptMeta.intents.length > 0)
  assert.equal(
    DEFAULT_SNAPSHOTS_PATH,
    '.pulk/scripts/setup/security/snapshots.json',
  )
})

test('refresh-security-snapshots --dry-run --json does not hit network', () => {
  const res = spawnSync(
    'node',
    ['scripts/setup/refresh-security-snapshots.mts', '--dry-run', '--json'],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr)
  const parsed = JSON.parse(res.stdout.trim()) as {
    ok: boolean
    dryRun?: boolean
  }
  assert.equal(parsed.ok, true)
})

test('refresh-security-snapshots main() returns 0 in --dry-run mode', () => {
  assert.equal(main(['--dry-run']), 0)
})

test('fetchGhcrDigestViaOras and fetchGhcrDigestViaGh handle success and failure modes', () => {
  assert.deepEqual(
    fetchGhcrDigestViaOras('org/repo', 'v1', {
      spawn: (() => ({ error: new Error('missing oras') })) as never,
    }),
    { digest: null, error: 'missing oras' },
  )
  assert.deepEqual(
    fetchGhcrDigestViaOras('org/repo', 'v1', {
      spawn: (() => ({
        status: 0,
        stdout: JSON.stringify({ digest: 'sha256:abc123' }),
      })) as never,
    }),
    { digest: 'sha256:abc123' },
  )
  assert.deepEqual(
    fetchGhcrDigestViaOras('org/repo', 'v1', {
      spawn: (() => ({ status: 0, stdout: JSON.stringify({}) })) as never,
    }),
    { digest: null, error: 'oras returned no sha256 digest' },
  )
  assert.equal(
    fetchGhcrDigestViaOras('org/repo', 'v1', {
      spawn: (() => ({ status: 0, stdout: '{bad' })) as never,
    }).digest,
    null,
  )
  assert.deepEqual(
    fetchGhcrDigestViaOras('org/repo', 'v1', {
      spawn: (() => ({ status: 1, stderr: '' })) as never,
    }),
    { digest: null, error: 'oras exited with status 1' },
  )

  assert.deepEqual(fetchGhcrDigestViaGh('invalid', 'v1'), {
    digest: null,
    error: 'Invalid GHCR repository: invalid',
  })
  assert.deepEqual(
    fetchGhcrDigestViaGh('org/sub/pkg', 'v1', {
      spawn: (() => ({ error: new Error('missing gh') })) as never,
    }),
    { digest: null, error: 'missing gh' },
  )
  assert.deepEqual(
    fetchGhcrDigestViaGh('org/pkg', 'v1', {
      spawn: (() => ({ status: 1, stderr: 'forbidden' })) as never,
    }),
    { digest: null, error: 'forbidden' },
  )
  assert.deepEqual(
    fetchGhcrDigestViaGh('org/pkg', 'v1', {
      spawn: (() => ({ status: 0, stdout: '{}' })) as never,
    }),
    { digest: null, error: 'gh api returned non-array response' },
  )
  assert.deepEqual(
    fetchGhcrDigestViaGh('org/pkg', 'v1', {
      spawn: (() => ({
        status: 0,
        stdout: JSON.stringify([
          { name: 'sha256:def456', metadata: { container: { tags: ['v1'] } } },
        ]),
      })) as never,
    }),
    { digest: 'sha256:def456' },
  )
  assert.deepEqual(
    fetchGhcrDigestViaGh('org/pkg', 'v1', {
      spawn: (() => ({
        status: 0,
        stdout: JSON.stringify([]),
      })) as never,
    }),
    { digest: null, error: 'tag v1 not found in GHCR versions' },
  )
  assert.equal(
    fetchGhcrDigestViaGh('org/pkg', 'v1', {
      spawn: (() => ({ status: 0, stdout: 'not-json' })) as never,
    }).digest,
    null,
  )

  assert.deepEqual(
    fetchGhcrDigest('org/pkg', 'v1', {
      viaOras: () => ({ digest: 'sha256:111' }),
    }),
    { digest: 'sha256:111' },
  )
  assert.deepEqual(
    fetchGhcrDigest('org/pkg', 'v1', {
      viaOras: () => ({ digest: null, error: 'oras fail' }),
      viaGh: () => ({ digest: 'sha256:222' }),
    }),
    { digest: 'sha256:222' },
  )
  assert.deepEqual(
    fetchGhcrDigest('org/pkg', 'v1', {
      viaOras: () => ({ digest: null, error: 'oras fail' }),
      viaGh: () => ({ digest: null, error: 'gh fail' }),
    }),
    { digest: null, error: 'oras fail; gh fail' },
  )
  assert.deepEqual(
    fetchGhcrDigest('org/pkg', 'v1', {
      viaOras: () => ({ digest: null }),
      viaGh: () => ({ digest: null }),
    }),
    { digest: null, error: 'lookup failed' },
  )
})

test('refresh-security-snapshots main handles missing files, check mode, and snapshot updates', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-snapshots-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  assert.equal(main([], { rootDir: dir }), 1)
  assert.equal(main(['--json'], { rootDir: dir }), 1)

  const snapPath = path.join(dir, DEFAULT_SNAPSHOTS_PATH)
  mkdirSync(path.dirname(snapPath), { recursive: true })
  writeFileSync(
    snapPath,
    JSON.stringify({
      repository: 'org/tools',
      tools: {
        zizmor: {
          baseVersion: '1.0.0',
          platforms: {
            'linux-x64': { sha256: 'aaa' },
            'darwin-arm64': { digest: 'sha256:bbb' },
          },
        },
        legacy: { digest: 'sha256:old' },
        trivy: { tag: 'trivy-1', digest: 'sha256:old' },
      },
    }),
    'utf8',
  )

  const currentFetch = (_repo: string, tag: string) => {
    if (tag === 'zizmor-1.0.0-linux-x64') {
      return { digest: 'sha256:aaa' }
    }
    if (tag === 'zizmor-1.0.0-darwin-arm64') {
      return { digest: 'sha256:bbb' }
    }
    return { digest: 'sha256:old' }
  }
  assert.equal(
    main(['--check'], { rootDir: dir, fetchDigest: currentFetch }),
    0,
  )
  assert.equal(
    main(['--check', '--json'], { rootDir: dir, fetchDigest: currentFetch }),
    0,
  )

  const staleAndFailFetch = (_repo: string, tag: string) => {
    if (tag === 'trivy-1') {
      return { digest: null, error: 'not found' }
    }
    return { digest: 'sha256:new' }
  }
  assert.equal(
    main(['--check'], { rootDir: dir, fetchDigest: staleAndFailFetch }),
    1,
  )
  assert.equal(main([], { rootDir: dir, fetchDigest: staleAndFailFetch }), 1)
  assert.equal(
    main(['--json'], { rootDir: dir, fetchDigest: staleAndFailFetch }),
    1,
  )

  const successFetch = () => ({ digest: 'sha256:new2' })
  assert.equal(main([], { rootDir: dir, fetchDigest: successFetch }), 0)
  const updated = JSON.parse(readFileSync(snapPath, 'utf8')) as {
    tools: {
      zizmor: {
        platforms: {
          'linux-x64': { sha256: string }
          'darwin-arm64': { digest: string }
        }
      }
      trivy: { digest: string }
    }
  }
  assert.equal(updated.tools.zizmor.platforms['linux-x64'].sha256, 'new2')
  assert.equal(
    updated.tools.zizmor.platforms['darwin-arm64'].digest,
    'sha256:new2',
  )
  assert.equal(updated.tools.trivy.digest, 'sha256:new2')
})

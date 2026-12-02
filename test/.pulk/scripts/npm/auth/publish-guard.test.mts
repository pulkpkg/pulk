import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { REPO_ROOT } from '../../../../../.pulk/scripts/paths.mts'
import {
  assertPublishableManifest,
  findUnpublishableProtocols,
  isTarballPublishTarget,
} from '../../../../../.pulk/scripts/npm/auth/publish-guard.mts'

test('regression: rejects @8h/wasm@0.1.4 workspace:* dependency under npm publish', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-publish-guard-'))
  try {
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: '@8h/wasm',
        version: '0.1.4',
        dependencies: { '@8h/decoder': 'workspace:*' },
      }),
    )
    assert.throws(
      () =>
        assertPublishableManifest(dir, ['publish', '--access', 'public'], 'npm'),
      /dependencies\.@8h\/decoder: "workspace:\*"/u,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('findUnpublishableProtocols rejects workspace/catalog/link/file/portal/patch in published sections', () => {
  const manifest = {
    dependencies: {
      a: 'workspace:*',
      b: 'catalog:',
      c: '0.1.2',
      d: 'npm:@8h/oxc-parser@0.1.2',
    },
    optionalDependencies: {
      e: 'link:../local',
      f: 'file:../tar.tgz',
    },
    peerDependencies: {
      g: 'portal:../p',
      h: 'patch:pkg@1.0.0#./x.patch',
    },
    devDependencies: {
      vitest: 'workspace:*',
      eslint: 'catalog:',
    },
  }

  const npmFindings = findUnpublishableProtocols(manifest, { tool: 'npm' })
  assert.equal(npmFindings.length, 6)

  const pnpmFindings = findUnpublishableProtocols(manifest, { tool: 'pnpm' })
  assert.deepEqual(
    pnpmFindings.map(f => f.protocol),
    ['link:', 'file:', 'portal:', 'patch:'],
  )
})

test('isTarballPublishTarget skips cwd check for explicit .tgz/.tar.gz tarballs', () => {
  assert.equal(isTarballPublishTarget(['publish', 'pkg-0.1.0.tgz']), true)
  assert.equal(isTarballPublishTarget(['publish', 'pkg-0.1.0.tar.gz']), true)
  assert.equal(isTarballPublishTarget(['publish', '--access', 'public']), false)
})

test('e2e: run.mts publish fails closed before spawning npm when workspace:* is present', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-publish-guard-e2e-'))
  try {
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: '@8h/wasm',
        version: '0.1.4',
        dependencies: { '@8h/decoder': 'workspace:*' },
      }),
    )
    const run = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, '.pulk/scripts/npm/auth/run.mts'),
        'publish',
        '--access',
        'public',
      ],
      { cwd: dir, encoding: 'utf8' },
    )
    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /workspace:\*/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

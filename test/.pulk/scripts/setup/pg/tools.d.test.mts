import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import type {
  installGuardRuntimeSync as InstallGuardRuntimeSyncDecl,
  pnpmPinLines as PnpmPinLinesDecl,
  pnpmProxyShimLines as PnpmProxyShimLinesDecl,
  guardSetupPath as GuardSetupPathDecl,
  refreshPnpmShim as RefreshPnpmShimDecl,
} from '../../../../../.pulk/scripts/setup/pg/tools.d.mts'
import {
  installGuardRuntimeSync,
  pnpmPinLines,
  pnpmProxyShimLines,
  guardSetupPath,
  refreshPnpmShim,
} from '../../../../../.pulk/scripts/setup/pg/tools.mts'
import { guardBinaryPath } from '../../../../../packages/guard/shims.mts'

const declPath = fileURLToPath(
  new URL(
    '../../../../../.pulk/scripts/setup/pg/tools.d.mts',
    import.meta.url,
  ),
)

describe('tools-guard.d.mts', () => {
  it('declares all exported helpers matching tools-guard.mjs', () => {
    const content = readFileSync(declPath, 'utf8')
    for (const fragment of [
      'export declare function installGuardRuntimeSync(',
      'export declare function pnpmProxyShimLines(',
      'export declare function pnpmPinLines(',
      'export declare function refreshPnpmShim(',
      'export declare function guardSetupPath(): string',
    ]) {
      assert.ok(content.includes(fragment), `missing declaration: ${fragment}`)
    }

    const typedInstall: typeof InstallGuardRuntimeSyncDecl =
      installGuardRuntimeSync
    const typedShimLines: typeof PnpmProxyShimLinesDecl = pnpmProxyShimLines
    const typedPinLines: typeof PnpmPinLinesDecl = pnpmPinLines
    const typedRefresh: typeof RefreshPnpmShimDecl = refreshPnpmShim
    const typedSetupPath: typeof GuardSetupPathDecl = guardSetupPath

    assert.equal(typeof typedInstall, 'function')
    assert.equal(typeof typedShimLines, 'function')
    assert.equal(typeof typedPinLines, 'function')
    assert.equal(typeof typedRefresh, 'function')
    assert.equal(typeof typedSetupPath, 'function')
  })

  it('works end-to-end through the typed declaration signatures', t => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-purl-decl-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const typedInstall: typeof InstallGuardRuntimeSyncDecl =
      installGuardRuntimeSync
    const typedPinLines: typeof PnpmPinLinesDecl = pnpmPinLines
    const typedShimLines: typeof PnpmProxyShimLinesDecl = pnpmProxyShimLines
    const typedRefresh: typeof RefreshPnpmShimDecl = refreshPnpmShim
    const typedSetupPath: typeof GuardSetupPathDecl = guardSetupPath

    const runtimeRoot = path.join(root, 'runtime')
    const binary = typedInstall(root, runtimeRoot, false, {
      spawnSync: () => {
        const dest = guardBinaryPath(runtimeRoot, false)
        mkdirSync(path.dirname(dest), { recursive: true })
        writeFileSync(dest, 'bin', { mode: 0o700 })
        return { status: 0 }
      },
    })
    assert.equal(binary, guardBinaryPath(runtimeRoot, false))

    const pin = typedPinLines('/tools/pnpm', '12.23.0', false)
    assert.ok(pin.some(line => line.includes('12.23.0')))

    const shimLines = typedShimLines({
      real: '/tools/pnpm',
      proxy: binary,
      version: '12.23.0',
      windows: false,
    })
    assert.ok(
      shimLines.some(line => line.includes('PULK_GUARD_ACTIVE_PNPM')),
    )

    const shimDir = path.join(root, 'bin')
    const real = path.join(root, 'real-pnpm')
    writeFileSync(real, '#!/bin/sh\n', { mode: 0o700 })
    const shimPath = typedRefresh(real, {
      repoRoot: root,
      runtimeRoot,
      shimDir,
      pnpmVersion: '12.23.0',
      windows: false,
      installRuntime: (_repo, rt, win) => guardBinaryPath(rt, win),
    })
    assert.equal(shimPath, path.join(shimDir, 'pnpm'))
    assert.match(typedSetupPath(), /pg\/shims\.mts$/u)
  })
})

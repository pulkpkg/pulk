import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'

import {
  GUARD_SHIM_COMMANDS,
  posixGuardShimLines,
  guardBinaryPath,
  guardSentinel,
  windowsGuardShimLines,
} from '../../../packages/guard/shims.mts'

test('Pulk Guard binary path and package-manager list include supported ecosystems', () => {
  assert.equal(
    guardBinaryPath('/runtime', false),
    path.join('/runtime', 'bin', 'pulk-guard'),
  )
  assert.equal(
    guardBinaryPath('/runtime', true),
    path.join('/runtime', 'bin', 'pulk-guard.exe'),
  )
  assert.equal(
    guardBinaryPath('/runtime'),
    path.join(
      '/runtime',
      'bin',
      process.platform === 'win32' ? 'pulk-guard.exe' : 'pulk-guard',
    ),
  )
  assert.deepEqual(GUARD_SHIM_COMMANDS, [
    'npm',
    'pnpm',
    'yarn',
    'zpm',
    'vlt',
    'aube',
    'mise',
    'pip',
    'pip3',
    'uv',
    'cargo',
    'go',
    'mvn',
    'gradle',
    'gem',
    'bundle',
    'bundler',
    'nuget',
    'dotnet',
  ])
})

test('Pulk Guard generates valid POSIX and Windows shims for every supported ecosystem', () => {
  for (const command of GUARD_SHIM_COMMANDS) {
    const sentinel = guardSentinel(command)
    const posix = posixGuardShimLines(
      command,
      `/usr/local/bin/${command}`,
      '/runtime/bin/pulk-guard',
    ).join('\n')
    assert.ok(posix.includes(sentinel), `${command} POSIX sentinel`)
    assert.ok(
      posix.includes(`'/usr/local/bin/${command}'`),
      `${command} POSIX target`,
    )
    const win = windowsGuardShimLines(
      command,
      `C:\\Tools\\${command}.exe`,
      'C:\\runtime\\bin\\pulk-guard.exe',
    ).join('\n')
    assert.ok(win.includes(sentinel), `${command} Windows sentinel`)
    assert.ok(
      win.includes(`C:\\Tools\\${command}.exe`),
      `${command} Windows target`,
    )
  }
})

test('Pulk Guard recursion sentinel and POSIX wrapper safely quote paths', () => {
  assert.equal(guardSentinel('pip-3'), 'PULK_GUARD_ACTIVE_PIP_3')
  const body = posixGuardShimLines(
    'pnpm',
    "/tmp/a'b/pnpm",
    '/runtime/bin/pulk-guard',
  ).join('\n')
  assert.match(body, /PULK_GUARD_ACTIVE_PNPM/u)
  assert.match(body, /a'\\''b/u)
  assert.match(body, /pulk-guard/u)
})

test('Pulk Guard Windows wrapper preserves executable and arguments', () => {
  const body = windowsGuardShimLines(
    'cargo',
    'C:\\Tools\\cargo.exe',
    'C:\\runtime\\bin\\pulk-guard.exe',
  ).join('\n')
  assert.match(body, /PULK_GUARD_ACTIVE_CARGO/u)
  assert.match(body, /C:\\Tools\\cargo\.exe/u)
  assert.match(body, /%\*/u)
})

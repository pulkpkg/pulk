import path from 'node:path'
import process from 'node:process'

// Covers supported package-manager ecosystems with the Pulk Guard's shared
// request path; `bundle` and `dotnet` are the native CLI aliases for bundler
// and NuGet workflows.
export const GUARD_SHIM_COMMANDS = Object.freeze([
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

export function guardBinaryPath(
  runtimeRoot: string,
  windows = process.platform === 'win32',
): string {
  return path.join(
    runtimeRoot,
    'bin',
    windows ? 'pulk-guard.exe' : 'pulk-guard',
  )
}

export function guardSentinel(command: string): string {
  return (
    'PULK_GUARD_ACTIVE_' +
    command.toUpperCase().replace(/[^A-Z0-9]/gu, '_')
  )
}

export function posixGuardShimLines(
  command: string,
  real: string,
  proxy: string,
): string[] {
  const sentinel = guardSentinel(command)
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'"
  return [
    '#!/bin/bash',
    'if [ -n "${' + sentinel + ':-}" ]; then',
    '  exec ' + quote(real) + ' "$@"',
    'fi',
    'export ' + sentinel + '=1',
    'exec ' + quote(proxy) + ' -- ' + quote(real) + ' "$@"',
  ]
}

export function windowsGuardShimLines(
  command: string,
  real: string,
  proxy: string,
): string[] {
  const sentinel = guardSentinel(command)
  return [
    '@echo off',
    'if defined ' + sentinel + ' goto :real',
    'set "' + sentinel + '=1"',
    '"' + proxy + '" -- "' + real + '" %*',
    'exit /b %errorlevel%',
    ':real',
    '"' + real + '" %*',
    'exit /b %errorlevel%',
  ]
}

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import * as facade from '@optique/core/facade'

import { DISTRIBUTION } from '../../../src/pulk/catalog.mts'
import { main, parser } from '../../../src/pulk/cli.mts'
import {
  buildLoginCommand,
  resolveLoginTarget,
  runLogin,
} from '../../../src/pulk/login.mts'
import { formatBlock } from '../../../packages/ai/catalog/hooks/pulk/npm-2fa-needs-pty-guard/index.mts'

function makeTempDir(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-login-test-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return dir
}

test('CLI parser parses login with optional target and flags', t => {
  const dir = makeTempDir(t)
  const parsedBare = facade.runParserSync(parser(), 'pulk', ['login'])
  assert.equal(parsedBare.task, 'login')
  assert.equal(parsedBare.target, undefined)
  assert.equal(parsedBare.npm, false)

  const parsedNpm = facade.runParserSync(parser(), 'pulk', [
    'login',
    'npm',
    '--npm',
  ])
  assert.equal(parsedNpm.task, 'login')
  assert.equal(parsedNpm.target, 'npm')
  assert.equal(parsedNpm.npm, true)

  const parsedGh = facade.runParserSync(parser(), 'pulk', ['login', 'gh'])
  assert.equal(parsedGh.task, 'login')
  assert.equal(parsedGh.target, 'gh')

  const parsedCargo = facade.runParserSync(parser(), 'pulk', [
    'login',
    '--root',
    dir,
    'cargo',
  ])
  assert.equal(parsedCargo.task, 'login')
  assert.equal(parsedCargo.target, 'cargo')
  assert.equal(parsedCargo.root, dir)

  let failedCode: number | undefined
  facade.runParserSync(parser(), 'pulk', ['login', 'pypi'], {
    onError: code => {
      failedCode = code
      return 'error'
    },
  })
  assert.equal(failedCode, 1)
})

test('resolveLoginTarget respects explicit targets, --npm flag, and repo auto-detection', t => {
  const jsRoot = makeTempDir(t)
  writeFileSync(path.join(jsRoot, 'package.json'), '{"name":"demo"}\n')
  assert.equal(resolveLoginTarget(jsRoot, {}), 'npm')
  assert.equal(resolveLoginTarget(jsRoot, { target: 'gh' }), 'gh')
  assert.equal(resolveLoginTarget(jsRoot, { target: 'cargo' }), 'cargo')
  assert.equal(resolveLoginTarget(jsRoot, { npm: true }), 'npm')

  assert.throws(
    () => resolveLoginTarget(jsRoot, { target: 'cargo', npm: true }),
    /--npm flag is only valid for "pulk login npm"/,
  )
  assert.throws(
    () => resolveLoginTarget(jsRoot, { target: 'gh', npm: true }),
    /--npm flag is only valid for "pulk login npm"/,
  )

  const rustRoot = makeTempDir(t)
  writeFileSync(
    path.join(rustRoot, 'Cargo.toml'),
    '[package]\nname = "demo"\nversion = "0.1.0"\n',
  )
  assert.equal(resolveLoginTarget(rustRoot, {}), 'cargo')

  // Root JS wins over nested Rust crates (like pulk itself).
  const rootJsWithNestedRust = makeTempDir(t)
  writeFileSync(
    path.join(rootJsWithNestedRust, 'package.json'),
    '{"name":"mono"}\n',
  )
  mkdirSync(path.join(rootJsWithNestedRust, 'crates/helper'), {
    recursive: true,
  })
  writeFileSync(
    path.join(rootJsWithNestedRust, 'crates/helper/Cargo.toml'),
    '[package]\nname = "helper"\nversion = "0.1.0"\n',
  )
  assert.equal(resolveLoginTarget(rootJsWithNestedRust, {}), 'npm')

  // Both JS and Rust at root is ambiguous.
  const mixedRoot = makeTempDir(t)
  writeFileSync(path.join(mixedRoot, 'package.json'), '{"name":"mixed"}\n')
  writeFileSync(
    path.join(mixedRoot, 'Cargo.toml'),
    '[package]\nname = "mixed"\nversion = "0.1.0"\n',
  )
  assert.throws(
    () => resolveLoginTarget(mixedRoot, {}),
    /Multiple ecosystems detected \(cargo, npm\)/,
  )

  // Nested single ecosystem when root has neither.
  const nestedRustOnly = makeTempDir(t)
  mkdirSync(path.join(nestedRustOnly, 'crates/app'), { recursive: true })
  writeFileSync(
    path.join(nestedRustOnly, 'crates/app/Cargo.toml'),
    '[package]\nname = "app"\nversion = "0.1.0"\n',
  )
  assert.equal(resolveLoginTarget(nestedRustOnly, {}), 'cargo')

  // Nested mixed ecosystems when root has neither is ambiguous.
  const nestedMixed = makeTempDir(t)
  mkdirSync(path.join(nestedMixed, 'packages/web'), { recursive: true })
  mkdirSync(path.join(nestedMixed, 'crates/app'), { recursive: true })
  writeFileSync(
    path.join(nestedMixed, 'packages/web/package.json'),
    '{"name":"web"}\n',
  )
  writeFileSync(
    path.join(nestedMixed, 'crates/app/Cargo.toml'),
    '[package]\nname = "app"\nversion = "0.1.0"\n',
  )
  assert.throws(
    () => resolveLoginTarget(nestedMixed, {}),
    /Multiple ecosystems detected \(cargo, npm\)/,
  )

  // Neither JS nor Rust fails with clear guidance.
  const emptyRoot = makeTempDir(t)
  assert.throws(
    () => resolveLoginTarget(emptyRoot, {}),
    /No npm or Cargo context detected/,
  )

  // Explicit targets and --npm do not walk or parse broken manifests.
  const brokenRoot = makeTempDir(t)
  writeFileSync(path.join(brokenRoot, 'package.json'), '{not-valid-json')
  assert.equal(resolveLoginTarget(brokenRoot, { target: 'gh' }), 'gh')
  assert.equal(resolveLoginTarget(brokenRoot, { target: 'npm' }), 'npm')
  assert.equal(resolveLoginTarget(brokenRoot, { target: 'cargo' }), 'cargo')
  assert.equal(resolveLoginTarget(brokenRoot, { npm: true }), 'npm')
})

test('buildLoginCommand maps npm, gh, and cargo targets and prefers repo-local scripts', t => {
  const root = makeTempDir(t)
  const npmCmd = buildLoginCommand({ target: 'npm' }, root)
  assert.equal(npmCmd.target, 'npm')
  assert.match(
    npmCmd.script.replaceAll('\\', '/'),
    /\.pulk\/scripts\/npm\/auth\/run\.mts$/,
  )
  assert.deepEqual(npmCmd.args, ['login'])
  assert.equal(npmCmd.cwd, root)

  const npmForcedCmd = buildLoginCommand({ target: 'npm', npm: true }, root)
  assert.deepEqual(npmForcedCmd.args, ['login', '--npm'])

  const ghCmd = buildLoginCommand({ target: 'gh' }, root)
  assert.equal(ghCmd.target, 'gh')
  assert.match(
    ghCmd.script.replaceAll('\\', '/'),
    /\.pulk\/scripts\/gh\/auth\.mts$/,
  )
  assert.deepEqual(ghCmd.args, ['login'])

  const cargoCmd = buildLoginCommand({ target: 'cargo' }, root)
  assert.equal(cargoCmd.target, 'cargo')
  assert.match(
    cargoCmd.script.replaceAll('\\', '/'),
    /\.pulk\/scripts\/registry\/cargo\/auth\.mts$/,
  )
  assert.deepEqual(cargoCmd.args, [])

  // Prefers local script when present in root.
  const localGh = path.join(root, '.pulk/scripts/gh/auth.mts')
  mkdirSync(path.dirname(localGh), { recursive: true })
  writeFileSync(localGh, '// local override\n')
  const localGhCmd = buildLoginCommand({ target: 'gh' }, root)
  assert.equal(localGhCmd.script, localGh)

  // Falls back to checkout root when sourceRoot is the built dist/ directory.
  const distNpmCmd = buildLoginCommand({ target: 'npm' }, root, {
    sourceRoot: DISTRIBUTION,
  })
  assert.match(
    distNpmCmd.script.replaceAll('\\', '/'),
    /\.pulk\/scripts\/npm\/auth\/run\.mts$/,
  )

  // Missing script in both root and sourceRoot throws.
  const missingSource = makeTempDir(t)
  assert.throws(
    () =>
      buildLoginCommand({ target: 'cargo' }, root, {
        sourceRoot: missingSource,
      }),
    /Login script for "cargo" is not available/,
  )
})

test('runLogin executes resolved command and propagates exit status and errors', t => {
  const root = makeTempDir(t)
  const previousExitCode = process.exitCode
  t.after(() => {
    process.exitCode = previousExitCode
  })

  const calls: Array<{
    command: string
    args: readonly string[]
    cwd: string
  }> = []
  const cmd = runLogin({ target: 'gh' }, root, {
    runner: (command, args, options) => {
      calls.push({ command, args, cwd: options.cwd })
      return { status: 0 }
    },
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.command, process.execPath)
  assert.deepEqual(calls[0]!.args, [cmd.script, 'login'])
  assert.equal(calls[0]!.cwd, root)

  runLogin({ target: 'cargo' }, root, {
    runner: () => ({ status: 7 }),
  })
  assert.equal(process.exitCode, 7)

  assert.throws(
    () =>
      runLogin({ target: 'npm' }, root, {
        runner: () => ({ error: new Error('spawn boom') }),
      }),
    /spawn boom/,
  )
})

test('CLI main dispatches login inside a Git subdirectory and outside Git repos', async t => {
  const prevExitCode = process.exitCode
  t.after(() => {
    process.exitCode = prevExitCode
  })

  // Inside a Git repo invoked from a nested subdirectory resolves to Git root.
  const gitRepo = makeTempDir(t)
  const init = spawnSync('git', ['init', '--quiet', gitRepo], {
    encoding: 'utf8',
  })
  assert.equal(init.status, 0, init.stderr)
  writeFileSync(path.join(gitRepo, 'package.json'), '{"name":"demo"}\n')
  const nestedDir = path.join(gitRepo, 'packages/app')
  mkdirSync(nestedDir, { recursive: true })
  const logFile = path.join(gitRepo, 'invoked.json')
  const stubNpm = path.join(gitRepo, '.pulk/scripts/npm/auth/run.mts')
  mkdirSync(path.dirname(stubNpm), { recursive: true })
  writeFileSync(
    stubNpm,
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }))\n`,
  )

  process.exitCode = undefined
  await main(['login', '--root', nestedDir])
  assert.equal(process.exitCode, undefined)
  const gitPayload = JSON.parse(readFileSync(logFile, 'utf8'))
  assert.deepEqual(gitPayload.args, ['login'])
  assert.equal(realpathSync(gitPayload.cwd), realpathSync(gitRepo))

  // Outside a Git repo still works via realpath fallback.
  const plainDir = makeTempDir(t)
  const plainLog = path.join(plainDir, 'gh-invoked.json')
  const stubGh = path.join(plainDir, '.pulk/scripts/gh/auth.mts')
  mkdirSync(path.dirname(stubGh), { recursive: true })
  writeFileSync(
    stubGh,
    `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(plainLog)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }))\n`,
  )

  process.exitCode = undefined
  await main(['login', 'gh', '--root', plainDir])
  assert.equal(process.exitCode, undefined)
  const plainPayload = JSON.parse(readFileSync(plainLog, 'utf8'))
  assert.deepEqual(plainPayload.args, ['login'])
  assert.equal(realpathSync(plainPayload.cwd), realpathSync(plainDir))
})

test('npm-2fa-needs-pty-guard recommends pulk login npm for npm login', () => {
  const output = formatBlock({ detected: true, operation: 'login' }, undefined)
  assert.match(output, /pulk login npm/)
})

import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { main as runShipBranchMain } from '../../../scripts/git/ship-branch.mts'
import { pickBestCandidate } from '../../../scripts/quality/image/optim/shared.mts'
import {
  bumpPackageJsonPnpmFloor,
  bumpStaleWorkflowPnpmPins,
} from '../../../scripts/update/pnpm/migrate-workspace-helpers.mts'
import { discoverAdoptedRepos } from '../../../scripts/pulk/adopted-discover.mts'
import { runAdoptedCli } from '../../../scripts/pulk/adopted.mts'

test('git/ship-branch main covers text error, failed step, and noop output', () => {
  const logs: string[] = []
  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  try {
    // Origin drift error -> result.error (hits checkOriginDrift & main error log)
    const errCode = runShipBranchMain(['--message', 'chore: test'], {
      capture: (_cmd, args) => {
        if (args.includes('--abbrev-ref')) {
          return { status: 0, stdout: 'main\n', stderr: '' }
        }
        if (args.includes('--porcelain')) {
          return { status: 0, stdout: ' M a.mts\n', stderr: '' }
        }
        if (args.includes('--count')) {
          return { status: 0, stdout: '1\n', stderr: '' }
        }
        if (args.includes('--verify')) {
          return { status: 1, stdout: '', stderr: '' }
        }
        if (args.includes('ls-remote')) {
          return {
            status: 0,
            stdout: `${'a'.repeat(40)}\trefs/heads/main\n`,
            stderr: '',
          }
        }
        return { status: 0, stdout: `${'b'.repeat(40)}\n`, stderr: '' }
      },
      exec: () => 0,
    })
    assert.notEqual(errCode, 0)
    assert.ok(errs.some(e => e.includes('[ship-branch]')))

    // Clean tree -> noop text output
    const noopCode = runShipBranchMain(
      ['--message', 'chore: test', '--no-push'],
      {
        capture: (_cmd, args) => {
          if (args.includes('--abbrev-ref')) {
            return { status: 0, stdout: 'feat/demo\n', stderr: '' }
          }
          if (args.includes('--porcelain')) {
            return { status: 0, stdout: '', stderr: '' }
          }
          if (args.includes('--count')) {
            return { status: 0, stdout: '1\n', stderr: '' }
          }
          return { status: 0, stdout: 'abc123\n', stderr: '' }
        },
        exec: () => 0,
      },
    )
    assert.equal(noopCode, 0)
    assert.ok(logs.some(l => l.includes('[ship-branch] noop')))

    // Failed step -> result.failed text output
    const failCode = runShipBranchMain(
      ['--message', 'chore: test', '--no-push'],
      {
        capture: (_cmd, args) => {
          if (args.includes('--abbrev-ref')) {
            return { status: 0, stdout: 'feat/demo\n', stderr: '' }
          }
          if (args.includes('--porcelain')) {
            return { status: 0, stdout: ' M a.mts\n', stderr: '' }
          }
          if (args.includes('--count')) {
            return { status: 0, stdout: '1\n', stderr: '' }
          }
          return { status: 0, stdout: 'abc123\n', stderr: '' }
        },
        exec: (_cmd, args) => (args.includes('commit') ? 1 : 0),
      },
    )
    assert.equal(failCode, 1)
    assert.ok(errs.some(e => e.includes('step failed')))
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

test('quality/image/optim/shared pickBestCandidate covers tie-breakers (sum, oxipng preference, target)', () => {
  const baseSim = {
    rgb: 0.995,
    alpha: 0.995,
    pixelDiffs: 0,
    width: 10,
    height: 10,
  }
  const candA = {
    tool: 'slimdeer' as const,
    candidate: 'a.png',
    afterBytes: 100,
    target: 80,
    similarity: { ...baseSim, rgb: 0.99, alpha: 0.998 },
  }
  const candB = {
    tool: 'slimdeer' as const,
    candidate: 'b.png',
    afterBytes: 100,
    target: 80,
    similarity: { ...baseSim, rgb: 0.99, alpha: 0.999 },
  }
  assert.equal(pickBestCandidate([candA, candB])?.candidate, 'b.png')

  const oxi = {
    tool: 'oxipng' as const,
    candidate: 'oxi.png',
    afterBytes: 100,
    target: 80,
    similarity: baseSim,
  }
  const slim = {
    tool: 'slimdeer' as const,
    candidate: 'slim.png',
    afterBytes: 100,
    target: 90,
    similarity: baseSim,
  }
  assert.equal(pickBestCandidate([slim, oxi])?.candidate, 'oxi.png')
  assert.equal(pickBestCandidate([oxi, slim])?.candidate, 'oxi.png')

  const t1 = { ...slim, candidate: 't1.png', target: 70 }
  const t2 = { ...slim, candidate: 't2.png', target: 90 }
  assert.equal(pickBestCandidate([t1, t2])?.candidate, 't2.png')
})

test('pulk/adopted-discover and adopted CLI cover nonexistent/file baseDir, dotfiles, and --fix-hooks --apply', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-discover-extra-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  assert.deepEqual(
    discoverAdoptedRepos({ baseDir: path.join(tmp, 'missing') }),
    [],
  )
  const notADir = path.join(tmp, 'file.txt')
  writeFileSync(notADir, 'hi')
  assert.deepEqual(discoverAdoptedRepos({ baseDir: notADir }), [])

  // Dotfile and node_modules skipped
  const base = path.join(tmp, 'base')
  mkdirSync(path.join(base, '.hidden/.pulk'), { recursive: true })
  mkdirSync(path.join(base, 'node_modules/.pulk'), { recursive: true })
  mkdirSync(path.join(base, 'repo-ok/.pulk/scripts/git-hooks'), {
    recursive: true,
  })
  mkdirSync(path.join(base, 'repo-ok/.pulk/scripts/repository'), {
    recursive: true,
  })
  mkdirSync(path.join(base, 'repo-ok/.githooks'), { recursive: true })
  writeFileSync(
    path.join(base, 'repo-ok/package.json'),
    JSON.stringify({ name: 'repo-ok' }),
  )
  writeFileSync(
    path.join(base, 'repo-ok/.pulk/scripts/git-hooks/dispatch.mts'),
    "export const handlers = { 'pre-commit': () => 0 }\n",
  )
  writeFileSync(
    path.join(base, 'repo-ok/.pulk/scripts/repository/commands.mts'),
    'export const ok = true\n',
  )
  const hookPath = path.join(base, 'repo-ok/.githooks/pre-commit')
  writeFileSync(
    hookPath,
    '#!/bin/sh\nset -e\nnode .pulk/scripts/git-hooks/dispatch.mts pre-commit\n',
  )
  chmodSync(hookPath, 0o755)

  const repos = discoverAdoptedRepos({
    baseDir: base,
    excludeDir: path.join(tmp, 'other'),
  })
  assert.equal(repos.length, 1)

  const origLog = console.log
  const origErr = console.error
  console.log = () => {}
  console.error = () => {}
  try {
    // OK hook output + audit passed output
    assert.equal(runAdoptedCli(['--fix-hooks', `--base-dir=${base}`]), 0)
    // Make hook non-executable and fix it with --apply
    chmodSync(hookPath, 0o644)
    assert.equal(
      runAdoptedCli(['--fix-hooks', '--apply', `--base-dir=${base}`]),
      0,
    )
    // Add a repo with no hook to hit !item.present continue branch
    mkdirSync(path.join(base, 'repo-nohook/.pulk'), { recursive: true })
    writeFileSync(
      path.join(base, 'repo-nohook/package.json'),
      JSON.stringify({ name: 'repo-nohook' }),
    )
    assert.equal(runAdoptedCli(['--fix-hooks', `--base-dir=${base}`]), 0)
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

test('update/pnpm/migrate-workspace-helpers covers malformed package.json, non-object devEngines item, and unreadable workflow dir', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-mig-help-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  writeFileSync(path.join(tmp, 'package.json'), '{not-json')
  assert.equal(bumpPackageJsonPnpmFloor(tmp, { apply: false }).changed, false)

  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      engines: { pnpm: 123 },
      devEngines: {
        packageManager: [null, { name: 'pnpm', version: '>=10.0.0' }],
      },
    }),
  )
  assert.equal(bumpPackageJsonPnpmFloor(tmp, { apply: false }).changed, true)

  // Make .github/workflows a regular file so readdirSync throws
  mkdirSync(path.join(tmp, '.github'), { recursive: true })
  writeFileSync(path.join(tmp, '.github/workflows'), 'not-a-dir')
  assert.equal(bumpStaleWorkflowPnpmPins(tmp, { apply: false }).changed, false)
})

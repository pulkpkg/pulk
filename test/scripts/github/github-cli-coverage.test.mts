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
import process from 'node:process'
import test from 'node:test'

import {
  checkActionsLock,
  main as runActionsLockMain,
  runActionsLock,
} from '../../../scripts/github/actions-lock.mts'
import { main as runGhcrAuditMain } from '../../../scripts/github/ghcr-audit.mts'
import { main as runGistMain } from '../../../scripts/github/gist.mts'
import { main as runWorkflowsMain } from '../../../scripts/github/workflows.mts'

function writeExe(dir: string, name: string, body: string): void {
  const p = path.join(dir, name)
  writeFileSync(p, `#!/bin/sh\n${body}\n`, 'utf8')
  chmodSync(p, 0o755)
}

function withFakePath(
  binDir: string,
  extraEnv: Record<string, string | undefined>,
  fn: () => void,
): void {
  const prevPath = process.env['PATH']
  const prevExtra: Record<string, string | undefined> = {}
  process.env['PATH'] = `${binDir}:/usr/bin:/bin`
  for (const [k, v] of Object.entries(extraEnv)) {
    prevExtra[k] = process.env[k]
    if (v === undefined) {
      delete process.env[k]
    } else {
      process.env[k] = v
    }
  }
  const origLog = console.log
  const origErr = console.error
  const origStdoutWrite = process.stdout.write.bind(process.stdout)
  const origStderrWrite = process.stderr.write.bind(process.stderr)
  console.log = () => {}
  console.error = () => {}
  process.stdout.write = (() => true) as typeof process.stdout.write
  process.stderr.write = (() => true) as typeof process.stderr.write
  try {
    fn()
  } finally {
    console.log = origLog
    console.error = origErr
    process.stdout.write = origStdoutWrite
    process.stderr.write = origStderrWrite
    process.env['PATH'] = prevPath
    for (const [k, v] of Object.entries(prevExtra)) {
      if (v === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = v
      }
    }
  }
}

test('scripts/github/workflows.mts covers dispatch, dedupe, watch, dry-run text, and error paths', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-gh-wf-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  writeExe(
    bin,
    'gh',
    `if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  if [ "$GH_LIST_FAIL" = "1" ]; then
    echo "list boom" >&2
    exit 3
  fi
  if [ "$GH_LIST_BAD_JSON" = "1" ]; then
    echo "not-json"
    exit 0
  fi
  if [ "$GH_LIST_EMPTY" = "1" ]; then
    echo '[]'
    exit 0
  fi
  echo '[{"databaseId": 101, "workflowName": "CI", "status": "completed", "conclusion": "failure", "headBranch": "main", "url": "https://example.com/101"}]'
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "view" ]; then
  if [ "$GH_VIEW_FAIL" = "1" ]; then
    echo "view boom" >&2
    exit 4
  fi
  echo "failed step log line"
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "cancel" ]; then exit 0; fi
if [ "$1" = "run" ] && [ "$2" = "watch" ]; then
  echo "spinner output that must not leak into json stdout"
  if [ "$GH_WATCH_FAIL" = "1" ]; then exit 5; fi
  exit 0
fi
if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  if [ "$GH_DISPATCH_FAIL" = "1" ]; then
    echo "dispatch boom" >&2
    exit 2
  fi
  exit 0
fi
exit 0`,
  )

  withFakePath(bin, {}, () => {
    assert.equal(runWorkflowsMain(['--json']), 1)
    assert.equal(runWorkflowsMain(['--workflow', 'ci.yml', '--dry-run']), 0)
    assert.equal(
      runWorkflowsMain(['--workflow', 'ci.yml', '--dedupe', '--watch']),
      0,
    )
    assert.equal(runWorkflowsMain(['--workflow', 'ci.yml', '--json']), 0)
    assert.equal(runWorkflowsMain(['--status', '--workflow', 'ci.yml']), 0)
    assert.equal(runWorkflowsMain(['--list', '--ref', 'main', '--json']), 0)
    assert.equal(runWorkflowsMain(['--status', '--dry-run']), 0)
    assert.equal(runWorkflowsMain(['--log-failed', '--dry-run']), 0)
    assert.equal(runWorkflowsMain(['--log-failed', '--workflow', 'ci.yml']), 0)
    assert.equal(
      runWorkflowsMain(['--log-failed', '--run', '101', '--json']),
      0,
    )
    assert.equal(
      runWorkflowsMain([
        '--workflows',
        'a.yml,b.yml',
        '--sequential',
        '--dry-run',
      ]),
      0,
    )
    assert.equal(
      runWorkflowsMain(['--workflows=a.yml,b.yml', '--sequential', '--json']),
      0,
    )
    assert.equal(
      runWorkflowsMain([
        '--workflow=a.yml',
        '--workflow',
        'b.yml',
        '--sequential',
      ]),
      0,
    )
  })
  withFakePath(bin, { GH_DISPATCH_FAIL: '1' }, () => {
    assert.equal(runWorkflowsMain(['--workflow', 'ci.yml']), 2)
    assert.equal(runWorkflowsMain(['--workflow', 'ci.yml', '--json']), 2)
    assert.equal(
      runWorkflowsMain(['--workflows', 'a.yml,b.yml', '--sequential']),
      2,
    )
    assert.equal(
      runWorkflowsMain([
        '--workflows',
        'a.yml,b.yml',
        '--sequential',
        '--json',
      ]),
      2,
    )
  })
  withFakePath(bin, { GH_LIST_FAIL: '1' }, () => {
    assert.equal(runWorkflowsMain(['--status']), 3)
    assert.equal(runWorkflowsMain(['--log-failed', '--json']), 3)
  })
  withFakePath(bin, { GH_LIST_EMPTY: '1' }, () => {
    assert.equal(runWorkflowsMain(['--log-failed']), 1)
  })
  withFakePath(bin, { GH_LIST_BAD_JSON: '1' }, () => {
    assert.equal(runWorkflowsMain(['--status', '--json']), 0)
    assert.equal(runWorkflowsMain(['--log-failed', '--ref', 'main']), 1)
  })
  withFakePath(bin, { GH_VIEW_FAIL: '1' }, () => {
    assert.equal(runWorkflowsMain(['--log-failed', '--run', '101']), 4)
  })
  withFakePath(bin, { GH_WATCH_FAIL: '1' }, () => {
    assert.equal(
      runWorkflowsMain(['--workflows', 'a.yml,b.yml', '--sequential']),
      5,
    )
  })
})

test('scripts/github/ghcr-audit.mts covers live gh api JSON/text output and error paths', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-gh-ghcr-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  writeExe(
    bin,
    'gh',
    `if [ "$GH_FAIL" = "1" ]; then
  echo "api forbidden" >&2
  exit 1
fi
echo '[{"name":"pulk/guard","visibility":"public"},{"name":"pulk/other"}]'`,
  )

  withFakePath(bin, {}, () => {
    assert.equal(runGhcrAuditMain(['--org', 'pulkpkg']), 0)
    assert.equal(runGhcrAuditMain(['--org', 'pulkpkg', '--json']), 0)
  })
  withFakePath(bin, { GH_FAIL: '1' }, () => {
    assert.equal(runGhcrAuditMain(['--org', 'pulkpkg']), 1)
    assert.equal(runGhcrAuditMain(['--org', 'pulkpkg', '--json']), 1)
  })
})

test('scripts/github/gist.mts covers live gh gist create/edit JSON/text and error paths', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-gh-gist-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  writeExe(
    bin,
    'gh',
    `if [ "$GH_FAIL" = "1" ]; then
  echo "gist failed" >&2
  exit 1
fi
echo "https://gist.github.com/abc"`,
  )

  withFakePath(bin, {}, () => {
    assert.equal(runGistMain(['notes.md', '--desc', 'hello']), 0)
    assert.equal(runGistMain(['notes.md', '--id', '123', '--json']), 0)
  })
  withFakePath(bin, { GH_FAIL: '1' }, () => {
    assert.equal(runGistMain(['notes.md']), 1)
    assert.equal(runGistMain(['notes.md', '--json']), 1)
  })
})

test('scripts/github/actions-lock.mts covers missing workflows dir, unlocked refs, default updater, and text CLI output', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-alock-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  assert.deepEqual(checkActionsLock(tmp), { checkedWorkflows: 0, issues: [] })

  mkdirSync(path.join(tmp, '.github/workflows'), { recursive: true })
  writeFileSync(
    path.join(tmp, '.github/workflows/ci.yml'),
    'jobs:\n  t:\n    steps:\n      - uses: actions/checkout@v6\n',
  )
  writeFileSync(
    path.join(tmp, '.github/workflows/actions.lock'),
    "version: 'v0.0.3'\nworkflows:\n  '.github/workflows/ci.yml':\n    - 'actions/setup-node@395ad3262231945c25e8478fd5baf05154b1d79f'\n",
  )
  const unlocked = checkActionsLock(tmp)
  assert.equal(unlocked.issues[0]?.rule, 'unlocked-action-ref')

  const bin = path.join(tmp, 'bin')
  mkdirSync(bin, { recursive: true })
  writeExe(bin, 'gh', 'echo "updater err" >&2\nexit 1')

  withFakePath(bin, {}, () => {
    const failed = runActionsLock({ rootDir: tmp, write: true })
    assert.equal(failed.ok, false)
    assert.match(failed.error ?? '', /updater err/)
    assert.equal(runActionsLockMain(['--write'], tmp), 1)
    assert.equal(runActionsLockMain(['--check'], tmp), 1)
    assert.equal(runActionsLockMain(['--check'], tmp, undefined), 1)
  })

  // Clean repo text output
  const cleanDir = mkdtempSync(path.join(os.tmpdir(), 'pulk-alock-clean-'))
  t.after(() => rmSync(cleanDir, { recursive: true, force: true }))
  withFakePath(bin, {}, () => {
    assert.equal(runActionsLockMain(['--check'], cleanDir), 0)
  })
})

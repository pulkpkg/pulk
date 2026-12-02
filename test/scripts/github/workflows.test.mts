import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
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

import { main, scriptMeta } from '../../../scripts/github/workflows.mts'

test('workflows scriptMeta has describe, help, json, and intents', () => {
  assert.ok(scriptMeta.describe)
  assert.ok(scriptMeta.help)
  assert.equal(scriptMeta.json, 'native')
  assert.ok(Array.isArray(scriptMeta.intents) && scriptMeta.intents.length > 0)
})

test('workflows main() returns 1 when --workflow is missing', () => {
  assert.equal(main([]), 1)
})

test('workflows --dry-run --json outputs planned dispatch payload', () => {
  const res = spawnSync(
    'node',
    [
      'scripts/github/workflows.mts',
      '--workflow',
      'ci.yml',
      '--ref',
      'main',
      '--watch',
      '--dedupe',
      '--dry-run',
      '--json',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(res.status, 0, res.stderr)
  const parsed = JSON.parse(res.stdout.trim()) as {
    ok: boolean
    dryRun: boolean
    workflow: string
    ref: string
    watch: boolean
    dedupe: boolean
  }
  assert.equal(parsed.ok, true)
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.workflow, 'ci.yml')
  assert.equal(parsed.ref, 'main')
  assert.equal(parsed.watch, true)
  assert.equal(parsed.dedupe, true)
})

test('workflows --status, --log-failed, and --sequential dry-run JSON payloads', () => {
  for (const [args, expectedMode] of [
    [
      [
        '--status',
        '--workflow',
        'ci.yml',
        '--limit',
        '5',
        '--dry-run',
        '--json',
      ],
      'status',
    ],
    [['--log-failed', '--run', '42', '--dry-run', '--json'], 'log-failed'],
    [
      ['--workflows', 'a.yml,b.yml', '--sequential', '--dry-run', '--json'],
      'sequential',
    ],
  ] as const) {
    const res = spawnSync('node', ['scripts/github/workflows.mts', ...args], {
      encoding: 'utf8',
    })
    assert.equal(res.status, 0, res.stderr)
    const parsed = JSON.parse(res.stdout.trim()) as {
      ok: boolean
      dryRun: boolean
      mode: string
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.dryRun, true)
    assert.equal(parsed.mode, expectedMode)
  }
})

test('workflows --sequential --json does not corrupt JSON stdout when gh run watch emits terminal output', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-wf-json-watch-'))
  try {
    const bin = path.join(tmp, 'bin')
    mkdirSync(bin, { recursive: true })
    const ghPath = path.join(bin, 'gh')
    writeFileSync(
      ghPath,
      `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  echo '[{"databaseId": 777}]'
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "watch" ]; then
  echo "Refreshing run status... spinner noise"
  exit 0
fi
exit 0
`,
    )
    chmodSync(ghPath, 0o755)
    const res = spawnSync(
      process.execPath,
      [
        'scripts/github/workflows.mts',
        '--workflows',
        'a.yml,b.yml',
        '--sequential',
        '--json',
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:/usr/bin:/bin` },
      },
    )
    assert.equal(res.status, 0, res.stderr ?? String(res.error ?? ''))
    const parsed = JSON.parse(res.stdout.trim()) as {
      ok: boolean
      mode: string
      results: Array<{ workflow: string; runId: number }>
    }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.mode, 'sequential')
    assert.equal(parsed.results.length, 2)
    assert.equal(parsed.results[0]?.runId, 777)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

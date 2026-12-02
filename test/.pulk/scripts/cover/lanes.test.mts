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

import { cppLane } from '../../../../.pulk/scripts/cover/cpp-lane.mts'
import { goLane } from '../../../../.pulk/scripts/cover/go-lane.mts'
import {
  LANE_BY_CAPABILITY,
  readPulkConfigObject,
  resolveActiveLanes,
} from '../../../../.pulk/scripts/cover/lanes.mts'
import { rustLane } from '../../../../.pulk/scripts/cover/rust-lane.mts'

function makeTempRepo(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-cover-lanes-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}

function writePulkJson(repoDir: string, content: string): string {
  const configPath = path.join(repoDir, '.config/repo/pulk.json')
  mkdirSync(path.dirname(configPath), { recursive: true })
  writeFileSync(configPath, content, 'utf8')
  return configPath
}

function captureStderr(t: test.TestContext): string[] {
  const lines: string[] = []
  t.mock.method(
    process.stderr,
    'write',
    (chunk: string | Uint8Array): boolean => {
      lines.push(
        typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'),
      )
      return true
    },
  )
  return lines
}

test('LANE_BY_CAPABILITY maps every capability to its concrete lane', () => {
  assert.equal(LANE_BY_CAPABILITY.cargo, rustLane)
  assert.equal(LANE_BY_CAPABILITY.go, goLane)
  assert.equal(LANE_BY_CAPABILITY.cpp, cppLane)
})

test('resolveActiveLanes returns no lanes for missing, malformed, or empty capabilities', () => {
  assert.deepEqual(resolveActiveLanes(undefined), [])
  assert.deepEqual(resolveActiveLanes(null), [])
  assert.deepEqual(resolveActiveLanes([]), [])
  assert.deepEqual(resolveActiveLanes({}), [])
  assert.deepEqual(resolveActiveLanes({ capabilities: null }), [])
  assert.deepEqual(
    resolveActiveLanes({ capabilities: { cargo: [], go: [], cpp: [] } }),
    [],
  )
})

test('resolveActiveLanes dispatches non-empty capabilities in cargo -> go -> cpp order', () => {
  const active = resolveActiveLanes({
    capabilities: {
      cpp: ['native/src'],
      go: [],
      cargo: ['crates/core'],
      unknown: ['ignored'],
    },
  })
  assert.deepEqual(active, [
    { lane: rustLane, paths: ['crates/core'] },
    { lane: cppLane, paths: ['native/src'] },
  ])

  const all = resolveActiveLanes({
    capabilities: {
      cpp: ['cpp'],
      go: ['go'],
      cargo: ['cargo'],
    },
  })
  assert.deepEqual(all, [
    { lane: rustLane, paths: ['cargo'] },
    { lane: goLane, paths: ['go'] },
    { lane: cppLane, paths: ['cpp'] },
  ])
})

test('readPulkConfigObject returns undefined when pulk.json is absent', t => {
  const repoDir = makeTempRepo(t)
  assert.equal(readPulkConfigObject(repoDir), undefined)
})

test('readPulkConfigObject parses valid JSON objects', t => {
  const repoDir = makeTempRepo(t)
  const expected = { capabilities: { go: ['cmd', 'pkg'] } }
  writePulkJson(repoDir, JSON.stringify(expected))
  assert.deepEqual(readPulkConfigObject(repoDir), expected)
})

test('readPulkConfigObject warns and ignores non-object JSON values', t => {
  const stderr = captureStderr(t)
  for (const raw of ['[]', 'null', '"text"', '42']) {
    const repoDir = makeTempRepo(t)
    writePulkJson(repoDir, raw)
    assert.equal(readPulkConfigObject(repoDir), undefined)
  }
  assert.equal(stderr.length, 4)
  for (const msg of stderr) {
    assert.match(
      msg,
      /\.config\/repo\/pulk\.json must be a JSON object — ignoring/,
    )
  }
})

test('readPulkConfigObject warns and ignores invalid JSON or unreadable files', t => {
  const repoDir = makeTempRepo(t)
  const stderr = captureStderr(t)
  writePulkJson(repoDir, '{bad json')

  assert.equal(readPulkConfigObject(repoDir), undefined)
  assert.equal(stderr.length, 1)
  assert.match(
    stderr[0]!,
    /Failed to parse \.config\/repo\/pulk\.json: .* — ignoring/,
  )

  const repoDir2 = makeTempRepo(t)
  const badPath = writePulkJson(repoDir2, '{}')
  chmodSync(badPath, 0o000)
  try {
    // Non-root users get EACCES; invalid JSON above already covers the catch block as root.
    if (process.getuid?.() !== 0) {
      assert.equal(readPulkConfigObject(repoDir2), undefined)
      assert.equal(stderr.length, 2)
    }
  } finally {
    chmodSync(badPath, 0o644)
  }
})

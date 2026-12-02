import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { UpstreamBacklog } from '../../../../packages/check/repo/backlog.mts'
import {
  loadUpstreamBacklog,
  parseJsonl,
  queryUpstreamSqliteCache,
  saveUpstreamBacklog,
  stringifyJsonl,
} from '../../../../packages/check/repo/upstream-store.mts'

function makeSampleBacklog(): UpstreamBacklog {
  return {
    schemaVersion: 1,
    cadence: 'weekly',
    cursors: {
      'oxc-project/oxc': {
        repo: 'oxc-project/oxc',
        lastScannedAt: '2026-04-01T00:00:00Z',
        lastPrUpdatedAt: '2026-04-01T00:00:00Z',
      },
    },
    submodules: [],
    items: [
      {
        id: 'oxc-project/oxc#1',
        repo: 'oxc-project/oxc',
        number: 1,
        title: 'perf(parser): fast ASCII identifier scan',
        url: 'https://github.com/oxc-project/oxc/pull/1',
        createdAt: '2026-04-01T00:00:00Z',
        updatedAt: '2026-04-01T00:00:00Z',
        mergedAt: '2026-04-01T00:00:00Z',
        author: 'alice',
        files: ['crates/oxc_parser/src/lexer/identifier.rs'],
        additions: 10,
        deletions: 5,
        category: 'lexer',
        subsystem: 'lexer',
        priority: 'P0',
        status: 'untried',
        score: 90,
        reasons: ['perf'],
        notes: 'SIMD fast path',
      },
    ],
  }
}

test('parseJsonl and stringifyJsonl handle empty, valid, and invalid inputs', () => {
  assert.deepEqual(parseJsonl(''), [])
  assert.deepEqual(parseJsonl('\n  \r\n'), [])
  assert.deepEqual(parseJsonl('{"a":1}\r\n\n{"b":2}\n'), [{ a: 1 }, { b: 2 }])
  assert.throws(
    () => parseJsonl('{"a":1}\n{bad json}', 'test.jsonl'),
    /Invalid JSONL at test\.jsonl:2:/u,
  )
  assert.equal(stringifyJsonl([]), '')
  assert.equal(stringifyJsonl([{ a: 1 }, { b: 2 }]), '{"a":1}\n{"b":2}\n')
})

test('saveUpstreamBacklog, loadUpstreamBacklog, and queryUpstreamSqliteCache round-trip and handle edge cases', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-upstream-store-'))
  try {
    // Missing store returns null and empty query results
    assert.equal(loadUpstreamBacklog(root), null)
    assert.deepEqual(queryUpstreamSqliteCache(root, 'ASCII'), [])
    assert.deepEqual(queryUpstreamSqliteCache(root, '   '), [])
    assert.deepEqual(queryUpstreamSqliteCache(root, 'ASCII', 0), [])

    // Save + load + FTS5 query
    const backlog = makeSampleBacklog()
    const saved = saveUpstreamBacklog(root, backlog)
    assert.equal(saved.statePath.endsWith('state.json'), true)
    assert.equal(saved.itemsPath.endsWith('items.jsonl'), true)

    const loaded = loadUpstreamBacklog(root)
    assert.equal(loaded.items.length, 1)
    assert.equal(loaded.items[0]?.id, 'oxc-project/oxc#1')

    const hits = queryUpstreamSqliteCache(root, 'ASCII')
    assert.equal(hits.length, 1)
    assert.equal(hits[0]?.id, 'oxc-project/oxc#1')

    // Legacy backlog.json fallback when state.json is absent
    const legacyRoot = mkdtempSync(path.join(os.tmpdir(), 'pulk-upstream-legacy-'))
    try {
      const dataDir = path.join(legacyRoot, 'data', 'upstream')
      mkdirSync(dataDir, { recursive: true })
      writeFileSync(path.join(dataDir, 'backlog.json'), JSON.stringify(backlog), 'utf8')
      const legacyLoaded = loadUpstreamBacklog(legacyRoot)
      assert.equal(legacyLoaded.items.length, 1)
      assert.equal(legacyLoaded.items[0]?.id, 'oxc-project/oxc#1')
    } finally {
      rmSync(legacyRoot, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

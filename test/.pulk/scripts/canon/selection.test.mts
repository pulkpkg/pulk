import assert from 'node:assert/strict'
import test from 'node:test'

import type { Row } from '../../../../.pulk/scripts/canon/schema.mts'
import {
  parseCanonSelection,
  selectCanonRows,
} from '../../../../.pulk/scripts/canon/selection.mts'

test('parseCanonSelection parses default, --id, mode, and --offline flags', () => {
  assert.deepEqual(parseCanonSelection([]), {
    id: undefined,
    mode: 'check',
    offline: false,
  })

  assert.deepEqual(parseCanonSelection(['--id', 'row-1', '--plan']), {
    id: 'row-1',
    mode: 'plan',
    offline: false,
  })

  assert.deepEqual(
    parseCanonSelection(['--id=upstream-a', '--verify', '--offline']),
    {
      id: 'upstream-a',
      mode: 'verify',
      offline: true,
    },
  )

  assert.deepEqual(parseCanonSelection(['--json', '--offline']), {
    id: undefined,
    mode: 'check',
    offline: true,
  })
})

test('parseCanonSelection rejects invalid --id and conflicting modes', () => {
  assert.throws(
    () => parseCanonSelection(['--id']),
    /Invalid canon selection/,
  )
  assert.throws(
    () => parseCanonSelection(['--id=']),
    /Invalid canon selection/,
  )
  assert.throws(
    () => parseCanonSelection(['--id', '--offline']),
    /Invalid canon selection/,
  )
  assert.throws(
    () => parseCanonSelection(['--id', 'a', '--id=b']),
    /Invalid canon selection/,
  )

  assert.throws(
    () => parseCanonSelection(['--plan', '--verify']),
    /Conflicting canon modes/,
  )
  assert.throws(
    () => parseCanonSelection(['--verify', '--plan']),
    /Conflicting canon modes/,
  )
  assert.throws(
    () => parseCanonSelection(['--plan', '--plan']),
    /Conflicting canon modes/,
  )
})

test('selectCanonRows returns copy when id is undefined, prefers exact id, falls back to upstream, and throws on unknown', () => {
  const rows: Array<{ area: string; row: Row }> = [
    {
      area: 'core',
      row: {
        id: 'pin-acorn',
        kind: 'version-pin',
        upgrade_policy: 'track-latest',
        upstream: 'acorn',
      },
    },
    {
      area: 'core',
      row: {
        id: 'acorn',
        kind: 'version-pin',
        upgrade_policy: 'locked',
        upstream: 'other',
      },
    },
    {
      area: 'spec',
      row: {
        id: 'spec-1',
        kind: 'spec-conformance',
        local_impl: 'src/spec.mts',
        spec_version: 'v1',
        upstream: 'ecma',
      },
    },
    {
      area: 'lang',
      row: {
        category: 'parser',
        description: 'Lang parity row without upstream',
        id: 'lang-1',
        kind: 'lang-parity',
        name: 'Lang 1',
        ports: { ts: { status: 'implemented' } },
      },
    },
  ]

  const all = selectCanonRows(rows, undefined)
  assert.deepEqual(all, rows)
  assert.notEqual(all, rows)

  // Exact id match wins over upstream match ('acorn' matches row.id === 'acorn').
  assert.deepEqual(selectCanonRows(rows, 'acorn'), [rows[1]])

  // Falls back to upstream match when no exact row.id matches.
  assert.deepEqual(selectCanonRows(rows, 'ecma'), [rows[2]])

  assert.throws(
    () => selectCanonRows(rows, 'missing-id'),
    /Unknown canon selection\. Where: --id missing-id/,
  )
})

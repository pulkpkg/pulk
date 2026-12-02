import assert from 'node:assert/strict'
import test from 'node:test'

import {
  codexMcpState,
  mcpProcessState,
  nativeMcpState,
} from '../../../../../.pulk/scripts/mcp/connection/state.mts'

test('mcpProcessState maps non-completed outcomes and returns undefined on completed', () => {
  assert.equal(
    mcpProcessState({ outcome: 'completed', code: 0, stdout: '' }),
    undefined,
  )
  assert.equal(
    mcpProcessState({ outcome: 'unavailable', stdout: '' }),
    'client-unavailable',
  )
  assert.equal(
    mcpProcessState({ outcome: 'output-limit', stdout: '' }),
    'failed',
  )
  assert.equal(
    mcpProcessState({ outcome: 'timed-out', stdout: '' }),
    'timed-out',
  )
  assert.equal(
    mcpProcessState({ outcome: 'cancelled', stdout: '' }),
    'cancelled',
  )
  assert.equal(mcpProcessState({ outcome: 'failed', stdout: '' }), 'failed')
})

test('codexMcpState parses codex mcp list --json output across all edge cases', () => {
  assert.equal(codexMcpState('not-json', 'pulk-linear'), 'failed')
  assert.equal(codexMcpState(JSON.stringify({}), 'pulk-linear'), 'failed')
  assert.equal(codexMcpState(JSON.stringify(null), 'pulk-linear'), 'failed')

  assert.equal(
    codexMcpState(
      JSON.stringify([null, 'str', { name: 'other' }]),
      'pulk-linear',
    ),
    'not-configured',
  )
  assert.equal(
    codexMcpState(
      JSON.stringify([
        { name: 'pulk-linear', enabled: false, auth_status: 'o_auth' },
      ]),
      'pulk-linear',
    ),
    'not-configured',
  )
  assert.equal(
    codexMcpState(
      JSON.stringify([
        { name: 'pulk-linear', enabled: true, auth_status: 'o_auth' },
      ]),
      'pulk-linear',
    ),
    'credential-present',
  )
  assert.equal(
    codexMcpState(
      JSON.stringify([{ name: 'pulk-linear', auth_status: 'not_logged_in' }]),
      'pulk-linear',
    ),
    'authentication-required',
  )
  assert.equal(
    codexMcpState(
      JSON.stringify([{ name: 'pulk-linear', auth_status: 'bearer_token' }]),
      'pulk-linear',
    ),
    'configured',
  )
  assert.equal(
    codexMcpState(JSON.stringify([{ name: 'pulk-linear' }]), 'pulk-linear'),
    'configured',
  )
})

test('nativeMcpState handles standalone Status lines, multi-line records, and single-line lists', () => {
  // Standalone Status: line.
  assert.equal(
    nativeMcpState('  Status: ✓ Connected  \n', 'pulk-linear'),
    'connected',
  )
  assert.equal(nativeMcpState('Status:', 'pulk-linear'), 'configured')

  // Multi-line block matching selected server record.
  const blockOutput = [
    'pulk-notion:',
    '  Scope: Project config',
    '  Status: ! Needs authentication',
    'pulk-linear:',
    '  Scope: Local config',
    '  Type: http',
    '  Status: ✓ Connected',
  ].join('\n')
  assert.equal(nativeMcpState(blockOutput, 'pulk-linear'), 'connected')
  assert.equal(
    nativeMcpState(blockOutput, 'pulk-notion'),
    'authentication-required',
  )
  assert.equal(nativeMcpState(blockOutput, 'missing-server'), 'not-configured')

  // Single-line entries with status icons and trailing colons.
  assert.equal(
    nativeMcpState('pulk-linear:  ⏸ Pending approval', 'pulk-linear'),
    'approval-required',
  )
  assert.equal(
    nativeMcpState('✗ pulk-linear  Failed to start', 'pulk-linear'),
    'failed',
  )
  assert.equal(
    nativeMcpState('pulk-linear  Connection error: reset', 'pulk-linear'),
    'failed',
  )
  assert.equal(
    nativeMcpState('○ pulk-linear  Disabled by user', 'pulk-linear'),
    'not-configured',
  )
  assert.equal(
    nativeMcpState('pulk-linear  Ready (http)', 'pulk-linear'),
    'configured',
  )
  assert.equal(nativeMcpState('pulk-linear', 'pulk-linear'), 'not-configured')
})

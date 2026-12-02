import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { after, beforeEach, describe, it } from 'node:test'
import { pathToFileURL } from 'node:url'

interface SpawnCall {
  readonly args: readonly string[]
  readonly command: string
  readonly options: Record<string, unknown>
}

interface MockSpawnResult {
  readonly error?: Error | undefined
  readonly signal?: NodeJS.Signals | null | undefined
  readonly status: number | null
  readonly stderr?: string | undefined
  readonly stdout?: string | undefined
}

interface GuardMockState {
  fnoxPath: string
  hookSpawnCalls: SpawnCall[]
  hookSpawnHandler: (
    command: string,
    args: readonly string[],
    options: Record<string, unknown>,
  ) => MockSpawnResult
  fnoxSpawnCalls: SpawnCall[]
  fnoxSpawnHandler: (
    command: string,
    args: readonly string[],
    options: Record<string, unknown>,
  ) => MockSpawnResult
  safeEnv: Record<string, string | undefined>
}

const MOCK_KEY = Symbol.for('pulk.test.ghTokenHygieneGuard.mocks')
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../../../../..')
const TARGET_URL = pathToFileURL(
  path.join(
    REPO_ROOT,
    'packages/ai/catalog/hooks/pulk/gh-token-hygiene-guard/index.mts',
  ),
).href
const FNOX_URL = pathToFileURL(
  path.join(REPO_ROOT, '.pulk/scripts/auth/gh/fnox.mts'),
).href

const tempRoot = mkdtempSync(
  path.join(os.tmpdir(), 'pulk-gh-token-hygiene-guard-'),
)
const tempHome = path.join(tempRoot, 'home')
const fakeFnox = path.join(tempRoot, 'bin', 'fnox')
mkdirSync(path.dirname(fakeFnox), { recursive: true })
mkdirSync(tempHome, { recursive: true })
writeFileSync(fakeFnox, '#!/bin/sh\n', 'utf8')

const mockState: GuardMockState = {
  fnoxPath: fakeFnox,
  hookSpawnCalls: [],
  hookSpawnHandler: () => ({ status: 0, stdout: '' }),
  fnoxSpawnCalls: [],
  fnoxSpawnHandler: () => ({ status: 0, stdout: '' }),
  safeEnv: { PATH: '/usr/local/bin' },
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = mockState

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL === TARGET_URL &&
      specifier === '../shared/child-process.mts'
    ) {
      return { shortCircuit: true, url: 'mock:guard-child-process' }
    }
    if (context.parentURL === FNOX_URL) {
      if (specifier === '../../process/child-process.mts') {
        return { shortCircuit: true, url: 'mock:fnox-child-process' }
      }
      if (specifier === '../../process/safe-env.mts') {
        return { shortCircuit: true, url: 'mock:fnox-safe-env' }
      }
      if (specifier === '../../setup/security/lib/managed-scanners.mts') {
        return { shortCircuit: true, url: 'mock:fnox-managed-scanners' }
      }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url === 'mock:guard-child-process') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.ghTokenHygieneGuard.mocks')]
          export function spawnSync(command, args = [], options = {}) {
            state.hookSpawnCalls.push({ command, args: [...args], options })
            return state.hookSpawnHandler(command, args, options)
          }
        `,
      }
    }
    if (url === 'mock:fnox-child-process') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.ghTokenHygieneGuard.mocks')]
          export function spawnSync(command, args = [], options = {}) {
            state.fnoxSpawnCalls.push({ command, args: [...args], options })
            return state.fnoxSpawnHandler(command, args, options)
          }
          export async function spawn() {
            return { code: 0 }
          }
        `,
      }
    }
    if (url === 'mock:fnox-safe-env') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.ghTokenHygieneGuard.mocks')]
          export function safeProcessEnv() {
            return state.safeEnv
          }
        `,
      }
    }
    if (url === 'mock:fnox-managed-scanners') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.ghTokenHygieneGuard.mocks')]
          export function managedFnoxPath() {
            return state.fnoxPath
          }
        `,
      }
    }
    return nextLoad(url, context)
  },
})

const savedHome = process.env['HOME']
const savedUserProfile = process.env['USERPROFILE']
const savedGhToken = process.env['GH_TOKEN']
const savedGithubToken = process.env['GITHUB_TOKEN']

const { check, tokenIssuedAtFile } =
  await import('../../../../../../../../packages/ai/catalog/hooks/pulk/gh-token-hygiene-guard/index.mts')

function restoreEnvKey(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key]
  } else {
    process.env[key] = value
  }
}

function writeTranscript(lines: readonly string[]): string {
  const transcriptPath = path.join(tempRoot, 'transcript.jsonl')
  writeFileSync(
    transcriptPath,
    lines
      .map(text =>
        JSON.stringify({ type: 'user', message: { content: text } }),
      )
      .join('\n') + '\n',
    'utf8',
  )
  return transcriptPath
}

function writeFreshStamp(timestampMs = Date.now()): void {
  const stampPath = tokenIssuedAtFile()
  mkdirSync(path.dirname(stampPath), { recursive: true })
  writeFileSync(stampPath, String(timestampMs), 'utf8')
}

after(() => {
  hooks.deregister()
  restoreEnvKey('HOME', savedHome)
  restoreEnvKey('USERPROFILE', savedUserProfile)
  restoreEnvKey('GH_TOKEN', savedGhToken)
  restoreEnvKey('GITHUB_TOKEN', savedGithubToken)
  rmSync(tempRoot, { recursive: true, force: true })
  delete (globalThis as Record<PropertyKey, unknown>)[MOCK_KEY]
})

describe('gh-token-hygiene-guard', () => {
  beforeEach(() => {
    process.env['HOME'] = tempHome
    process.env['USERPROFILE'] = tempHome
    delete process.env['GH_TOKEN']
    delete process.env['GITHUB_TOKEN']
    mockState.fnoxPath = fakeFnox
    mockState.hookSpawnCalls.length = 0
    mockState.fnoxSpawnCalls.length = 0
    mockState.safeEnv = {
      PATH: '/usr/local/bin',
      GH_TOKEN: 'drop-me',
      GITHUB_TOKEN: 'drop-me-too',
    }
    mockState.hookSpawnHandler = () => ({
      status: 0,
      stdout: 'HTTP/2.0 200 OK\r\nx-oauth-scopes: repo, workflow\r\n\r\n{}',
    })
    mockState.fnoxSpawnHandler = () => ({ status: 1, stdout: '' })
    writeFreshStamp()
  })

  it('routes pnpm gh workflow dispatch probe through fnox when Fnox stores a static token', async () => {
    mockState.fnoxSpawnHandler = () => ({
      status: 0,
      stdout: 'gho_static_token_1234567890\n',
    })
    const transcript = writeTranscript(['Allow workflow-scope bypass'])

    const result = await check({
      tool_name: 'Bash',
      tool_input: { command: 'pnpm gh workflow run ci.yml' },
      transcript_path: transcript,
    })

    assert.equal(result, undefined)
    assert.equal(mockState.fnoxSpawnCalls.length, 1)
    assert.deepEqual(mockState.fnoxSpawnCalls[0]?.args, ['get', 'GH_TOKEN'])
    assert.equal(mockState.hookSpawnCalls.length, 1)
    assert.equal(mockState.hookSpawnCalls[0]?.command, fakeFnox)
    assert.deepEqual(mockState.hookSpawnCalls[0]?.args, [
      'exec',
      '--',
      'gh',
      'api',
      '--hostname',
      'github.com',
      '--include',
      'rate_limit',
    ])
    assert.deepEqual(mockState.hookSpawnCalls[0]?.options['env'], {
      PATH: '/usr/local/bin',
    })
  })

  it('falls back to native gh with stripped token env when Fnox holds an expiring ghu_* token', async () => {
    mockState.fnoxSpawnHandler = () => ({
      status: 0,
      stdout: 'ghu_1234567890abcdefghij\n',
    })
    const transcript = writeTranscript(['Allow workflow-scope bypass'])

    const result = await check({
      tool_name: 'Bash',
      tool_input: { command: 'pnpm gh workflow run ci.yml' },
      transcript_path: transcript,
    })

    assert.equal(result, undefined)
    assert.equal(mockState.hookSpawnCalls.length, 1)
    assert.equal(mockState.hookSpawnCalls[0]?.command, 'gh')
    assert.deepEqual(mockState.hookSpawnCalls[0]?.args, [
      'api',
      '--hostname',
      'github.com',
      '--include',
      'rate_limit',
    ])
    assert.deepEqual(mockState.hookSpawnCalls[0]?.options['env'], {
      PATH: '/usr/local/bin',
    })
  })

  it('falls back to native gh for stale-stamp self-heal probe when fnox is unavailable', async () => {
    mockState.fnoxPath = path.join(tempRoot, 'bin', 'missing-fnox')
    writeFreshStamp(Date.now() - 9 * 60 * 60 * 1000)

    const okResult = await check({
      tool_name: 'Bash',
      tool_input: { command: 'pnpm gh pr view 42' },
    })

    assert.equal(okResult, undefined)
    assert.equal(mockState.fnoxSpawnCalls.length, 0)
    assert.equal(mockState.hookSpawnCalls.length, 1)
    assert.equal(mockState.hookSpawnCalls[0]?.command, 'gh')
    assert.deepEqual(mockState.hookSpawnCalls[0]?.options['env'], {
      PATH: '/usr/local/bin',
    })

    mockState.hookSpawnCalls.length = 0
    writeFreshStamp(Date.now() - 9 * 60 * 60 * 1000)
    mockState.hookSpawnHandler = () => ({ status: 1, stdout: '' })

    const blocked = await check({
      tool_name: 'Bash',
      tool_input: { command: 'pnpm gh pr view 42' },
    })

    assert.ok(blocked)
    assert.equal(blocked.kind, 'block')
    assert.match(blocked.message, /idle >8h/u)
  })

  it('blocks stored-credential reads and raw gh commands without an explicit token', async () => {
    const tokenRead = await check({
      tool_name: 'Bash',
      tool_input: { command: 'gh auth token' },
    })
    assert.ok(tokenRead)
    assert.equal(tokenRead.kind, 'block')
    assert.match(tokenRead.message, /reads stored credentials/u)

    const rawNoToken = await check({
      tool_name: 'Bash',
      tool_input: { command: 'gh pr view 42' },
    })
    assert.ok(rawNoToken)
    assert.equal(rawNoToken.kind, 'block')
    assert.match(rawNoToken.message, /no explicit environment token/u)
  })
})

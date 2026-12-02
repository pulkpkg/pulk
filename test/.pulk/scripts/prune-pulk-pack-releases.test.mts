import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

interface LogEntry {
  level: 'fail' | 'log' | 'success' | 'warn'
  message: string
}

interface CaptureCall {
  args: string[]
  cmd: string
  cwd: string
}

interface PruneMockState {
  logs: LogEntry[]
  repoRoot?: string | undefined
  runCapture?:
    | ((
        cmd: string,
        args: string[],
        cwd: string,
      ) => Promise<{ code: number; stdout: string }>)
    | undefined
  runCaptureCalls: CaptureCall[]
  sleepCalls: number[]
}

const MOCK_KEY = Symbol.for('pulk.prune-pulk-pack-releases.test.mocks')
const mockState: PruneMockState = {
  logs: [],
  runCaptureCalls: [],
  sleepCalls: [],
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = mockState

const SCRIPTS_DIR = path.resolve(process.cwd(), '.pulk/scripts')
const PRUNE_PATH = path.join(SCRIPTS_DIR, 'prune-pulk-pack-releases.mts')
const PRUNE_URL = pathToFileURL(PRUNE_PATH).href
const MOCK_QUERY = '?prune-mock=1'

function scriptUrl(relPath: string): string {
  return pathToFileURL(path.join(SCRIPTS_DIR, relPath)).href
}

const WRAPPER_SOURCES = new Map<string, string>([
  [
    `${scriptUrl('logger/default.mts')}${MOCK_QUERY}`,
    `
const state = globalThis[Symbol.for('pulk.prune-pulk-pack-releases.test.mocks')]
const loggerProxy = {
  log(message) { state.logs.push({ level: 'log', message: String(message) }) },
  warn(message) { state.logs.push({ level: 'warn', message: String(message) }) },
  fail(message) { state.logs.push({ level: 'fail', message: String(message) }) },
  success(message) { state.logs.push({ level: 'success', message: String(message) }) },
}
export function getDefaultLogger() {
  return loggerProxy
}
`,
  ],
  [
    `${scriptUrl('promises/timers.mts')}${MOCK_QUERY}`,
    `
const state = globalThis[Symbol.for('pulk.prune-pulk-pack-releases.test.mocks')]
export async function sleep(ms) {
  state.sleepCalls.push(ms)
}
`,
  ],
  [
    `${scriptUrl('registry/shared.mts')}${MOCK_QUERY}`,
    `
const state = globalThis[Symbol.for('pulk.prune-pulk-pack-releases.test.mocks')]
export async function runCapture(cmd, args, cwd) {
  state.runCaptureCalls.push({ cmd, args: [...args], cwd })
  if (!state.runCapture) {
    throw new Error('Unexpected unmocked runCapture: ' + cmd + ' ' + args.join(' '))
  }
  return state.runCapture(cmd, args, cwd)
}
`,
  ],
  [
    `${scriptUrl('paths.mts')}${MOCK_QUERY}`,
    `
import * as real from '${scriptUrl('paths.mts')}'
const state = globalThis[Symbol.for('pulk.prune-pulk-pack-releases.test.mocks')]
export const REPO_ROOT = state.repoRoot ?? real.REPO_ROOT
`,
  ],
])

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === PRUNE_URL) {
      const resolved = nextResolve(specifier, context)
      if (WRAPPER_SOURCES.has(`${resolved.url}${MOCK_QUERY}`)) {
        return { ...resolved, url: `${resolved.url}${MOCK_QUERY}` }
      }
      return resolved
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    const wrapperSource = WRAPPER_SOURCES.get(url)
    if (wrapperSource !== undefined) {
      return {
        format: 'module',
        shortCircuit: true,
        source: wrapperSource,
      }
    }
    return nextLoad(url, context)
  },
})

const prune =
  await import('../../../.pulk/scripts/prune-pulk-pack-releases.mts')

function sha(ch: string): string {
  return ch.repeat(40)
}

function ghcrBuildTag(revision: string): string {
  return `build-${createHash('sha256').update(revision).digest('hex')}`
}

async function withArgv<T>(args: string[], fn: () => Promise<T>): Promise<T> {
  const prev = process.argv
  process.argv = ['node', PRUNE_PATH, ...args]
  try {
    return await fn()
  } finally {
    process.argv = prev
  }
}

test.beforeEach(() => {
  mockState.logs.length = 0
  mockState.runCapture = undefined
  mockState.runCaptureCalls.length = 0
  mockState.sleepCalls.length = 0
})

test('isPackTag and ghcrTagForPackRelease validate tags and hash 40-char revisions', () => {
  assert.equal(prune.isPackTag('pulk-pack-abc'), true)
  assert.equal(prune.isPackTag('pulk-pack-'), false)
  assert.equal(prune.isPackTag('v1.2.3'), false)

  const rev = sha('a')
  assert.equal(prune.ghcrTagForPackRelease('v1.2.3'), undefined)
  assert.equal(prune.ghcrTagForPackRelease('pulk-pack-'), undefined)
  assert.equal(prune.ghcrTagForPackRelease('pulk-pack-short'), undefined)
  assert.equal(
    prune.ghcrTagForPackRelease(`pulk-pack-${'g'.repeat(40)}`),
    undefined,
  )
  assert.equal(
    prune.ghcrTagForPackRelease(`pulk-pack-${rev}`),
    ghcrBuildTag(rev),
  )
})

test('planPrune keeps newest N pack releases, ignores semver tags, and honors dropUnmirrored', () => {
  const revNewest = sha('1')
  const revMirroredOld = sha('2')
  const revMirroredOlder = sha('3')
  const revUnmirrored = sha('4')
  const nonHexTag = 'pulk-pack-not-a-sha'

  const tags = [
    'v9.9.9',
    `pulk-pack-${revNewest}`,
    'v1.0.0',
    `pulk-pack-${revMirroredOld}`,
    `pulk-pack-${revUnmirrored}`,
    nonHexTag,
    `pulk-pack-${revMirroredOlder}`,
  ]
  const ghcrTags = new Set([
    ghcrBuildTag(revNewest),
    ghcrBuildTag(revMirroredOld),
    ghcrBuildTag(revMirroredOlder),
  ])

  const defaultPlan = prune.planPrune(tags, ghcrTags, 1)
  assert.deepEqual(defaultPlan, {
    doomed: [`pulk-pack-${revMirroredOlder}`, `pulk-pack-${revMirroredOld}`],
    kept: [`pulk-pack-${revNewest}`],
    missingFromGhcr: [`pulk-pack-${revUnmirrored}`, nonHexTag],
  })

  const dropPlan = prune.planPrune(tags, ghcrTags, -3, {
    dropUnmirrored: true,
  })
  assert.deepEqual(dropPlan.kept, [])
  assert.deepEqual(dropPlan.missingFromGhcr, [])
  assert.deepEqual(dropPlan.doomed, [
    `pulk-pack-${revMirroredOlder}`,
    nonHexTag,
    `pulk-pack-${revUnmirrored}`,
    `pulk-pack-${revMirroredOld}`,
    `pulk-pack-${revNewest}`,
  ])
})

test('formatPlan renders deleting/would-delete verb and optional unmirrored hold warning', () => {
  const withoutHeld = prune.formatPlan({
    doomed: ['pulk-pack-a', 'pulk-pack-b'],
    kept: ['pulk-pack-c'],
    missingFromGhcr: [],
  })
  assert.equal(
    withoutHeld,
    'deleting 2 pulk-pack release(s); keeping the newest 1.',
  )

  const withHeldDryRun = prune.formatPlan(
    {
      doomed: ['pulk-pack-a'],
      kept: ['pulk-pack-c', 'pulk-pack-d'],
      missingFromGhcr: ['pulk-pack-missing'],
    },
    { dryRun: true },
  )
  assert.equal(
    withHeldDryRun,
    [
      'would delete 1 pulk-pack release(s); keeping the newest 2.',
      'held 1 release(s) whose pack is absent from GHCR.',
      'Each is the only copy of that pack. Pass --drop-unmirrored to delete them',
      'anyway, which deletes the remaining release assets and Git tag.',
    ].join('\n'),
  )
})

test('listReleaseTags, listGhcrTags, and deleteRelease invoke gh and handle errors', async () => {
  mockState.runCapture = async (_cmd, args) => {
    if (args[0] === 'release' && args[1] === 'list') {
      return {
        code: 0,
        stdout: 'pulk-pack-1\r\n\npulk-pack-2\n',
      }
    }
    if (args[0] === 'api') {
      return {
        code: 0,
        stdout: 'build-abc\n\nbuild-def\r\n',
      }
    }
    if (args[0] === 'release' && args[1] === 'delete') {
      return { code: 0, stdout: '' }
    }
    return { code: 1, stdout: '' }
  }

  assert.deepEqual(await prune.listReleaseTags('org/repo'), [
    'pulk-pack-1',
    'pulk-pack-2',
  ])
  assert.deepEqual(
    await prune.listGhcrTags('org'),
    new Set(['build-abc', 'build-def']),
  )
  await prune.deleteRelease('org/repo', 'pulk-pack-1')

  assert.equal(mockState.runCaptureCalls.length, 3)
  assert.ok(
    mockState.runCaptureCalls[1]!.args[2]!.includes(
      '/orgs/org/packages/container/pulk%2Fpublic%2Fpulk-pack/versions',
    ),
  )

  mockState.runCapture = async () => ({ code: 2, stdout: '' })
  await assert.rejects(
    () => prune.listReleaseTags('org/repo'),
    /gh release list failed for org\/repo \(exit 2\)/,
  )
  await assert.rejects(
    () => prune.listGhcrTags('org'),
    /gh api could not read GHCR versions for pulk\/public\/pulk-pack \(exit 2\)/,
  )
  await assert.rejects(
    () => prune.deleteRelease('org/repo', 'pulk-pack-bad'),
    /gh release delete failed for pulk-pack-bad \(exit 2\)/,
  )
})

test('main handles empty GHCR tag set and query errors by returning 1', async () => {
  mockState.runCapture = async (_cmd, args) => {
    if (args[0] === 'release') {
      return { code: 0, stdout: `pulk-pack-${sha('1')}\n` }
    }
    return { code: 0, stdout: '\n' }
  }

  const emptyGhcrCode = await withArgv([], () => prune.main())
  assert.equal(emptyGhcrCode, 1)
  assert.equal(mockState.logs[0]?.level, 'fail')
  assert.match(mockState.logs[0]!.message, /GHCR returned no tags/)

  mockState.logs.length = 0
  mockState.runCapture = async () => {
    throw new Error('gh binary missing')
  }
  const errorCode = await withArgv(['--repo', 'custom/repo'], () =>
    prune.main(),
  )
  assert.equal(errorCode, 1)
  assert.equal(mockState.logs[0]?.level, 'fail')
  assert.match(
    mockState.logs[0]!.message,
    /Could not read the release or GHCR state: gh binary missing/,
  )
})

test('main supports --json, --dry-run, empty doomed, full sweep with pacing, and partial delete failures', async () => {
  const rev1 = sha('1')
  const rev2 = sha('2')
  const rev3 = sha('3')
  const revUnmirrored = sha('4')
  const tag1 = `pulk-pack-${rev1}`
  const tag2 = `pulk-pack-${rev2}`
  const tag3 = `pulk-pack-${rev3}`
  const tag4 = `pulk-pack-${revUnmirrored}`

  mockState.runCapture = async (_cmd, args) => {
    if (args[0] === 'release' && args[1] === 'list') {
      return { code: 0, stdout: [tag1, tag2, tag3, tag4].join('\n') }
    }
    if (args[0] === 'api') {
      return {
        code: 0,
        stdout: [
          ghcrBuildTag(rev1),
          ghcrBuildTag(rev2),
          ghcrBuildTag(rev3),
        ].join('\n'),
      }
    }
    return { code: 0, stdout: '' }
  }

  // --json output
  const jsonCode = await withArgv(
    ['--repo', 'acme/pulk', '--keep', '1', '--json', '--dry-run'],
    () => prune.main(),
  )
  assert.equal(jsonCode, 0)
  assert.equal(mockState.logs.length, 1)
  const parsed = JSON.parse(mockState.logs[0]!.message) as {
    doomed: string[]
    dryRun: boolean
    keep: number
    kept: string[]
    missingFromGhcr: string[]
    repo: string
  }
  assert.deepEqual(parsed, {
    doomed: [tag3, tag2],
    dryRun: true,
    keep: 1,
    kept: [tag1],
    missingFromGhcr: [tag4],
    repo: 'acme/pulk',
  })

  // --dry-run human output
  mockState.logs.length = 0
  const dryRunCode = await withArgv(['--keep', '1', '--dry-run'], () =>
    prune.main(),
  )
  assert.equal(dryRunCode, 0)
  assert.equal(mockState.logs.length, 1)
  assert.match(mockState.logs[0]!.message, /^would delete 2 pulk-pack/)

  // Invalid --keep falls back to KEEP_DEFAULT (5), leaving 0 doomed
  mockState.logs.length = 0
  const noDoomedCode = await withArgv(['--keep', 'invalid'], () => prune.main())
  assert.equal(noDoomedCode, 0)
  assert.match(mockState.logs[0]!.message, /^deleting 0 pulk-pack/)

  // Full live sweep deletes oldest-first and paces between deletes
  mockState.logs.length = 0
  mockState.runCaptureCalls.length = 0
  mockState.sleepCalls.length = 0
  const sweepCode = await withArgv(
    ['--repo', 'acme/pulk', '--keep', '1', '--drop-unmirrored'],
    () => prune.main(),
  )
  assert.equal(sweepCode, 0)
  const deletedTags = mockState.runCaptureCalls
    .filter(c => c.args[0] === 'release' && c.args[1] === 'delete')
    .map(c => c.args[2])
  assert.deepEqual(deletedTags, [tag4, tag3, tag2])
  assert.deepEqual(mockState.sleepCalls, [prune.PACE_MS, prune.PACE_MS])
  assert.deepEqual(mockState.logs.at(-1), {
    level: 'success',
    message: 'Deleted 3 of 3 pulk-pack release(s) from acme/pulk.',
  })

  // Partial failure continues sweep and returns 1
  mockState.logs.length = 0
  mockState.sleepCalls.length = 0
  mockState.runCapture = async (_cmd, args) => {
    if (args[0] === 'release' && args[1] === 'list') {
      return { code: 0, stdout: [tag1, tag2, tag3].join('\n') }
    }
    if (args[0] === 'api') {
      return {
        code: 0,
        stdout: [
          ghcrBuildTag(rev1),
          ghcrBuildTag(rev2),
          ghcrBuildTag(rev3),
        ].join('\n'),
      }
    }
    if (args[0] === 'release' && args[1] === 'delete' && args[2] === tag3) {
      return { code: 1, stdout: '' }
    }
    return { code: 0, stdout: '' }
  }
  const partialCode = await withArgv(['--keep', '1'], () => prune.main())
  assert.equal(partialCode, 1)
  assert.ok(
    mockState.logs.some(
      l => l.level === 'warn' && l.message.includes(`could not delete ${tag3}`),
    ),
  )
  assert.deepEqual(mockState.logs.at(-1), {
    level: 'success',
    message: `Deleted 1 of 2 pulk-pack release(s) from ${prune.DEFAULT_REPO}.`,
  })
})

test('CLI entrypoint responds to --describe --json under isMainModule without calling gh', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'prune-cli-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const res = spawnSync(
    process.execPath,
    [PRUNE_PATH, '--describe', '--json'],
    { cwd: dir, encoding: 'utf8', timeout: 15_000 },
  )
  assert.equal(res.status, 0, res.stderr)
  const manifest = JSON.parse(res.stdout) as { name: string }
  assert.equal(manifest.name, 'prune-pulk-pack-releases.mts')
})

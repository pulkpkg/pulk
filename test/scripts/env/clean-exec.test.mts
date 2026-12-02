import assert from 'node:assert/strict'
import test from 'node:test'

import {
  UNSET_ENV_KEYS,
  buildCleanEnv,
  runCleanExec,
  scriptMeta,
} from '../../../scripts/env/clean-exec.mts'

test('scripts/env/clean-exec.mts exports valid ScriptMeta with replaces and recipes', () => {
  assert.ok(scriptMeta.describe)
  assert.ok(scriptMeta.help)
  assert.equal(scriptMeta.json, 'native')
  assert.equal(scriptMeta.mutates, false)
  assert.ok(scriptMeta.replaces?.some(p => p.includes('HTTP_PROXY')))
  assert.ok((scriptMeta.recipes?.length ?? 0) >= 1)
})

test('buildCleanEnv unsets proxy/guard vars, strips vowen/pg shims, and prepends rack/cargo', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    HTTP_PROXY: 'http://127.0.0.1:8080',
    HTTPS_PROXY: 'http://127.0.0.1:8080',
    PULK_PURL_GUARD_ACTIVE: '1',
    KEEP_ME: 'yes',
    PATH: [
      '/u/.vowen/bin',
      '/u/.pulk/_pulk/bin',
      '/u/.pulk/pg/shims',
      '/u/.cargo/bin',
      '/usr/bin',
    ].join(':'),
  }
  const result = buildCleanEnv(baseEnv, {
    homeDir: '/u',
    checkExists: () => true,
    pathSep: ':',
  })
  for (const key of UNSET_ENV_KEYS) {
    assert.equal(key in result.env, false)
  }
  assert.equal(result.env['KEEP_ME'], 'yes')
  assert.deepEqual(result.unsetKeys, [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'PULK_PURL_GUARD_ACTIVE',
  ])
  assert.deepEqual(result.strippedPathEntries, [
    '/u/.vowen/bin',
    '/u/.pulk/_pulk/bin',
    '/u/.pulk/pg/shims',
  ])
  assert.deepEqual(result.prependedPathEntries, [
    '/u/.pulk/_pulk/rack/pnpm',
    '/u/.cargo/bin',
  ])
  assert.equal(
    result.env['PATH'],
    '/u/.pulk/_pulk/rack/pnpm:/u/.cargo/bin:/usr/bin',
  )
})

test('runCleanExec handles dry-run, missing command, and command execution with sanitized env', () => {
  const origLog = console.log
  const origErr = console.error
  const logs: string[] = []
  console.log = (...a: unknown[]) => logs.push(a.map(String).join(' '))
  console.error = () => {}
  try {
    const baseEnv: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://proxy',
      PATH: '/u/.vowen/bin:/usr/bin',
    }
    assert.equal(
      runCleanExec(['--dry-run', '--json', '--', 'node', '-v'], {
        baseEnv,
        homeDir: '/u',
      }),
      0,
    )
    const dryPayload = JSON.parse(logs.join('\n')) as {
      ok: boolean
      dryRun: boolean
      command: string
      args: string[]
      unsetKeys: string[]
    }
    assert.equal(dryPayload.ok, true)
    assert.equal(dryPayload.command, 'node')
    assert.deepEqual(dryPayload.args, ['-v'])
    assert.deepEqual(dryPayload.unsetKeys, ['HTTP_PROXY'])

    assert.equal(runCleanExec(['--dry-run'], { baseEnv, homeDir: '/u' }), 0)
    assert.equal(runCleanExec([], { baseEnv, homeDir: '/u' }), 1)
    assert.equal(runCleanExec(['--json'], { baseEnv, homeDir: '/u' }), 1)

    let capturedCmd = ''
    let capturedArgs: readonly string[] = []
    let capturedEnv: NodeJS.ProcessEnv | undefined
    const fakeSpawn = ((
      cmd: string,
      args: readonly string[],
      opts: { env?: NodeJS.ProcessEnv },
    ) => {
      capturedCmd = cmd
      capturedArgs = args
      capturedEnv = opts.env
      return { status: 0 }
    }) as unknown as NonNullable<Parameters<typeof runCleanExec>[1]>['spawnFn']

    assert.equal(
      runCleanExec(['node', '--version'], {
        baseEnv,
        homeDir: '/u',
        spawnFn: fakeSpawn,
      }),
      0,
    )
    assert.equal(capturedCmd, 'node')
    assert.deepEqual(capturedArgs, ['--version'])
    assert.equal(capturedEnv?.['HTTP_PROXY'], undefined)
    assert.equal(capturedEnv?.['PATH']?.includes('.vowen'), false)

    const errSpawn = (() => ({
      status: null,
      error: new Error('ENOENT missing-bin'),
    })) as unknown as NonNullable<Parameters<typeof runCleanExec>[1]>['spawnFn']
    assert.equal(
      runCleanExec(['missing-bin'], {
        baseEnv,
        homeDir: '/u',
        spawnFn: errSpawn,
      }),
      1,
    )
  } finally {
    console.log = origLog
    console.error = origErr
  }
})

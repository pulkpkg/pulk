import assert from 'node:assert/strict'
import process from 'node:process'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { isMainModule, runMain } from '../../../scripts/cli/run-main.mts'
import type { ScriptMeta } from '../../../scripts/cli/run-main.mts'

const META: ScriptMeta = {
  describe: 'Sample CLI script',
  help: 'Usage: node sample.mts [--json]',
  json: 'result',
}

async function flushMicrotasks(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 10))
}

test('isMainModule handles missing, nonexistent, non-matching, and matching entry paths', () => {
  assert.equal(isMainModule(import.meta.url, ''), false)
  assert.equal(
    isMainModule(import.meta.url, '/nonexistent/path/that/does/not/exist.mts'),
    false,
  )
  assert.equal(isMainModule(import.meta.url, process.execPath), false)
  assert.equal(
    isMainModule(pathToFileURL(process.execPath).href, process.execPath),
    true,
  )
})

test('runMain handles --describe, --describe --json, --help, passthroughArgs, exit codes, and errors', async () => {
  const origArgv = process.argv
  const origExitCode = process.exitCode
  const origLog = console.log
  const origError = console.error
  const logs: string[] = []
  const errs: string[] = []
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  console.error = (...a: unknown[]) => errs.push(a.join(' '))

  try {
    process.argv = ['node', 'sample.mts', '--describe']
    runMain(() => 0, META)
    assert.equal(logs.at(-1), 'Sample CLI script')
    assert.equal(process.exitCode, 0)

    process.argv = ['node', 'sample.mts', '--describe', '--json']
    runMain(() => 0, { describe: 'Plain', help: 'Help' })
    assert.deepEqual(JSON.parse(logs.at(-1) ?? ''), {
      describe: 'Plain',
      help: 'Help',
      json: null,
    })

    process.argv = ['node', 'sample.mts', '--help']
    runMain(() => 0, META)
    assert.equal(
      logs.at(-1),
      'Sample CLI script\n\nUsage: node sample.mts [--json]',
    )

    process.argv = ['node', 'sample.mts', '--describe', '--json']
    runMain(() => 0, { ...META, passthroughArgs: true })
    assert.deepEqual(JSON.parse(logs.at(-1) ?? ''), {
      describe: 'Sample CLI script',
      help: 'Usage: node sample.mts [--json]',
      json: 'result',
    })

    // passthroughArgs with extra arg falls through to main()
    let ran = false
    process.argv = ['node', 'sample.mts', '--describe', 'extra', '--json']
    runMain(
      () => {
        ran = true
        return 0
      },
      { ...META, passthroughArgs: true },
    )
    await flushMicrotasks()
    assert.equal(ran, true)
    assert.deepEqual(JSON.parse(logs.at(-1) ?? ''), { ok: true, exitCode: 0 })

    // non-zero numeric return without --json
    process.argv = ['node', 'sample.mts']
    runMain(async () => 2, META)
    await flushMicrotasks()
    assert.equal(process.exitCode, 2)

    // void return with --json
    process.exitCode = undefined
    process.argv = ['node', 'sample.mts', '--json']
    runMain(() => {}, META)
    await flushMicrotasks()
    assert.deepEqual(JSON.parse(logs.at(-1) ?? ''), { ok: true, exitCode: 0 })

    // Error thrown with --json
    process.argv = ['node', 'sample.mts', '--json']
    runMain(() => {
      throw new Error('boom-err')
    }, META)
    await flushMicrotasks()
    assert.equal(errs.at(-1), 'boom-err')
    assert.deepEqual(JSON.parse(logs.at(-1) ?? ''), {
      ok: false,
      exitCode: 1,
      error: 'boom-err',
    })

    // Non-Error thrown without meta
    process.argv = ['node', 'sample.mts']
    runMain(() => {
      throw 'raw-boom'
    })
    await flushMicrotasks()
    assert.equal(errs.at(-1), 'raw-boom')
    assert.equal(process.exitCode, 1)
  } finally {
    process.argv = origArgv
    process.exitCode = origExitCode
    console.log = origLog
    console.error = origError
  }
})

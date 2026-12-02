import assert from 'node:assert/strict'
import test from 'node:test'
import {
  launchSetup,
  setupEntry,
} from '../../../../src/pulk/wizard/launch.mts'

test('wizard launcher selects source and distribution entries', () => {
  assert.match(setupEntry('/workspace/dist'), /dist\/bin\/pulk-setup\.cjs$/)
  assert.match(setupEntry('/workspace'), /src\/pulk\/wizard\/entry\.mts$/)
})

test('wizard launcher reports spawn and child failures', () => {
  assert.throws(
    () => launchSetup([], () => ({ error: new Error('spawn') }) as never),
    /spawn/,
  )
  assert.throws(
    () => launchSetup([], () => ({ status: 1 }) as never),
    /Visual setup failed/,
  )
  assert.equal(
    launchSetup(
      [],
      () => ({ status: 0, output: [null, null, null, 'null'] }) as never,
    ),
    null,
  )
})

test('wizard launcher spawns node under tsn runtime target', () => {
  const prev = process.env['PULK_RUNTIME_TARGET']
  const seen: string[] = []
  try {
    process.env['PULK_RUNTIME_TARGET'] = 'tsn'
    launchSetup([], (cmd => {
      seen.push(cmd)
      return { status: 0, output: [null, null, null, 'null'] }
    }) as never)
    delete process.env['PULK_RUNTIME_TARGET']
    launchSetup([], (cmd => {
      seen.push(cmd)
      return { status: 0, output: [null, null, null, 'null'] }
    }) as never)
  } finally {
    if (prev === undefined) {
      delete process.env['PULK_RUNTIME_TARGET']
    } else {
      process.env['PULK_RUNTIME_TARGET'] = prev
    }
  }
  assert.deepEqual(seen, ['node', process.execPath])
})

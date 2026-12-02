import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { runWizardEntry } from '../../../../src/pulk/wizard/entry.mts'
import { parseSelection } from '../../../../src/pulk/wizard/selection.mts'

const entry = fileURLToPath(
  new URL('../../../../src/pulk/wizard/entry.mts', import.meta.url),
)

test('wizard entry rejects a selection that is not a list of strings', () => {
  const result = spawnSync(
    process.execPath,
    ['--experimental-ffi', entry, '[1]'],
    { encoding: 'utf8' },
  )
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /Invalid setup selection/u)
})

test('wizard selection parser defaults empty and rejects malformed JSON', () => {
  assert.deepEqual(parseSelection(), [])
  assert.deepEqual(parseSelection('["settings/quality"]'), ['settings/quality'])
  assert.throws(() => parseSelection('{}'), /Invalid setup selection/u)
  assert.throws(() => parseSelection('{'), SyntaxError)
})

test('runWizardEntry forwards resolved result and logs Error and string rejections', async () => {
  const written: unknown[] = []
  await runWizardEntry('["settings/quality"]', {
    runSetup: async current => ({ ok: true, current }),
    writeResult: result => written.push(result),
  })
  assert.deepEqual(written, [{ ok: true, current: ['settings/quality'] }])

  const errors: string[] = []
  const originalConsoleError = console.error
  const previousExitCode = process.exitCode
  console.error = (...args: unknown[]) => errors.push(args.join(' '))
  try {
    await runWizardEntry('[]', {
      runSetup: async () => {
        throw new Error('setup boom')
      },
    })
    assert.equal(process.exitCode, 1)
    await runWizardEntry('[]', {
      runSetup: async () => Promise.reject('string boom'),
    })
  } finally {
    console.error = originalConsoleError
    process.exitCode = previousExitCode
  }
  assert.deepEqual(errors, ['setup boom', 'string boom'])
})

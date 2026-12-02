import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const caller = vi.hoisted(() => ({
  platform: 'darwin',
  home: undefined as string | undefined,
}))
vi.mock('node:os', async importOriginal => {
  const actual = await importOriginal()
  return {
    ...actual,
    default: { ...actual.default, platform: () => caller.platform },
  }
})
vi.mock(import('../../../packages/pasta/src/env/home.mts'), () => ({
  getHome: () => caller.home,
}))
import {
  clear,
  pickRcFile,
  write,
} from '../../../packages/pasta/src/secrets/rc.mts'

let directory: string
beforeEach(() => {
  directory = mkdtempSync(path.join(os.tmpdir(), 'pulk-shell-rc-'))
  caller.home = directory
  caller.platform = 'darwin'
  vi.stubEnv('SHELL', '/bin/zsh')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})

it('skips unsupported platform and unknown-shell capabilities without creating files', () => {
  caller.platform = 'linux'
  expect(clear('pulk-fixture')).toBe(false)
  expect(write({ service: 'pulk-fixture', exports: {} })).toEqual({
    rcPath: undefined,
    outcome: 'skipped',
    reason: 'unsupported-platform',
  })
  caller.platform = 'darwin'
  caller.home = undefined
  expect(pickRcFile()).toBeUndefined()
  expect(clear('pulk-fixture')).toBe(false)
  expect(write({ service: 'pulk-fixture', exports: {} })).toEqual({
    rcPath: undefined,
    outcome: 'skipped',
    reason: 'unknown-shell',
  })
})

it.each(['', '# existing', '# existing\n', '# existing\n\n'])(
  'appends a managed block with exact separator behavior after %j',
  existing => {
    const rcPath = path.join(directory, 'fixture.rc')
    writeFileSync(rcPath, existing)
    const result = write({
      service: 'pulk-fixture',
      exports: { PULK_FIXTURE_TOKEN: "a'b" },
      rcPath,
    })
    expect(result).toEqual({ rcPath, outcome: 'inserted' })
    const block =
      "# BEGIN pulk-fixture env (managed)\nexport PULK_FIXTURE_TOKEN='a'\\''b'\n# END pulk-fixture env (managed)\n"
    const prefix = existing === '' ? '' : '# existing\n\n'
    expect(readFileSync(rcPath, 'utf8')).toBe(prefix + block)
    const processResult = spawnSync(
      'sh',
      [
        '-c',
        '. "$1"; printf %s "$PULK_FIXTURE_TOKEN"',
        'pulk-fixture',
        rcPath,
      ],
      { encoding: 'utf8', timeout: 2000 },
    )
    expect(processResult.status).toBe(0)
    expect(processResult.stderr).toBe('')
    expect(processResult.stdout).toBe("a'b")
  },
)

it('migrates and clears legacy markers lacking a managed suffix while retaining unrelated shell content', () => {
  const rcPath = path.join(directory, '.zshenv')
  const legacy = '# BEGIN pulk-legacy'
  writeFileSync(
    rcPath,
    '# unrelated\n# BEGIN pulk-legacy\nexport OLD=value\n# END pulk-legacy\n',
  )
  expect(
    write({
      service: 'pulk-fixture',
      exports: { PULK_FIXTURE_TOKEN: 'new' },
      legacySentinels: [legacy],
    }),
  ).toEqual({ rcPath, outcome: 'inserted' })
  expect(readFileSync(rcPath, 'utf8')).toBe(
    "# unrelated\n\n# BEGIN pulk-fixture env (managed)\nexport PULK_FIXTURE_TOKEN='new'\n# END pulk-fixture env (managed)\n",
  )
  writeFileSync(
    rcPath,
    '# unrelated\n# BEGIN pulk-legacy\nexport OLD=value\n# END pulk-legacy\n',
  )
  expect(clear('pulk-fixture', [legacy])).toBe(true)
  expect(readFileSync(rcPath, 'utf8')).toBe('# unrelated\n')
})

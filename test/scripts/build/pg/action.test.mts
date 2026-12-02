import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  assertBundleHasNoExternalPackages,
  buildGuardAction,
  GUARD_ACTION_ENTRIES,
} from '../../../../scripts/build/pg/action.mts'

test('Pulk Guard Action bundles the native-binary setup source', () => {
  assert.deepEqual(GUARD_ACTION_ENTRIES, [
    {
      input: 'packages/guard/action/setup.mts',
      output: 'setup-pg.mjs',
    },
  ])
})

test('external import validation allows Node builtins and rejects packages', () => {
  assert.doesNotThrow(() =>
    assertBundleHasNoExternalPackages([
      { fileName: 'entry.mjs', imports: ['node:fs', 'path'] },
    ]),
  )
  assert.throws(
    () =>
      assertBundleHasNoExternalPackages([
        { fileName: 'entry.mjs', imports: ['@pulk/core-security-scanner'] },
      ]),
    /external imports: @pulk\/core-security-scanner/u,
  )
})

test('buildGuardAction writes standalone action bundles and closes builds', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pulk-purl-action-'))
  const actionDirectory = path.join(root, 'action')
  t.after(() => rm(root, { recursive: true, force: true }))
  const calls: string[] = []
  const fakeBundle = async (options: { readonly input: string }) => {
    calls.push(options.input)
    return {
      close: async () => {},
      generate: async (output: { readonly entryFileNames: string }) => ({
        output: [
          {
            fileName: output.entryFileNames,
            imports: ['node:fs'],
            type: 'chunk' as const,
            code: `// bundled ${path.basename(options.input)}\n`,
          },
        ],
      }),
    }
  }

  const outputs = await buildGuardAction({
    root,
    actionDirectory,
    bundle: fakeBundle as never,
  })
  assert.equal(outputs.length, 1)
  assert.deepEqual(
    calls,
    GUARD_ACTION_ENTRIES.map(entry => path.join(root, entry.input)),
  )
  assert.match(
    await readFile(outputs[0]!, 'utf8'),
    /bundled (?:action\/)?setup\.mts/u,
  )
})

test('buildGuardAction defaults actionDirectory and rejects non-chunk assets', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pulk-purl-default-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const fakeBundle = async () => ({
    close: async () => {},
    generate: async (output: { readonly entryFileNames: string }) => ({
      output: [
        {
          fileName: output.entryFileNames,
          imports: [],
          type: 'chunk' as const,
          code: '// ok\n',
        },
      ],
    }),
  })
  const outputs = await buildGuardAction({
    root,
    bundle: fakeBundle as never,
  })
  const expected = path.join(
    root,
    'template/base/universal/.github/actions/pulk/setup/setup-pg.mjs',
  )
  assert.deepEqual(outputs, [expected])
  assert.equal(await readFile(expected, 'utf8'), '// ok\n')

  let closed = false
  const assetBundle = async () => ({
    close: async () => {
      closed = true
    },
    generate: async () => ({
      output: [{ fileName: 'extra.wasm', type: 'asset' as const, source: '' }],
    }),
  })
  await assert.rejects(
    () =>
      buildGuardAction({
        root,
        actionDirectory: path.join(root, 'out'),
        bundle: assetBundle as never,
      }),
    /Unexpected non-code asset while bundling/u,
  )
  assert.equal(closed, true)
})

test('build-guard-action CLI builds and logs output count', async t => {
  const tmpdir = await mkdtemp(path.join(os.tmpdir(), 'pulk-purl-cli-'))
  t.after(() => rm(tmpdir, { recursive: true, force: true }))
  const outDir = path.join(tmpdir, 'out')
  const rolldownMock = path.join(tmpdir, 'rolldown-mock.mjs')
  const fsMock = path.join(tmpdir, 'fs-mock.mjs')
  const preload = path.join(tmpdir, 'preload.mjs')

  await writeFile(
    rolldownMock,
    `export async function rolldown() {
  return {
    async generate(output) {
      return {
        output: [{ fileName: output.entryFileNames, imports: ['node:fs'], type: 'chunk', code: '// cli\\n' }],
      }
    },
    async close() {},
  }
}\n`,
  )
  await writeFile(
    fsMock,
    `import { mkdir as realMkdir, writeFile as realWriteFile } from 'node:fs/promises'
import path from 'node:path'
const redirect = target => path.join(${JSON.stringify(outDir)}, path.basename(target))
export async function mkdir(_target, options) {
  return realMkdir(${JSON.stringify(outDir)}, options)
}
export async function writeFile(target, data) {
  return realWriteFile(redirect(target), data)
}\n`,
  )
  await writeFile(
    preload,
    `import { registerHooks } from 'node:module'
registerHooks({
  resolve(specifier, ctx, nextResolve) {
    if (ctx.parentURL?.endsWith('/scripts/build/pg/action.mts')) {
      if (specifier === 'rolldown') {
        return { shortCircuit: true, url: ${JSON.stringify(pathToFileURL(rolldownMock).href)} }
      }
      if (specifier === 'node:fs/promises') {
        return { shortCircuit: true, url: ${JSON.stringify(pathToFileURL(fsMock).href)} }
      }
    }
    return nextResolve(specifier, ctx)
  },
})\n`,
  )

  const script = fileURLToPath(
    new URL('../../../../scripts/build/pg/action.mts', import.meta.url),
  )
  const result = spawnSync(
    process.execPath,
    ['--import', preload, script, '--force'],
    {
      encoding: 'utf8',
    },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Built 1 Pulk Guard Action files\./u)
  assert.equal(
    await readFile(path.join(outDir, 'setup-pg.mjs'), 'utf8'),
    '// cli\n',
  )
})

test('buildGuardAction skips fresh cached outputs and rejects __name() deopt helper', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pulk-purl-fresh-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const actionDir = path.join(root, 'out')
  const { mkdir, utimes } = await import('node:fs/promises')
  await mkdir(path.join(root, 'packages/guard/src'), {
    recursive: true,
  })
  await mkdir(path.join(root, 'packages/guard/node_modules'), {
    recursive: true,
  })
  await mkdir(path.join(root, 'packages/guard/target'), {
    recursive: true,
  })
  await mkdir(actionDir, { recursive: true })
  await writeFile(
    path.join(root, 'packages/guard/src/index.ts'),
    'export const a = 1\n',
  )
  await writeFile(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  const outFile = path.join(actionDir, 'setup-pg.mjs')
  await writeFile(outFile, '// already built\n')
  // Make output newer than all inputs + script
  const future = new Date(Date.now() + 60_000)
  await utimes(outFile, future, future)

  const cached = await buildGuardAction({
    root,
    actionDirectory: actionDir,
  })
  assert.deepEqual(cached, [outFile])

  // Also test missing source dir branch (returns 0 mtime)
  const emptyRoot = await mkdtemp(path.join(os.tmpdir(), 'pulk-purl-empty-'))
  t.after(() => rm(emptyRoot, { recursive: true, force: true }))
  const emptyAction = path.join(emptyRoot, 'out')
  await mkdir(emptyAction, { recursive: true })
  const emptyOut = path.join(emptyAction, 'setup-pg.mjs')
  await writeFile(emptyOut, '// built\n')
  await utimes(emptyOut, future, future)
  const cachedEmpty = await buildGuardAction({
    root: emptyRoot,
    actionDirectory: emptyAction,
  })
  assert.deepEqual(cachedEmpty, [emptyOut])

  // Reject __name( helper
  const deoptBundle = async () => ({
    close: async () => {},
    generate: async (output: { readonly entryFileNames: string }) => ({
      output: [
        {
          fileName: output.entryFileNames,
          imports: [],
          type: 'chunk' as const,
          code: 'const fn = __name(() => 1, "fn");\n',
        },
      ],
    }),
  })
  await assert.rejects(
    () =>
      buildGuardAction({
        root,
        actionDirectory: actionDir,
        bundle: deoptBundle as never,
      }),
    /__name\(\) helper/u,
  )
})

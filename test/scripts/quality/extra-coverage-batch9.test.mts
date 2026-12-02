import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  assertPackedTarballClean,
  main as runCheckPackageArtifactMain,
} from '../../../scripts/publish/check-package-artifact.mts'
import {
  main as runPublishMain,
  publishTarballs,
} from '../../../scripts/publish/publish.mts'
import {
  discoverChangedFiles,
  main as runCheckFilesMain,
  runCheckFiles,
} from '../../../scripts/quality/check-files.mts'
import { renderMarkdownToHtml } from '../../../scripts/audit/reports/readme/preview.mts'

test('reports/readme/preview covers markdown image, imageReference (defined and undefined), and linkReference', () => {
  const md = [
    '# Title',
    '',
    '![alt text](https://example.test/img.png "img title")',
    '',
    '![ref alt][logo]',
    '![missing alt][nope]',
    '[ref link][home]',
    '[missing link][nowhere]',
    '',
    '[logo]: https://example.test/logo.png "Logo"',
    '[home]: https://example.test/ "Home"',
  ].join('\n')
  const html = renderMarkdownToHtml(md)
  assert.match(
    html,
    /<img src="https:\/\/example\.test\/img\.png" alt="alt text" title="img title" \/>/,
  )
  assert.match(
    html,
    /<img src="https:\/\/example\.test\/logo\.png" alt="ref alt" title="Logo" \/>/,
  )
  assert.match(html, /missing alt/)
  assert.match(html, /<a href="https:\/\/example\.test\/" title="Home"/)
})

test('quality/check-files covers defaultRun, git failure, short porcelain lines, .config fallback, and text CLI output', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-check-files-extra-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  assert.deepEqual(
    discoverChangedFiles(tmp, () => ({
      status: 1,
      stdout: '',
      stderr: 'not git',
    })),
    [],
  )
  assert.deepEqual(
    discoverChangedFiles(tmp, () => ({
      status: 0,
      stdout: '\nxx\n M src/a.mts\n',
      stderr: '',
    })),
    ['src/a.mts'],
  )

  // defaultRun against non-git temp dir
  assert.deepEqual(discoverChangedFiles(tmp), [])

  // .config/oxfmtrc.json fallback and text CLI modes
  const logs: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    const res = runCheckFiles(
      { rootDir: tmp, files: ['a.json'] },
      {
        fileExists: p =>
          p.endsWith('a.json') || p.endsWith('.config/oxfmtrc.json'),
        run: () => ({ status: 0, stdout: 'formatted ok', stderr: '' }),
      },
    )
    assert.equal(res.ok, true)

    assert.equal(
      runCheckFilesMain([], tmp, {
        fileExists: () => false,
        run: () => ({ status: 0, stdout: '', stderr: '' }),
      }),
      0,
    )
    assert.ok(logs.some(l => l.includes('no matching files')))

    assert.equal(
      runCheckFilesMain(['a.json'], tmp, {
        fileExists: p => p.endsWith('a.json'),
        run: () => ({ status: 0, stdout: 'checked output', stderr: '' }),
      }),
      0,
    )
    assert.ok(logs.some(l => l.includes('checked output')))
  } finally {
    console.log = origLog
  }
})

test('publish/check-package-artifact covers assertPackedTarballClean error branches and --native-dir CLI', t => {
  assert.throws(
    () =>
      assertPackedTarballClean(
        { name: '@pulk/demo', version: '0.1.0' },
        ['package/package.json'],
        'demo.tgz',
      ),
    /must declare a non-empty package\.json `files` array/,
  )
  assert.throws(
    () =>
      assertPackedTarballClean(
        { name: '@pulk/demo', version: '0.1.0', files: ['dist/**/*.mjs'] },
        ['package/package.json'],
        'demo.tgz',
      ),
    /must not use globs or negations/,
  )
  assert.throws(
    () =>
      assertPackedTarballClean(
        { name: '@pulk/demo', version: '0.1.0', files: ['dist'] },
        [
          'package/',
          'package/package.json',
          'package/README.md',
          'package/LICENSE',
          'package/dist/a.test.mts',
        ],
        'demo.tgz',
      ),
    /bogus\/disallowed file/,
  )
  assert.throws(
    () =>
      assertPackedTarballClean(
        { name: '@pulk/demo', version: '0.1.0', files: ['dist'] },
        ['package/package.json', 'package/dist/index.mjs'],
        'demo.tgz',
      ),
    /missing essential root file/,
  )

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-native-dir-empty-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const origArgv = process.argv
  const origLog = console.log
  console.log = () => {}
  try {
    process.argv = [
      'node',
      'scripts/publish/check-package-artifact.mts',
      `--native-dir=${tmp}`,
    ]
    assert.equal(runCheckPackageArtifactMain(), 0)
  } finally {
    process.argv = origArgv
    console.log = origLog
  }
})

test('publish/publish.mts covers invalid --phase and native package count validation', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-pub-phase-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const origArgv = process.argv
  try {
    process.argv = ['node', 'scripts/publish/publish.mts', '--phase=bogus']
    await assert.rejects(
      () => runPublishMain(),
      /Expected --phase=native or --phase=workspace/,
    )

    process.argv = [
      'node',
      'scripts/publish/publish.mts',
      '--phase=native',
      `--native-dir=${tmp}`,
      '--dry-run',
    ]
    await assert.rejects(
      () => runPublishMain(),
      /Expected 16 staged native packages/,
    )
  } finally {
    process.argv = origArgv
  }

  await assert.rejects(
    () =>
      publishTarballs(
        [
          {
            name: '@pulk/demo',
            version: '0.1.0',
            pkgDir: tmp,
            tarballPath: path.join(tmp, 'nonexistent.tgz'),
            entries: [],
            manifest: { name: '@pulk/demo', version: '0.1.0' },
          },
        ],
        { dryRun: true, distTag: 'latest' },
      ),
    /failed with status/,
  )
})

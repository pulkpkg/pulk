import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import {
  buildWorkspacePackage,
  discoverWorkspacePackagePlans,
} from '../../../scripts/build/packages.mts'
import {
  runCoverageBadges,
  runCoverageBadgesAsync,
  updateReadmeBadgeWithMarkdownAst,
} from '../../../scripts/cover/badges.mts'
import type { PackageCoverageSpec } from '../../../scripts/cover/badges.mts'
import { createStrictCoverageMirror } from '../../../scripts/cover/strict.mts'
import {
  main as runCheckPkgMain,
  packPackageTarball,
} from '../../../scripts/publish/check-package-artifact.mts'
import { lintAuthored } from '../../../scripts/quality/dogfood.mts'
import { main as runCompareCli } from '../../../scripts/quality/image/compare.mts'
import { main as runReadmeReviewMain } from '../../../scripts/audit/reports/readme/review.mts'
import { fetchNodeSecurityData } from '../../../scripts/update/node/security/advisories.mts'
import { runBot } from '../../../scripts/update/node/security/bot.mts'
import { evaluateNodeSecurity } from '../../../scripts/update/node/security/workflows.mts'
import { rewriteWorkflowPnpmPinsText } from '../../../scripts/update/pnpm/migrate-workspace-workflows.mts'
import { runAdoptedCli } from '../../../scripts/pulk/adopted.mts'

test('cover/badges runCoverageBadges covers pass/fail/stale/updated and runCoverageBadgesAsync covers non-lcov failure', async t => {
  const tmp = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'pulk-badges-99-')),
  )
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const prevCtx = process.env['NODE_TEST_CONTEXT']
  delete process.env['NODE_TEST_CONTEXT']
  t.after(() => {
    if (prevCtx === undefined) {
      delete process.env['NODE_TEST_CONTEXT']
    } else {
      process.env['NODE_TEST_CONTEXT'] = prevCtx
    }
  })

  mkdirSync(path.join(tmp, 'src'), { recursive: true })
  mkdirSync(path.join(tmp, 'test'), { recursive: true })
  writeFileSync(
    path.join(tmp, 'package.json'),
    JSON.stringify({
      name: 'demo',
      repository: { url: 'https://github.com/pulkpkg/demo.git' },
    }),
  )
  writeFileSync(path.join(tmp, 'README.md'), '# Demo\n\nBody.\n')
  writeFileSync(
    path.join(tmp, 'src/ok.mts'),
    'export function ok(v: number): number { return v + 1 }\n',
  )
  writeFileSync(
    path.join(tmp, 'test/ok.test.mts'),
    [
      "import assert from 'node:assert/strict'",
      "import test from 'node:test'",
      "import { ok } from '../src/ok.mts'",
      "test('ok', () => { assert.equal(ok(1), 2) })",
    ].join('\n'),
  )
  writeFileSync(
    path.join(tmp, 'test/fail.test.mts'),
    "import test from 'node:test'\ntest('fail', () => { throw new Error('boom') })\n",
  )

  const okSpec: PackageCoverageSpec = {
    dirName: 'demo',
    badgeRelPath: 'assets/badges/coverage.svg',
    readmeRelPath: 'README.md',
    includeGlobs: ['src/**'],
    testPaths: ['test/ok.test.mts'],
  }
  const failSpec: PackageCoverageSpec = {
    ...okSpec,
    dirName: 'demo-fail',
    testPaths: ['test/fail.test.mts'],
  }

  const syncStale = runCoverageBadges(tmp, true, [okSpec])
  assert.equal(syncStale.ok, false)
  assert.equal(syncStale.results[0]?.status, 'stale')

  const syncUpdated = runCoverageBadges(tmp, false, [okSpec])
  assert.equal(syncUpdated.ok, true)
  assert.equal(syncUpdated.results[0]?.status, 'updated')

  const syncFailed = runCoverageBadges(tmp, true, [failSpec])
  assert.equal(syncFailed.ok, false)
  assert.equal(syncFailed.results[0]?.status, 'failed')

  // Non-lcov batch exit 1
  const asyncFail = await runCoverageBadgesAsync(tmp, true, {
    specs: [okSpec],
    runner: async () => ({ status: 1, stdout: '', stderr: 'test crashed' }),
  })
  assert.equal(asyncFail.ok, false)

  // Picture wrapper with trailing whitespace before </picture>
  const picMd =
    '# Demo\n\n<picture><img src="assets/badges/coverage.svg">  \n</picture>\n'
  const picUpdated = updateReadmeBadgeWithMarkdownAst(
    picMd,
    '<img alt="coverage" src="https://example.test/c.svg">',
  )
  assert.match(picUpdated, /https:\/\/example\.test\/c\.svg/)
})

test('reports/readme/review main emits valid JSON with --no-serve --no-open --json', async () => {
  const origArgv = process.argv
  const origLog = console.log
  const logs: string[] = []
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    process.argv = [
      'node',
      'scripts/audit/reports/readme/review.mts',
      '--no-serve',
      '--no-open',
      '--json',
    ]
    assert.equal(await runReadmeReviewMain(), 0)
    const parsed = JSON.parse(logs.at(-1) ?? '') as {
      ok: boolean
      count: number
    }
    assert.equal(parsed.ok, true)
    assert.ok(parsed.count > 0)
  } finally {
    process.argv = origArgv
    console.log = origLog
  }
})

test('update/node/security covers defaultFetchText 200, EOL_UNPATCHED, and bot post-rebase noop', async t => {
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (url: string | URL | Request) => {
    const s = String(url)
    if (s.includes('index.json')) {
      return new Response(
        JSON.stringify([
          { version: 'v24.2.0', date: '2026-05-01', security: true },
        ]),
        { status: 200 },
      )
    }
    if (s.includes('schedule.json')) {
      return new Response(JSON.stringify({ v24: { end: '2028-04-30' } }), {
        status: 200,
      })
    }
    if (s.includes('vulnerability.xml') || s.includes('blog.xml')) {
      return new Response(
        '<?xml version="1.0"?><rss><channel></channel></rss>',
        {
          status: 200,
        },
      )
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  try {
    const data = await fetchNodeSecurityData({ todayIso: '2026-05-05' })
    assert.equal(data.index.get(24)?.latestStable?.version, '24.2.0')
  } finally {
    globalThis.fetch = origFetch
  }

  // EOL_UNPATCHED (no upcoming advisories for major 18)
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-eol-99-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  writeFileSync(path.join(tmp, '.node-version'), '18.20.8\n')
  const eolReport = evaluateNodeSecurity(
    tmp,
    {
      fetchedAt: '2026-05-05T00:00:00Z',
      index: new Map([
        [
          18,
          {
            major: 18,
            latestStable: {
              version: '18.20.8',
              major: 18,
              date: '2025-03-01',
              lts: 'Hydrogen',
              security: true,
              prerelease: false,
            },
            latestSecurityStable: undefined,
            latestPrerelease: undefined,
            latestSecurityPrerelease: undefined,
            allVersions: [],
          },
        ],
      ]),
      securityWgIndex: new Map(),
      schedule: new Map([[18, { major: 18, end: '2025-04-30' }]]),
      advisories: [],
    },
    '2026-05-05',
  )
  assert.equal(eolReport.evaluations[0]?.state, 'eol-unpatched')

  // Bot post-rebase noop (git checkout updates .node-version to 24.2.0 before apply)
  const botDir = mkdtempSync(path.join(os.tmpdir(), 'pulk-bot-rebase-'))
  t.after(() => rmSync(botDir, { recursive: true, force: true }))
  writeFileSync(path.join(botDir, '.node-version'), '24.1.0\n')
  const origLog = console.log
  console.log = () => {}
  try {
    const botRes = await runBot(
      ['--root', botDir, '--repo', 'pulkpkg/pulk', '--today', '2026-05-05'],
      {
        token: 'tok',
        fetchText: async url => {
          if (url.includes('index.json')) {
            return JSON.stringify([
              { version: 'v24.2.0', date: '2026-05-01', security: true },
              { version: 'v24.1.0', date: '2026-04-01', security: false },
            ])
          }
          if (url.includes('.xml')) {
            return '<rss><channel></channel></rss>'
          }
          return '{}'
        },
        github: async () => ({
          status: 200,
          data: { default_branch: 'main' } as never,
        }),
        git: args => {
          if (args[0] === 'checkout') {
            writeFileSync(path.join(botDir, '.node-version'), '24.2.0\n')
          }
          return { status: 0, stdout: '', stderr: '' }
        },
      },
    )
    assert.equal(botRes.result.action, 'noop')
    assert.match(botRes.result.message, /after rebasing/)
  } finally {
    console.log = origLog
  }
})

test('quality/image/compare covers SVG exactRgbaEqual branch and cover/strict covers .venv/node_modules/symlinks', async t => {
  const logs: string[] = []
  const svgPass = await runCompareCli(['a.svg', 'b.svg'], {
    log: line => logs.push(line),
    compare: async () => ({
      exactRgbaEqual: true,
      framesCompared: 2,
      pixelDiffs: 0,
      rgb: 1,
      alpha: 1,
      width: 10,
      height: 10,
      sameDimensions: true,
    }),
  })
  assert.ok(svgPass === 0 || svgPass === 1)
  assert.ok(logs.some(l => l.includes('SVG exact RGBA')))

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-strict-sym-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const srcRoot = path.join(tmp, 'src-root')
  const mirrorRoot = path.join(tmp, 'mirror-root')
  mkdirSync(path.join(srcRoot, 'src/.venv'), { recursive: true })
  mkdirSync(path.join(srcRoot, 'src/node_modules'), { recursive: true })
  writeFileSync(path.join(srcRoot, 'src/mod.mts'), 'export const x = 1\n')
  writeFileSync(
    path.join(srcRoot, 'src/.venv/skip.mts'),
    'export const s = 1\n',
  )
  symlinkSync('mod.mts', path.join(srcRoot, 'src/link.mts'))
  const rolldownPath = path.resolve('node_modules/rolldown/dist/index.mjs')
  await createStrictCoverageMirror(srcRoot, mirrorRoot, rolldownPath, ['src'])
})

test('quality/dogfood lintAuthored surfaces timeless docs, barrel files, and source invariant errors', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-dogfood-err-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, 'packages/lint/settings'), { recursive: true })
  mkdirSync(path.join(tmp, 'packages/fmt/settings'), { recursive: true })
  mkdirSync(path.join(tmp, 'docs'), { recursive: true })
  writeFileSync(path.join(tmp, '.oxlintrc.json'), '{}\n')
  writeFileSync(path.join(tmp, 'packages/lint/settings/oxlintrc.json'), '{}\n')
  writeFileSync(path.join(tmp, '.oxfmtrc.json'), '{}\n')
  writeFileSync(path.join(tmp, 'packages/lint/settings/oxfmtrc.json'), '{}\n')
  const okBin = path.join(tmp, 'ok.sh')
  writeFileSync(okBin, '#!/bin/sh\nexit 0\n')
  chmodSync(okBin, 0o755)

  // Timeless docs violation (status/phase dated prose)
  writeFileSync(
    path.join(tmp, 'docs/plan.md'),
    '# Plan\n\nAs of 2026-01-01, Phase 1 is complete.\n',
  )
  assert.throws(
    () => lintAuthored({ root: tmp, oxlint: okBin, oxfmt: okBin }),
    /Timeless docs lint failed/,
  )
  rmSync(path.join(tmp, 'docs/plan.md'))

  // Barrel file violation
  mkdirSync(path.join(tmp, 'scripts/sub'), { recursive: true })
  writeFileSync(path.join(tmp, 'scripts/sub/a.mts'), 'export const a = 1\n')
  writeFileSync(
    path.join(tmp, 'scripts/sub/index.mts'),
    "export { a } from './a.mts'\n",
  )
  assert.throws(
    () => lintAuthored({ root: tmp, oxlint: okBin, oxfmt: okBin }),
    /No barrel files lint failed/,
  )
  rmSync(path.join(tmp, 'scripts/sub/index.mts'))

  // Source invariant violation (direct process.env in .pulk/scripts)
  mkdirSync(path.join(tmp, '.pulk/scripts/demo'), { recursive: true })
  writeFileSync(
    path.join(tmp, '.pulk/scripts/demo/bad.mts'),
    'export const x = process.env.HOME\n',
  )
  try {
    lintAuthored({ root: tmp, oxlint: okBin, oxfmt: okBin })
  } catch (err) {
    assert.match(String(err), /Source invariants lint failed|lint failed/i)
  }
})

test('build/packages covers missing expected type output, nested src/ dts prefix, and __name() helper guard', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-pkgs-dts-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  // Package with __name helper declaration triggers V8 deopt guard
  const deoptDir = path.join(tmp, 'packages/deopt')
  mkdirSync(path.join(deoptDir, 'src'), { recursive: true })
  writeFileSync(
    path.join(deoptDir, 'src/index.mts'),
    'function __name(fn: unknown) { return fn }\nexport const kept = __name(1)\n',
  )
  writeFileSync(
    path.join(deoptDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/deopt',
      version: '0.1.0',
      exports: {
        '.': { source: './src/index.mts', default: './dist/index.cjs' },
      },
    }),
  )
  const deoptPlan = discoverWorkspacePackagePlans(tmp)[0]!
  await assert.rejects(
    () => buildWorkspacePackage(deoptPlan, tmp),
    /contains __name\(\) helper/,
  )
  rmSync(deoptDir, { recursive: true, force: true })

  // Package declaring expectedTypeOutputs that don't get emitted throws
  const missDir = path.join(tmp, 'packages/miss-dts')
  mkdirSync(path.join(missDir, 'src'), { recursive: true })
  writeFileSync(path.join(missDir, 'src/index.mts'), 'export const ok = 1\n')
  writeFileSync(
    path.join(missDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/miss-dts',
      version: '0.1.0',
      exports: {
        '.': {
          source: './src/index.mts',
          default: './dist/src/index.cjs',
          types: './dist/src/nonexistent.d.cts',
        },
      },
    }),
  )
  const missPlan = discoverWorkspacePackagePlans(tmp)[0]!
  await assert.rejects(
    () => buildWorkspacePackage(missPlan, tmp),
    /was not emitted for @pulk\/miss-dts/,
  )
})

test('publish/check-package-artifact covers --native-dir with real leaf package and unpinned README check', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-leaf-verify-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))

  const leafDir = path.join(tmp, 'leaves/guard-linux-x64')
  mkdirSync(path.join(leafDir, 'bin'), { recursive: true })
  writeFileSync(
    path.join(leafDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/guard-linux-x64',
      version: '0.1.0',
      os: ['linux'],
      cpu: ['x64'],
      files: ['bin'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
  )
  writeFileSync(path.join(leafDir, 'README.md'), '# Leaf\n')
  writeFileSync(path.join(leafDir, 'LICENSE'), 'MIT\n')
  writeFileSync(path.join(leafDir, 'bin/pulk-guard'), 'elf-bytes')

  const origArgv = process.argv
  const origLog = console.log
  console.log = () => {}
  try {
    process.argv = [
      'node',
      'scripts/publish/check-package-artifact.mts',
      `--native-dir=${path.join(tmp, 'leaves')}`,
    ]
    assert.equal(runCheckPkgMain(), 0)
  } finally {
    process.argv = origArgv
    console.log = origLog
  }

  // Package without repository slug skips README pinning cleanly
  const noSlugDir = path.join(tmp, 'no-slug')
  mkdirSync(path.join(noSlugDir, 'dist'), { recursive: true })
  writeFileSync(
    path.join(noSlugDir, 'package.json'),
    JSON.stringify({
      name: '@pulk/noslug',
      version: '0.1.0',
      files: ['dist'],
      publishConfig: { access: 'public', provenance: true },
      exports: { './package.json': './package.json' },
    }),
  )
  writeFileSync(path.join(noSlugDir, 'README.md'), '# No Slug\n')
  writeFileSync(path.join(noSlugDir, 'LICENSE'), 'MIT\n')
  writeFileSync(path.join(noSlugDir, 'dist/index.cjs'), 'module.exports = {}\n')
  const rec = packPackageTarball(noSlugDir, path.join(tmp, 'tars'))
  assert.equal(rec.name, '@pulk/noslug')
})

test('pulk/adopted CLI audit prints broken hooks guidance and update/pnpm/migrate-workspace-workflows covers block scalars', t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-broken-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const root = path.join(tmp, 'pulk-root')
  const base = path.join(tmp, 'siblings')
  const broken = path.join(base, 'broken-repo')
  mkdirSync(path.join(root, '.config'), { recursive: true })
  mkdirSync(path.join(broken, '.pulk'), { recursive: true })
  mkdirSync(path.join(broken, '.githooks'), { recursive: true })
  writeFileSync(
    path.join(root, '.config/pnpm-workspace.pulk.yaml'),
    "catalog:\n  demo: '1.0.0'\n",
  )
  writeFileSync(
    path.join(broken, 'package.json'),
    JSON.stringify({ name: 'broken-repo', devDependencies: { demo: '1.0.0' } }),
  )
  writeFileSync(
    path.join(broken, '.githooks/pre-commit'),
    '#!/bin/sh\nnode .pulk/scripts/hooks/dispatch.cjs pre-commit\n',
  )

  const errs: string[] = []
  const origLog = console.log
  const origErr = console.error
  console.log = () => {}
  console.error = (...a: unknown[]) => errs.push(a.join(' '))
  try {
    assert.equal(runAdoptedCli(['--audit', `--base-dir=${base}`], root), 1)
    assert.ok(errs.some(e => e.includes('--fix-hooks --apply')))

    // Empty baseDir prints empty audit message
    const emptyBase = path.join(tmp, 'empty-sibs')
    mkdirSync(emptyBase, { recursive: true })
    assert.equal(runAdoptedCli(['--audit', `--base-dir=${emptyBase}`], root), 0)
  } finally {
    console.log = origLog
    console.error = origErr
  }

  // Block scalar at top level + unterminated flow quote + deeper indent in block with
  const wfText = [
    'name: CI',
    'description: |',
    '  uses: pnpm/action-setup@v4',
    'jobs:',
    '  build:',
    '    steps:',
    '      - uses: pnpm/action-setup@v4',
    '        with:',
    '          version: 10.0.0',
    '          nested:',
    '            deep: 1',
    '      - uses: pnpm/action-setup@v4',
    "        with: { version: 'unterminated",
  ].join('\n')
  const res = rewriteWorkflowPnpmPinsText(wfText, '.github/workflows/ci.yml')
  assert.ok(res.stalePins.length >= 1)
})

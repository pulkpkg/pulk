import assert from 'node:assert/strict'
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  applyCurations,
  buildDateWindows,
  buildLensSearchQuery,
  classifyUpstreamItem,
  loadUpstreamConfig,
  maybeRunMain,
  measureUntriedPerfCounts,
  mergeBacklog,
  parseGitmodules,
  renderUpstreamPerfAuditHtml,
  renderUpstreamReportHtml,
  runUpstreamCheck,
  runUpstreamCli,
  runUpstreamPerfReport,
  runUpstreamReport,
  runUpstreamWatch,
  shiftIsoDate,
  summarizeUpstreamPerfAudit,
  validateUpstreamBacklog,
} from '../../../../packages/check/repo/upstream.mts'
import { loadUpstreamBacklog } from '../../../../packages/check/repo/upstream-store.mts'
import { checkFileSizeText } from '../../../../packages/check/codify/checks/file-size.mts'

test('buildDateWindows splits long spans into 30-day chunks and rejects bad spans', () => {
  const windows = buildDateWindows('2026-07-01', '2026-09-15', 30)
  assert.equal(windows.length, 3)
  assert.deepEqual(windows[0], { start: '2026-07-01', end: '2026-07-30' })
  assert.deepEqual(windows[2], { start: '2026-08-30', end: '2026-09-15' })
  assert.equal(shiftIsoDate('2026-07-01', -2), '2026-06-29')
  assert.match(
    buildLensSearchQuery('perf', 'merged', windows[0]!),
    /merged:2026-07-01\.\.2026-07-30/,
  )
  assert.throws(() => buildDateWindows('2026-09-15', '2026-07-01', 30))
  assert.throws(() => shiftIsoDate('not-a-date', 1))
})

test('classifyUpstreamItem ranks perf PRs and filters non-parser noise', () => {
  const source = { key: 'oxc', repo: 'oxc-project/oxc' }
  const routing = [
    {
      category: 'bytes-simd',
      subsystem: 'lexer',
      pattern: 'lexer|simd',
      targets: ['lang/rs/crates/lexer'],
      weight: 10,
    },
  ]
  const base = {
    repo: 'oxc-project/oxc',
    url: 'https://github.com/oxc-project/oxc/pull/1',
    state: 'MERGED' as const,
    mergedAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    createdAt: '2026-09-30T00:00:00Z',
    labels: ['C-performance'],
    author: 'dev',
  }

  const kept = classifyUpstreamItem(
    {
      ...base,
      number: 32_446,
      title: 'perf(lexer): 15% faster SIMD comment scan',
      url: 'https://github.com/oxc-project/oxc/pull/32446',
    },
    source,
    routing,
  )
  assert.ok(kept)
  assert.equal(kept.tier, 'P0')
  assert.equal(kept.category, 'bytes-simd')

  for (const keptTitle of [
    'perf(parser): avoid JSON serialization in N-API',
    'perf(lexer): fast path for HTML comments',
    'perf(isolated_declarations): skip redundant type clones',
  ]) {
    const keptEdge = classifyUpstreamItem(
      { ...base, number: 44_444, title: keptTitle },
      source,
      routing,
    )
    assert.ok(keptEdge, `expected core JS/TS PR to be kept: ${keptTitle}`)
  }

  for (const noisyTitle of [
    'perf(oxlint): faster lint rule',
    'perf(minfier): typo scope still filtered',
    'perf(minfiier): double-i typo scope still filtered',
    'perf(formatter_css): speed up CSS formatting',
    'perf(formatter_graphql): speed up GraphQL formatting',
    'perf(benchmark): faster bench runner',
    'perf(parser): speed up MDX and GraphQL parsing',
    'perf(ecma_semantic): shrink symbol table',
    'perf(es/transforms): speed up helper pass',
    'fix(es/optimization): preserve more instanceof',
    'feat(skills): enforce stacked PRs for Gungraun optimization',
    'ci(profile-perf): lower Gungraun threshold',
    'docs: use external parser benchmarks',
  ]) {
    const dropped = classifyUpstreamItem(
      { ...base, number: 99_999, title: noisyTitle },
      source,
      routing,
    )
    assert.equal(dropped, null, `expected noise filter to drop: ${noisyTitle}`)
  }
})

test('runUpstreamWatch supports input, --reclassify, --curate-file, beaten status, and HTML cursors', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-upstream-'))
  try {
    writeFileSync(
      join(root, '.gitmodules'),
      '[submodule "upstream/oxc"]\n\tpath = upstream/oxc\n\turl = https://github.com/oxc-project/oxc.git\n',
      'utf8',
    )
    mkdirSync(join(root, '.config'), { recursive: true })
    writeFileSync(
      join(root, '.config/upstream.json'),
      JSON.stringify({
        schemaVersion: 1,
        cadence: 'weekly',
        defaultWindowDays: 7,
        backlogPath: 'data/upstream/backlog.json',
        reportPath: '.pulk/reports/upstream.html',
        sources: [
          {
            key: 'oxc',
            repo: 'oxc-project/oxc',
            submodulePath: 'upstream/oxc',
            defaultSince: '2026-07-01',
          },
        ],
        routing: [],
      }),
      'utf8',
    )
    const fixturePath = join(root, 'fixture.json')
    writeFileSync(
      fixturePath,
      JSON.stringify([
        {
          repo: 'oxc-project/oxc',
          number: 101,
          title: 'perf(parser): 10% faster expr parse',
          url: 'https://github.com/oxc-project/oxc/pull/101',
          state: 'MERGED',
          mergedAt: '2026-08-01T00:00:00Z',
          updatedAt: '2026-08-01T00:00:00Z',
          createdAt: '2026-07-31T00:00:00Z',
          labels: ['C-performance'],
          author: 'dev',
        },
        {
          repo: 'oxc-project/oxc',
          number: 102,
          title: 'perf(lexer): shrink keyword table to 4KB',
          url: 'https://github.com/oxc-project/oxc/pull/102',
          state: 'MERGED',
          mergedAt: '2026-08-02T00:00:00Z',
          updatedAt: '2026-08-02T00:00:00Z',
          createdAt: '2026-08-01T00:00:00Z',
          labels: ['C-performance'],
          author: 'dev',
        },
      ]),
      'utf8',
    )
    const curatePath = join(root, 'curate.json')
    writeFileSync(
      curatePath,
      JSON.stringify({
        'oxc-project/oxc#102': {
          status: 'beaten',
          note: '64-bit Bloom beats 4KB table',
        },
      }),
      'utf8',
    )

    assert.equal(parseGitmodules(root, false).length, 1)
    assert.equal(loadUpstreamConfig(root).sources.length, 1)
    assert.equal(
      runUpstreamWatch(root, [
        '--input=fixture.json',
        '--set-status=oxc-project/oxc#101:adopted',
        '--set-note=oxc-project/oxc#101:Kept in parser',
      ]),
      0,
    )
    assert.equal(runUpstreamWatch(root, ['--curate-file=curate.json']), 0)
    assert.equal(
      runUpstreamWatch(root, [
        '--set-status=oxc-project/oxc#101:adopted',
        '--set-note=oxc-project/oxc#101:Offline curated',
      ]),
      0,
    )
    assert.equal(runUpstreamWatch(root, ['--reclassify']), 0)
    assert.equal(runUpstreamCheck(root), 0)

    const validation = validateUpstreamBacklog(root)
    assert.equal(validation.ok, true)
    assert.equal(validation.statusCounts['adopted'], 1)
    assert.equal(validation.statusCounts['beaten'], 1)
    assert.equal(validation.highPriorityUntried, 0)
    assert.equal(runUpstreamReport(root), 0)

    const backlog = loadUpstreamBacklog(root)
    backlog.cursors['oxc-project/oxc'] = {
      repo: 'oxc-project/oxc',
      submodulePath: 'upstream/oxc',
      pinnedSha: 'abcdef1234567890',
      lastWindowEnd: '2026-10-01',
      highWaterPr: 102,
    }
    const html = renderUpstreamReportHtml(backlog)
    assert.match(html, /Upstream Watch/)
    assert.match(html, /st-beaten/)
    assert.ok(html.indexOf('Quick Stats') < html.indexOf('id="f-repos"'))
    assert.ok(html.indexOf('id="f-repos"') < html.indexOf('Repo Summary'))
    assert.ok(html.indexOf('Repo Summary') < html.indexOf('id="up-rows"'))
    assert.ok(!html.includes('Tracked Upstreams'))
    assert.match(html, /Repo Summary/)
    assert.match(
      html,
      /<details id="up-cursors" class="stats-section cursors"><summary>Repo Summary<\/summary>/,
    )
    assert.ok(
      !html.includes('id="up-cursors" class="stats-section cursors" open'),
    )
    assert.match(html, /Latest PR/)
    assert.match(html, /abcdef1234/)
    assert.ok(!html.includes('id="f-count"'))
    assert.ok(!html.includes('value="parity"'))
    assert.match(
      html,
      /input::placeholder\{color:light-dark\(#64748b,#7488a6\);opacity:1\}/,
    )
    assert.match(html, /id="up-empty"/)

    const updated = applyCurations(
      mergeBacklog(backlog, backlog.items, backlog.submodules, backlog.cursors),
      new Map([['oxc-project/oxc#101', 'adapted']]),
      new Map(),
    )
    assert.equal(
      updated.items.find(i => i.id === 'oxc-project/oxc#101')?.status,
      'adapted',
    )

    assert.throws(() =>
      applyCurations(
        backlog,
        new Map([['oxc-project/oxc#999999', 'adopted']]),
        new Map(),
      ),
    )
    assert.throws(() => runUpstreamWatch(root, ['--limit=0']))
    assert.throws(() => runUpstreamWatch(root, ['--unknown-flag']))
    assert.throws(() =>
      runUpstreamWatch(root, ['--set-status=oxc-project/oxc#101:bogus']),
    )

    // Budget ratchet, ceiling failure, Floor breaker!, and refusal to loosen
    assert.deepEqual(measureUntriedPerfCounts(backlog.items), {
      p0: 0,
      p1: 0,
      p2: 0,
      total: 0,
    })
    assert.equal(runUpstreamCheck(root, ['--ratchet']), 0)
    const ratcheted = JSON.parse(
      readFileSync(join(root, 'data/upstream/budget.json'), 'utf8'),
    )
    assert.equal(ratcheted.maxUntriedPerfTotal, 0)

    writeFileSync(
      join(root, 'data/upstream/budget.json'),
      JSON.stringify({
        schemaVersion: 1,
        maxUntriedPerfP0: 2,
        maxUntriedPerfP1: 2,
        maxUntriedPerfP2: 2,
        maxUntriedPerfTotal: 5,
      }),
    )
    const floorCheck = validateUpstreamBacklog(root)
    assert.equal(floorCheck.ok, true)
    assert.equal(floorCheck.canRatchet, true)
    assert.equal(runUpstreamCheck(root), 0)

    // CLI entrypoints & maybeRunMain
    assert.equal(runUpstreamCli(['--describe'], root), 0)
    assert.equal(runUpstreamCli(['--describe', '--json'], root), 0)
    assert.equal(runUpstreamCli(['--help'], root), 0)
    assert.equal(runUpstreamCli(['check'], root), 0)
    assert.equal(runUpstreamCli(['report'], root), 0)
    assert.equal(runUpstreamCli(['perf-report'], root), 0)
    assert.equal(runUpstreamPerfReport(root), 0)
    assert.ok(
      readFileSync(
        join(root, '.pulk/reports/upstream/perf.html'),
        'utf8',
      ).includes('Upstream Performance Audit'),
    )
    assert.equal(
      runUpstreamReport(root, [
        '--perf',
        '--json',
        '--out=.pulk/reports/upstream/custom.html',
      ]),
      0,
    )
    const perfSummary = summarizeUpstreamPerfAudit(backlog)
    assert.equal(perfSummary.totalPerf, 2)
    const perfHtml = renderUpstreamPerfAuditHtml(backlog)
    assert.match(perfHtml, /Upstream Performance Audit/)
    assert.match(perfHtml, /class="table-scroll"/)
    assert.match(perfHtml, /data-sort="status"/)
    assert.match(perfHtml, /aria-sort="descending"/)
    assert.ok(!perfHtml.includes('Perf Floor Budget'))
    assert.ok(
      perfHtml.indexOf('<th>Chapter</th>') < perfHtml.indexOf('Repo Summary'),
    )
    assert.ok(
      perfHtml.indexOf('Repo Summary') < perfHtml.indexOf('id="up-rows"'),
    )
    assert.ok(!perfHtml.includes('Tracked Upstreams'))
    assert.match(perfHtml, /class="repos-scroll"/)
    assert.match(perfHtml, /id="f-repos-q"/)
    assert.match(
      perfHtml,
      /<details id="up-quick" class="stats-section"><summary>Quick Stats<\/summary><div class="kpis">/,
    )
    assert.ok(!perfHtml.includes('<summary>Stats</summary>'))
    assert.ok(!perfHtml.includes('<details class="stats-section" open'))
    assert.ok(!perfHtml.includes('id="f-count"'))
    assert.match(perfHtml, /header\{flex-shrink:0;margin:0 0 12px\}/)
    assert.match(
      perfHtml,
      /height:100dvh;overflow:hidden;display:flex;flex-direction:column/,
    )
    assert.match(
      perfHtml,
      /\.list-section\[open\]\{display:flex;flex-direction:column;flex:1 1 0;min-height:160px\}/,
    )
    assert.match(
      perfHtml,
      /\.list-section\[open\]::details-content,\.table-card\{flex:1 1 0;min-height:0;display:flex;flex-direction:column\}/,
    )
    assert.match(
      perfHtml,
      /<details id="up-list" class="stats-section list-section" open><summary>Pull Requests<\/summary>/,
    )
    assert.match(
      perfHtml,
      /#up-cursors\.is-maxed\[open\]\{display:flex;flex-direction:column;flex:1 1 0;min-height:160px\}/,
    )
    assert.match(
      perfHtml,
      /<div class="table-head"><table><colgroup>[\s\S]*?<thead id="up-head">/,
    )
    assert.ok(
      perfHtml.indexOf('</thead></table></div><div class="table-scroll">') !==
        -1,
    )
    assert.match(
      perfHtml,
      /<div id="f-repos" class="repo-dd"><button type="button" id="f-repos-lbl" class="repo-dd-btn" popovertarget="f-repos-menu">All repos<\/button><div id="f-repos-menu" class="repo-dd-menu" popover="auto"/,
    )
    assert.match(perfHtml, /light-dark\(/)
    assert.match(perfHtml, /scrollbar-gutter:stable/)
    assert.match(perfHtml, /@supports \(appearance:base-select\)/)
    assert.match(
      perfHtml,
      /class="repo-opt" data-opt-repo="[^"]*"><input type="checkbox"/,
    )
    assert.match(
      perfHtml,
      /\.stats-section>summary::before\{content:"";width:12px;height:12px/,
    )
    assert.match(perfHtml, /0 0 0 1\.5px var\(--ring\)/)
    assert.match(perfHtml, /--border-hover:#10b981/)
    assert.match(
      perfHtml,
      /tbody tr:not\(#up-empty\):hover\{background:var\(--mint-bg\)\}/,
    )
    assert.ok(!perfHtml.includes('id="f-repo"'))
    assert.match(perfHtml, /appearance:none;padding-right:36px/)
    assert.match(perfHtml, /background-position:right 12px center/)
    assert.equal(maybeRunMain(import.meta.url, ['node', 'other.mts']), false)
    assert.equal(
      maybeRunMain(
        import.meta.url,
        ['node', new URL(import.meta.url).pathname],
        () => 0,
      ),
      true,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('repo upstream/backlog/journal modules stay within 1000-line file-size cap', () => {
  const pulkRoot = join(import.meta.dirname, '../../../..')
  for (const rel of [
    'packages/check/repo/backlog.mts',
    'packages/check/repo/upstream.mts',
    'packages/check/repo/journal.mts',
    'packages/check/repo/commands.mts',
  ]) {
    const abs = join(pulkRoot, rel)
    assert.equal(
      checkFileSizeText(rel, readFileSync(abs, 'utf8')),
      undefined,
      `${rel} should pass file-size cap`,
    )
  }
})

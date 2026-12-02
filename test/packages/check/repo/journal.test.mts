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
  checkTimelessJournalText,
  maybeRunMain,
  renderJournalMarkdown,
  renderJournalReportHtml,
  runJournalCheck,
  runJournalCli,
  runJournalRender,
  runJournalReport,
  validateJournal,
} from '../../../../packages/check/repo/journal.mts'
import type { UpstreamBacklog } from '../../../../packages/check/repo/upstream.mts'

test('checkTimelessJournalText rejects dates, times, stage labels, relative words, and unlinked PRs', () => {
  const hits = checkTimelessJournalText(
    'docs/perf/journey.md',
    'On 2026-12-26 at 10:30 AM in Round 4 we shipped oxc-project/oxc#32446 yesterday simply.\n',
  )
  const rules = hits.map(h => h.rule)
  assert.ok(rules.includes('no-dates'))
  assert.ok(rules.includes('no-times'))
  assert.ok(rules.includes('no-stage-labels'))
  assert.ok(rules.includes('no-relative-time'))
  assert.ok(rules.includes('plain-prose'))
  assert.ok(rules.includes('linked-pr-refs'))

  const extra = checkTimelessJournalText(
    'docs/perf/journey.md',
    'In 2026 during Stage 2 and Q3 we plan to try tomorrow.\n',
  )
  const extraRules = extra.map(h => h.rule)
  assert.ok(extraRules.includes('no-dates'))
  assert.ok(extraRules.includes('no-stage-labels'))
  assert.ok(extraRules.includes('no-relative-time'))
})

test('runJournalRender, runJournalCheck, and runJournalReport handle chapters, upstream rows, and HTML filters', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-journal-'))
  try {
    mkdirSync(join(root, 'data/perf'), { recursive: true })
    mkdirSync(join(root, 'docs/perf'), { recursive: true })
    writeFileSync(
      join(root, 'docs/perf/journey.md'),
      '# Fast Parser Story\n\nWe read bytes fast. We pack data flat. Each win stays small and clear.\n',
      'utf8',
    )
    const data = {
      schemaVersion: 1 as const,
      title: 'Fast Parser Story',
      premise: 'We make parsing fast with small, clean steps.',
      chapters: [
        {
          id: 'bytes-simd',
          order: 1,
          title: 'Read Bytes Fast',
          bottleneck: 'Reading one byte at a time is slow.',
          lesson: 'Scan sixteen bytes at once.',
          kept: [
            {
              id: 'neon-ws',
              title: 'SIMD space scan',
              summary: 'We scan sixteen bytes in one step.',
              metric: '1,092 to 174 insns',
              refs: ['oxc-project/oxc#27179'],
            },
          ],
          rejected: [
            {
              id: 'ring-buf',
              title: 'Token ring buffer',
              summary: 'Extra buffer checks cost too much time.',
              metric: '+76.1 ms slower',
            },
          ],
          untried: [],
        },
      ],
    }
    writeFileSync(
      join(root, 'data/perf/journal.json'),
      JSON.stringify(data, null, 2),
      'utf8',
    )
    const backlog: UpstreamBacklog = {
      schemaVersion: 1,
      cadence: 'weekly',
      cursors: {},
      submodules: [],
      items: [
        {
          id: 'swc-project/swc-next#1269',
          repo: 'swc-project/swc-next',
          number: 1269,
          title: 'perf(lexer): reuse escape buffer',
          url: 'https://github.com/swc-project/swc-next/pull/1269',
          state: 'MERGED',
          mergedAt: '2026-08-01T00:00:00Z',
          updatedAt: '2026-08-01T00:00:00Z',
          labels: ['perf'],
          author: 'dev',
          lenses: ['perf'],
          category: 'bytes-simd',
          subsystem: 'lexer',
          targets: ['lexer'],
          canonMatrices: [],
          rankScore: 80,
          tier: 'P1',
          status: 'untried',
          note: '',
          why: 'perf change in lexer',
        },
      ],
    }
    mkdirSync(join(root, 'data/upstream'), { recursive: true })
    writeFileSync(
      join(root, 'data/upstream/backlog.json'),
      JSON.stringify(backlog, null, 2),
      'utf8',
    )

    assert.equal(runJournalRender(root), 0)
    assert.equal(runJournalCheck(root), 0)
    assert.equal(runJournalReport(root), 0)

    const md = readFileSync(
      join(root, 'docs/perf/journal.generated.md'),
      'utf8',
    )
    assert.match(md, /Read Bytes Fast/)
    assert.ok(
      !md.includes('### What to try next\n\n\n|'),
      'should not emit double blank line before upstream table',
    )
    const html = renderJournalReportHtml(data, backlog)
    assert.match(html, /Story Chapters/)
    assert.match(html, /id="j-kind"/)
    assert.match(html, /id="j-count"/)
    assert.match(html, /id="j-empty"/)
    assert.match(html, /oxc-project\/oxc#27179/)
    assert.match(renderJournalMarkdown(data, backlog), /What we kept/)

    // Upstream PR already listed in chapter.untried refs must not be duplicated in the upstream table
    const dedupData = structuredClone(data)
    dedupData.chapters[0]!.untried.push({
      id: 'reuse-esc',
      title: 'Reuse escape buffer',
      summary: 'Reuse one buffer for string escapes.',
      target: 'lexer',
      tier: 'P0',
      refs: ['swc-project/swc-next#1269'],
    })
    const dedupMd = renderJournalMarkdown(dedupData, backlog)
    assert.equal(dedupMd.split('swc-project/swc-next#1269').length - 1, 1)
    assert.ok(!dedupMd.includes('| Tier | Upstream PR | Summary |'))

    // Invalid PR ref, duplicate chapter id, duplicate chapter order, and duplicate entry id are flagged
    const bad = structuredClone(data)
    bad.chapters[0]!.kept[0]!.refs = ['not-a-valid-ref']
    bad.chapters.push({ ...structuredClone(bad.chapters[0]!) })
    writeFileSync(
      join(root, 'data/perf/journal.json'),
      JSON.stringify(bad, null, 2),
      'utf8',
    )
    const badRes = validateJournal(root)
    assert.equal(badRes.ok, false)
    const badRules = badRes.violations.map(v => v.rule)
    assert.ok(badRules.includes('chapter-id'))
    assert.ok(badRules.includes('chapter-order'))
    assert.ok(badRules.includes('entry-id'))
    assert.ok(badRules.includes('invalid-ref'))

    assert.equal(runJournalCli(['--describe'], root), 0)
    assert.equal(runJournalCli(['--describe', '--json'], root), 0)
    assert.equal(runJournalCli(['--help'], root), 0)
    assert.equal(maybeRunMain(import.meta.url, ['node', 'other.mts']), false)
    assert.equal(
      maybeRunMain(import.meta.url, ['node', new URL(import.meta.url).pathname], () => 0),
      true,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

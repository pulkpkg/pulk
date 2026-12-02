#!/usr/bin/env node
// max-file-lines: repo-journal: self-contained timeless 3rd-grade story journal renderer, validator, and HTML report generator.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { measureReadability } from './docs.mts'
import {
  VALID_TIERS,
  escapeHtml,
  safeHref,
  type UpstreamBacklog,
  type UpstreamBacklogItem,
} from './backlog.mts'
import { loadUpstreamBacklog } from './upstream-store.mts'

export interface JournalEntryKept {
  id: string
  title: string
  summary: string
  metric: string
  refs?: string[]
}

export interface JournalEntryRejected {
  id: string
  title: string
  summary: string
  metric: string
  refs?: string[]
}

export interface JournalEntryUntried {
  id: string
  title: string
  summary: string
  target: string
  tier: 'P0' | 'P1' | 'P2' | 'P3'
  refs?: string[]
}

export interface JournalChapter {
  id: string
  order: number
  title: string
  bottleneck: string
  lesson: string
  kept: JournalEntryKept[]
  rejected: JournalEntryRejected[]
  untried: JournalEntryUntried[]
}

export interface JournalData {
  schemaVersion: 1
  title: string
  premise: string
  chapters: JournalChapter[]
}

export interface JournalConfig {
  schemaVersion: 1
  dataPath: string
  markdownOut: string
  narrativeDocs: string[]
  upstreamBacklogPath: string
  reportPath: string
  maxGradeLevel: number
  maxSentenceWords: number
}

export interface JournalViolation {
  file: string
  line: number
  rule: string
  message: string
}

const DEFAULT_CONFIG: JournalConfig = {
  schemaVersion: 1,
  dataPath: 'data/perf/journal.json',
  markdownOut: 'docs/perf/journal.generated.md',
  narrativeDocs: ['docs/perf/journey.md'],
  upstreamBacklogPath: 'data/upstream/state.json',
  reportPath: '.pulk/reports/journal.html',
  maxGradeLevel: 3.9,
  maxSentenceWords: 22,
}

const ISO_DATE_RE =
  /\b20\d{2}-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?\b/u
const BARE_YEAR_RE = /(?<![#/\w.-])\b20[2-9]\d\b(?![\w.-])/u
const MONTH_DATE_RE =
  /\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+(?:\d{1,2}(?:,\s*20\d{2})?|20\d{2})\b/iu
const CLOCK_TIME_RE =
  /\b(?:\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM|UTC|EST|PST|GMT)?|\d+\s*(?:AM|PM)|UTC)\b/iu
const RELATIVE_TIME_RE =
  /\b(?:yesterday|today|tomorrow|tonight|last\s+week|this\s+week|last\s+month|this\s+month|last\s+year|this\s+year|recently|currently|nowadays)\b/iu
const STAGE_LABEL_RE =
  /\b(?:Round|Wave|Phase|Pass|Stage|Sprint)\s+\d+|\bQ[1-4]\b|\b\d+-wave\b|\bshipped\b/iu
const UNLINKED_PR_RE = /(?<![[/\w])([a-z0-9_-]+\/[a-z0-9_.-]+#\d+)(?![\]\w])/giu
const BANNED_PROSE_RE =
  /\b(?:e\.g\.|i\.e\.|etc\.|simply|easily|obviously|let['’]s)\b/iu
const PR_REF_RE = /^[a-z0-9_.-]+\/[a-z0-9_.-]+#\d+$/iu

export function loadJournalConfig(rootDir: string): JournalConfig {
  const cfgPath = path.join(rootDir, '.config/journal.json')
  if (!existsSync(cfgPath)) {
    return DEFAULT_CONFIG
  }
  const parsed = JSON.parse(
    readFileSync(cfgPath, 'utf8'),
  ) as Partial<JournalConfig>
  return {
    schemaVersion: 1,
    dataPath: parsed.dataPath ?? DEFAULT_CONFIG.dataPath,
    markdownOut: parsed.markdownOut ?? DEFAULT_CONFIG.markdownOut,
    narrativeDocs: parsed.narrativeDocs ?? DEFAULT_CONFIG.narrativeDocs,
    upstreamBacklogPath:
      parsed.upstreamBacklogPath ?? DEFAULT_CONFIG.upstreamBacklogPath,
    reportPath: parsed.reportPath ?? DEFAULT_CONFIG.reportPath,
    maxGradeLevel: parsed.maxGradeLevel ?? DEFAULT_CONFIG.maxGradeLevel,
    maxSentenceWords:
      parsed.maxSentenceWords ?? DEFAULT_CONFIG.maxSentenceWords,
  }
}

function stripNonProse(line: string): string {
  return line
    .replace(/`[^`]*`/gu, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/https?:\/\/\S+/gu, ' ')
}

function checkJournalLine(
  relFile: string,
  lineNum: number,
  line: string,
  violations: JournalViolation[],
): void {
  const plain = stripNonProse(line)
  if (
    ISO_DATE_RE.test(plain) ||
    MONTH_DATE_RE.test(plain) ||
    BARE_YEAR_RE.test(plain)
  ) {
    violations.push({
      file: relFile,
      line: lineNum,
      rule: 'no-dates',
      message: 'Remove dates from journal prose.',
    })
  }
  if (CLOCK_TIME_RE.test(plain)) {
    violations.push({
      file: relFile,
      line: lineNum,
      rule: 'no-times',
      message: 'Remove clock times or timezones from journal prose.',
    })
  }
  if (RELATIVE_TIME_RE.test(plain)) {
    violations.push({
      file: relFile,
      line: lineNum,
      rule: 'no-relative-time',
      message: 'Remove relative calendar words from journal prose.',
    })
  }
  if (STAGE_LABEL_RE.test(plain)) {
    violations.push({
      file: relFile,
      line: lineNum,
      rule: 'no-stage-labels',
      message:
        'Remove round/wave/phase/pass/shipped labels from journal prose.',
    })
  }
  if (BANNED_PROSE_RE.test(plain)) {
    violations.push({
      file: relFile,
      line: lineNum,
      rule: 'plain-prose',
      message: 'Use plain 3rd-grade words without Latin short forms or hype.',
    })
  }
  if (
    !relFile.endsWith('.json') &&
    UNLINKED_PR_RE.test(line.replace(/`[^`]*`/gu, ' '))
  ) {
    violations.push({
      file: relFile,
      line: lineNum,
      rule: 'linked-pr-refs',
      message: 'Link PR references with full GitHub markdown links.',
    })
  }
}

export function checkTimelessJournalText(
  relFile: string,
  text: string,
): JournalViolation[] {
  const violations: JournalViolation[] = []
  const lines = text.split('\n')
  let inFence = false
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i]!
    if (/^\s*(?:```|~~~)/u.test(line)) {
      inFence = !inFence
      continue
    }
    if (!inFence) {
      checkJournalLine(relFile, i + 1, line, violations)
    }
  }
  return violations
}

function formatRefs(refs?: readonly string[]): string {
  if (!refs || refs.length === 0) {
    return ''
  }
  const links = refs.map(ref => {
    const m = /^([^/]+\/[^#]+)#(\d+)$/u.exec(ref)
    if (!m) {
      return ref
    }
    return `[${ref}](https://github.com/${m[1]}/pull/${m[2]})`
  })
  return ` (${links.join(', ')})`
}

function collectCoveredRefs(data: JournalData): Set<string> {
  const covered = new Set<string>()
  for (const ch of data.chapters ?? []) {
    for (const entry of [
      ...(ch.kept ?? []),
      ...(ch.rejected ?? []),
      ...(ch.untried ?? []),
    ]) {
      for (const ref of entry.refs ?? []) {
        covered.add(ref)
      }
    }
  }
  return covered
}

function selectChapterUpstreamUntried(
  chId: string,
  backlog: UpstreamBacklog | null,
  coveredRefs: ReadonlySet<string>,
): UpstreamBacklogItem[] {
  return (backlog?.items ?? [])
    .filter(
      i =>
        i.status === 'untried' &&
        i.lenses.includes('perf') &&
        i.category === chId &&
        !coveredRefs.has(i.id),
    )
    .slice(0, 5)
}

function formatRefsHtml(refs?: readonly string[]): string {
  if (!refs || refs.length === 0) {
    return ''
  }
  const chips = refs.map(ref => {
    const m = /^([^/]+\/[^#]+)#(\d+)$/u.exec(ref)
    if (!m) {
      return `<span class="ref-chip">${escapeHtml(ref)}</span>`
    }
    const href = `https://github.com/${m[1]}/pull/${m[2]}`
    return `<a class="ref-chip" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${escapeHtml(ref)}</a>`
  })
  return `<div class="refs">${chips.join('')}</div>`
}

export function renderJournalMarkdown(
  data: JournalData,
  backlog: UpstreamBacklog | null = null,
): string {
  const lines: string[] = [
    `# ${data.title}`,
    '',
    data.premise,
    '',
    'This catalog tracks what we kept, what we cut, and what we can try next.',
    '',
  ]

  const coveredRefs = collectCoveredRefs(data)
  const chapters = [...data.chapters].toSorted((a, b) => a.order - b.order)
  for (const ch of chapters) {
    lines.push(`## ${ch.order}. ${ch.title}`, '', ch.bottleneck, '')
    if (ch.kept.length > 0) {
      lines.push('### What we kept', '')
      for (const item of ch.kept) {
        lines.push(
          `- **${item.title}** (${item.metric}). ${item.summary}${formatRefs(item.refs)}`,
        )
      }
      lines.push('')
    }
    if (ch.rejected.length > 0) {
      lines.push('### What we cut', '')
      for (const item of ch.rejected) {
        lines.push(
          `- **${item.title}** (${item.metric}). ${item.summary}${formatRefs(item.refs)}`,
        )
      }
      lines.push('')
    }

    const upstreamUntried = selectChapterUpstreamUntried(
      ch.id,
      backlog,
      coveredRefs,
    )

    if (ch.untried.length > 0 || upstreamUntried.length > 0) {
      lines.push('### What to try next', '')
      for (const item of ch.untried) {
        lines.push(
          `- **${item.tier} — ${item.title}** (${item.target}). ${item.summary}${formatRefs(item.refs)}`,
        )
      }
      if (upstreamUntried.length > 0) {
        if (ch.untried.length > 0) {
          lines.push('')
        }
        lines.push(
          '| Tier | Upstream PR | Summary |',
          '| :--- | :---------- | :------ |',
        )
        for (const up of upstreamUntried) {
          lines.push(
            `| ${up.tier} | [${up.id}](${up.url}) | ${up.title.replaceAll('|', '\\|')} |`,
          )
        }
      }
      lines.push('')
    }

    lines.push(`**Lesson:** ${ch.lesson}`, '')
  }

  return `${lines.join('\n').trimEnd()}\n`
}

export function renderJournalReportHtml(
  data: JournalData,
  backlog: UpstreamBacklog | null = null,
): string {
  const coveredRefs = collectCoveredRefs(data)
  const chapters = [...data.chapters].toSorted((a, b) => a.order - b.order)
  let keptTotal = 0
  let cutTotal = 0
  let untriedTotal = 0

  const chapterOpts = chapters
    .map(
      ch =>
        `<option value="${escapeHtml(ch.id)}">${ch.order}. ${escapeHtml(ch.title)}</option>`,
    )
    .join('')

  const sections = chapters
    .map(ch => {
      keptTotal += ch.kept.length
      cutTotal += ch.rejected.length
      const upItems = selectChapterUpstreamUntried(ch.id, backlog, coveredRefs)
      untriedTotal += ch.untried.length + upItems.length

      const cards: string[] = []
      for (const k of ch.kept) {
        cards.push(
          `<div class="card" data-kind="kept" data-ch="${escapeHtml(ch.id)}"><span class="badge kept">KEPT</span> <strong>${escapeHtml(k.title)}</strong> <span class="metric">${escapeHtml(k.metric)}</span><p>${escapeHtml(k.summary)}</p>${formatRefsHtml(k.refs)}</div>`,
        )
      }
      for (const r of ch.rejected) {
        cards.push(
          `<div class="card" data-kind="cut" data-ch="${escapeHtml(ch.id)}"><span class="badge cut">CUT</span> <strong>${escapeHtml(r.title)}</strong> <span class="metric">${escapeHtml(r.metric)}</span><p>${escapeHtml(r.summary)}</p>${formatRefsHtml(r.refs)}</div>`,
        )
      }
      for (const u of ch.untried) {
        cards.push(
          `<div class="card" data-kind="untried" data-ch="${escapeHtml(ch.id)}"><span class="badge untried">${escapeHtml(u.tier)} UNTRIED</span> <strong>${escapeHtml(u.title)}</strong> <span class="metric">${escapeHtml(u.target)}</span><p>${escapeHtml(u.summary)}</p>${formatRefsHtml(u.refs)}</div>`,
        )
      }
      for (const up of upItems) {
        cards.push(
          `<div class="card" data-kind="untried" data-ch="${escapeHtml(ch.id)}"><span class="badge untried">${escapeHtml(up.tier)} UPSTREAM</span> <a href="${safeHref(up.url)}" target="_blank" rel="noreferrer">${escapeHtml(up.id)}</a>: ${escapeHtml(up.title)}</div>`,
        )
      }
      return `<section class="chapter" data-ch="${escapeHtml(ch.id)}"><h2>${ch.order}. ${escapeHtml(ch.title)}</h2><p class="bottleneck">${escapeHtml(ch.bottleneck)}</p><div class="grid">${cards.join('')}</div><p class="lesson"><strong>Lesson:</strong> ${escapeHtml(ch.lesson)}</p></section>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="color-scheme" content="dark light"/>
<title>${escapeHtml(data.title)}</title>
<style>
  :root{color-scheme:light dark;interpolate-size:allow-keywords;--bg:light-dark(#f6f8fc,#0b1220);--surface:light-dark(#ffffff,#111a2c);--surface2:light-dark(#eef2f9,#17233a);--border:light-dark(#d7dfec,#25334d);--border-hover:#10b981;--mint-bg:light-dark(rgba(16,185,129,.1),rgba(16,185,129,.12));--ring:light-dark(rgba(5,150,105,.22),rgba(110,231,183,.28));--text:light-dark(#0f172a,#e6edf7);--muted:light-dark(#475569,#94a3b8);--accent:light-dark(#059669,#6ee7b7);--shadow:light-dark(rgba(15,23,42,.12),rgba(0,0,0,.38));--chevron:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")}
  :root[data-theme="dark"]{color-scheme:dark}
  :root[data-theme="light"]{color-scheme:light;--chevron:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23475569' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")}
  *{box-sizing:border-box}::selection{background:rgba(16,185,129,.28);color:var(--text)}
  body{margin:0;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;padding:24px 32px 64px;max-width:1280px;margin-inline:auto}
  header{margin-bottom:20px}
  @media (max-width:1280px){header{padding-left:52px;padding-right:52px}}
  h1{margin:0 0 6px;font-size:22px}
  .sub{margin:0;color:var(--muted);font-size:13px}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:20px 0}
  .kpi{background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:14px 16px}
  .kpi .num{font-size:26px;font-weight:700}
  .kpi .lbl{font-size:12px;color:var(--muted);margin-top:4px}
  .filters{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:16px 0}
  .count{margin-left:auto;color:var(--muted);font-size:12px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
  .empty{text-align:center;color:var(--muted);padding:32px;background:var(--surface);border:1px solid var(--border);border-radius:12px;margin:20px 0}
  select,input{background-color:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:8px 13px;font-size:13px;font-family:inherit;line-height:1.35;transition:border-color .15s,background-color .15s,box-shadow .15s}
  input::placeholder{color:light-dark(#64748b,#7488a6);opacity:1}
  select{-webkit-appearance:none;appearance:none;padding-right:36px;cursor:pointer;font-weight:500;background-image:var(--chevron);background-repeat:no-repeat;background-position:right 12px center;background-size:14px 14px}
  select:hover,input:hover{border-color:var(--border-hover);background-color:var(--surface2)}select:hover{color:var(--accent)}
  select:focus-visible,input:focus-visible{outline:none;border-color:var(--accent);box-shadow:0 0 0 1.5px var(--ring)}
  @supports (appearance:base-select){select,::picker(select){appearance:base-select}select{align-items:center}select::picker-icon{display:none}::picker(select){margin:6px 0 0;padding:5px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;box-shadow:0 12px 28px var(--shadow);opacity:0;transform:translateY(-4px);transition:opacity .14s ease-out,transform .14s ease-out,display .14s,overlay .14s;transition-behavior:allow-discrete}select:open::picker(select){opacity:1;transform:translateY(0)}@starting-style{select:open::picker(select){opacity:0;transform:translateY(-4px)}}option{padding:7px 10px;border-radius:7px;font-size:12.5px;color:var(--text);cursor:pointer}option:hover,option:focus-visible,option:checked{background:var(--mint-bg);color:var(--accent);outline:none}option:checked{font-weight:600}option::checkmark{color:var(--accent)}}
  .chapter{margin:24px 0;padding:18px;background:var(--surface);border:1px solid var(--border);border-radius:12px;content-visibility:auto;contain-intrinsic-size:auto 320px}
  .chapter h2{margin:0 0 6px;font-size:18px}
  .bottleneck,.lesson{color:var(--muted);font-size:13px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:10px;margin:12px 0}
  .card{background:var(--surface2);border:1px solid var(--border);border-radius:10px;padding:12px;font-size:13px;transition:border-color .15s}.card:hover,.ref-chip:hover{border-color:var(--border-hover)}.ref-chip:hover{background:var(--mint-bg)}
  .card p{margin:6px 0 0;color:var(--muted);font-size:12px}
  .refs{display:flex;flex-wrap:wrap;gap:6px;margin-top:8px}
  .ref-chip{display:inline-block;padding:2px 7px;border-radius:6px;background:var(--surface);border:1px solid var(--border);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--accent);text-decoration:none}
  .ref-chip:hover{text-decoration:underline}
  .metric{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;color:var(--accent)}
  .badge{display:inline-block;padding:2px 7px;border-radius:999px;font-size:10px;font-weight:700}
  .badge.kept{background:rgba(16,185,129,.18);color:light-dark(#047857,#34d399)}
  .badge.cut{background:rgba(239,68,68,.18);color:light-dark(#dc2626,#f87171)}
  .badge.untried{background:rgba(56,189,248,.18);color:light-dark(#0284c7,#38bdf8)}
  a{color:var(--accent);text-decoration:none;font-weight:600}a:focus-visible{outline:1.5px solid var(--accent);outline-offset:1px;border-radius:3px}
  .is-hidden{display:none}
  @media (prefers-reduced-motion:reduce){*,::before,::after,::picker(select){transition:none!important;animation:none!important}}
</style>
</head>
<body>
<header>
  <h1>${escapeHtml(data.title)}</h1>
  <p class="sub">${escapeHtml(data.premise)}</p>
</header>
<div class="kpis">
  <div class="kpi"><div class="num">${chapters.length}</div><div class="lbl">Story Chapters</div></div>
  <div class="kpi"><div class="num">${keptTotal}</div><div class="lbl">Kept Wins</div></div>
  <div class="kpi"><div class="num">${cutTotal}</div><div class="lbl">Tried &amp; Cut</div></div>
  <div class="kpi"><div class="num">${untriedTotal}</div><div class="lbl">What to Try Next</div></div>
</div>
<div class="filters">
  <select id="j-kind"><option value="">All cards</option><option value="kept">Kept</option><option value="cut">Cut</option><option value="untried">Untried</option></select>
  <select id="j-ch"><option value="">All chapters</option>${chapterOpts}</select>
  <input id="j-q" type="search" placeholder="Filter stories, metrics, or PR refs..."/>
  <span id="j-count" class="count"></span>
</div>
${sections}
<div id="j-empty" class="empty is-hidden">No matching story cards.</div>
<script>
(function(){
  var kd=document.getElementById('j-kind'),ch=document.getElementById('j-ch'),q=document.getElementById('j-q'),cnt=document.getElementById('j-count'),emp=document.getElementById('j-empty'),secs=document.querySelectorAll('section.chapter');
  function apply(){
    var kv=kd.value,cv=ch.value,qv=(q.value||'').toLowerCase(),total=0,shown=0;
    for(var s=0;s<secs.length;s+=1){
      var sec=secs[s],secCh=sec.getAttribute('data-ch'),cards=sec.querySelectorAll('.card'),visible=0;
      for(var i=0;i<cards.length;i+=1){
        var c=cards[i];
        total+=1;
        var ok=(!kv||c.getAttribute('data-kind')===kv)&&(!cv||secCh===cv)&&(!qv||c.textContent.toLowerCase().indexOf(qv)!==-1);
        c.classList.toggle('is-hidden',!ok);
        if(ok){visible+=1;shown+=1;}
      }
      sec.classList.toggle('is-hidden',(cv&&secCh!==cv)||visible===0);
    }
    if(emp){emp.classList.toggle('is-hidden',shown>0);}
    if(cnt){cnt.textContent='Showing '+shown+' of '+total;}
  }
  kd.addEventListener('change',apply);ch.addEventListener('change',apply);q.addEventListener('input',apply);
  apply();
})();
</script>
</body>
</html>
`
}

function validateJournalEntry(
  dataPath: string,
  entry: JournalEntryKept | JournalEntryRejected | JournalEntryUntried,
  seenEntryIds: Set<string>,
  violations: JournalViolation[],
): void {
  if (!entry.id || seenEntryIds.has(entry.id)) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'entry-id',
      message: `Duplicate or empty entry id "${String(entry.id)}"`,
    })
  }
  seenEntryIds.add(entry.id)
  if (!entry.title?.trim() || !entry.summary?.trim()) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'entry-fields',
      message: `Missing title or summary on entry "${entry.id}"`,
    })
  }
  if ('tier' in entry && !VALID_TIERS.has(entry.tier)) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'entry-tier',
      message: `Invalid tier "${String(entry.tier)}" on entry "${entry.id}"`,
    })
  }
  for (const ref of entry.refs ?? []) {
    if (!PR_REF_RE.test(ref)) {
      violations.push({
        file: dataPath,
        line: 1,
        rule: 'invalid-ref',
        message: `Invalid PR ref "${ref}" on ${entry.id} (expected owner/repo#num)`,
      })
    }
  }
}

function validateJournalChapter(
  dataPath: string,
  ch: JournalChapter,
  seenChIds: Set<string>,
  seenOrders: Set<number>,
  seenEntryIds: Set<string>,
  violations: JournalViolation[],
): void {
  if (!ch.id || seenChIds.has(ch.id)) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'chapter-id',
      message: `Duplicate or empty chapter id "${String(ch.id)}"`,
    })
  }
  seenChIds.add(ch.id)
  if (seenOrders.has(ch.order)) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'chapter-order',
      message: `Duplicate chapter order ${String(ch.order)} on "${ch.id}"`,
    })
  }
  seenOrders.add(ch.order)
  if (!ch.title?.trim() || !ch.bottleneck?.trim() || !ch.lesson?.trim()) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'chapter-fields',
      message: `Chapter "${ch.id}" must have non-empty title, bottleneck, and lesson.`,
    })
  }
  for (const entry of [
    ...(ch.kept ?? []),
    ...(ch.rejected ?? []),
    ...(ch.untried ?? []),
  ]) {
    validateJournalEntry(dataPath, entry, seenEntryIds, violations)
  }
}

function validateJournalSchema(
  dataPath: string,
  data: JournalData,
  violations: JournalViolation[],
): void {
  if (data.schemaVersion !== 1) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'schema-version',
      message: `Invalid schemaVersion: ${String(data.schemaVersion)}`,
    })
  }
  if (!data.title?.trim() || !data.premise?.trim()) {
    violations.push({
      file: dataPath,
      line: 1,
      rule: 'journal-header',
      message: 'Journal title and premise must be non-empty.',
    })
  }
  const seenChIds = new Set<string>()
  const seenOrders = new Set<number>()
  const seenEntryIds = new Set<string>()
  for (const ch of data.chapters ?? []) {
    validateJournalChapter(
      dataPath,
      ch,
      seenChIds,
      seenOrders,
      seenEntryIds,
      violations,
    )
  }
}

export function validateJournal(rootDir: string): {
  ok: boolean
  violations: JournalViolation[]
} {
  const cfg = loadJournalConfig(rootDir)
  const dataAbs = path.resolve(rootDir, cfg.dataPath)
  const violations: JournalViolation[] = []

  if (!existsSync(dataAbs)) {
    return {
      ok: false,
      violations: [
        {
          file: cfg.dataPath,
          line: 1,
          rule: 'missing-data',
          message: `Missing journal data file at ${cfg.dataPath}`,
        },
      ],
    }
  }

  const dataRaw = readFileSync(dataAbs, 'utf8')
  const data = JSON.parse(dataRaw) as JournalData
  validateJournalSchema(cfg.dataPath, data, violations)
  violations.push(...checkTimelessJournalText(cfg.dataPath, dataRaw))

  const backlog: UpstreamBacklog | null = loadUpstreamBacklog(
    rootDir,
    cfg.upstreamBacklogPath,
  )

  const expectedMd = renderJournalMarkdown(data, backlog)
  const mdAbs = path.resolve(rootDir, cfg.markdownOut)
  if (!existsSync(mdAbs)) {
    violations.push({
      file: cfg.markdownOut,
      line: 1,
      rule: 'stale-output',
      message: `Missing generated journal markdown at ${cfg.markdownOut}`,
    })
  } else if (readFileSync(mdAbs, 'utf8') !== expectedMd) {
    violations.push({
      file: cfg.markdownOut,
      line: 1,
      rule: 'stale-output',
      message: `${cfg.markdownOut} is out of date; run journal:render`,
    })
  }

  for (const relDoc of [...cfg.narrativeDocs, cfg.markdownOut]) {
    const absDoc = path.resolve(rootDir, relDoc)
    if (!existsSync(absDoc)) {
      violations.push({
        file: relDoc,
        line: 1,
        rule: 'missing-doc',
        message: `Missing journal doc at ${relDoc}`,
      })
      continue
    }
    const text = readFileSync(absDoc, 'utf8')
    violations.push(...checkTimelessJournalText(relDoc, text))
    const metrics = measureReadability(text)
    if (metrics.gradeLevel > cfg.maxGradeLevel) {
      violations.push({
        file: relDoc,
        line: 1,
        rule: 'readability-grade',
        message: `Flesch-Kincaid grade ${metrics.gradeLevel.toFixed(1)} exceeds ${cfg.maxGradeLevel}`,
      })
    }
    if (metrics.longestSentenceWords > cfg.maxSentenceWords) {
      violations.push({
        file: relDoc,
        line: 1,
        rule: 'sentence-length',
        message: `Longest sentence has ${metrics.longestSentenceWords} words (max ${cfg.maxSentenceWords})`,
      })
    }
  }

  return { ok: violations.length === 0, violations }
}

export function runJournalRender(
  rootDir: string,
  args: readonly string[] = [],
): number {
  const cfg = loadJournalConfig(rootDir)
  const dataAbs = path.resolve(rootDir, cfg.dataPath)
  const data = JSON.parse(readFileSync(dataAbs, 'utf8')) as JournalData
  const backlog: UpstreamBacklog | null = loadUpstreamBacklog(
    rootDir,
    cfg.upstreamBacklogPath,
  )

  const md = renderJournalMarkdown(data, backlog)
  const mdAbs = path.resolve(rootDir, cfg.markdownOut)
  mkdirSync(path.dirname(mdAbs), { recursive: true })
  writeFileSync(mdAbs, md, 'utf8')

  const html = renderJournalReportHtml(data, backlog)
  const reportAbs = path.resolve(rootDir, cfg.reportPath)
  mkdirSync(path.dirname(reportAbs), { recursive: true })
  writeFileSync(reportAbs, html, 'utf8')

  if (args.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, task: 'journal:render', markdownOut: cfg.markdownOut, reportPath: cfg.reportPath }, null, 2)}\n`,
    )
  } else {
    process.stdout.write(`Wrote ${cfg.markdownOut} and ${cfg.reportPath}\n`)
  }
  return 0
}
export function runJournalCheck(
  rootDir: string,
  args: readonly string[] = [],
): number {
  const res = validateJournal(rootDir)
  if (args.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ ok: res.ok, task: 'journal:check', violations: res.violations }, null, 2)}\n`,
    )
  } else if (res.ok) {
    process.stdout.write(
      'Journal check passed (timeless, 3rd-grade level, fresh).\n',
    )
  } else {
    for (const v of res.violations) {
      process.stderr.write(
        `FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}\n`,
      )
    }
  }
  return res.ok ? 0 : 1
}

export function runJournalReport(
  rootDir: string,
  args: readonly string[] = [],
): number {
  const cfg = loadJournalConfig(rootDir)
  const dataAbs = path.resolve(rootDir, cfg.dataPath)
  const data = JSON.parse(readFileSync(dataAbs, 'utf8')) as JournalData
  const backlog: UpstreamBacklog | null = loadUpstreamBacklog(
    rootDir,
    cfg.upstreamBacklogPath,
  )
  const reportAbs = path.resolve(rootDir, cfg.reportPath)
  mkdirSync(path.dirname(reportAbs), { recursive: true })
  writeFileSync(reportAbs, renderJournalReportHtml(data, backlog), 'utf8')
  if (args.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, task: 'journal:report', reportPath: cfg.reportPath }, null, 2)}\n`,
    )
  } else {
    process.stdout.write(`Wrote ${cfg.reportPath}\n`)
  }
  return 0
}

export const SCRIPT_META = {
  describe:
    'Render and validate timeless 3rd-grade performance story journals and .pulk/reports/journal.html',
  help: 'Usage: node .pulk/scripts/repository/journal.mts [check|render|report] [--json]',
  category: 'pulk',
  json: 'native',
  mutates: false,
  intents: [
    'check timeless perf journal',
    'render perf journal',
    'perf story journal report',
  ],
  replaces: ['render perf journal markdown'],
  recipes: [
    { intent: 'check timeless perf journal', args: ['check'], mutates: false },
    { intent: 'render perf journal markdown', args: ['render'], mutates: true },
    {
      intent: 'render perf journal HTML report',
      args: ['report'],
      mutates: true,
    },
  ],
} as const

export function runJournalCli(
  argv: readonly string[] = process.argv.slice(2),
  rootDir = process.cwd(),
): number {
  if (argv.includes('--describe')) {
    process.stdout.write(
      `${argv.includes('--json') ? JSON.stringify(SCRIPT_META) : SCRIPT_META.describe}\n`,
    )
    return 0
  }
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(`${SCRIPT_META.describe}\n\n${SCRIPT_META.help}\n`)
    return 0
  }
  const sub = argv[0]
  if (sub === 'render') {
    return runJournalRender(rootDir, argv.slice(1))
  }
  if (sub === 'report') {
    return runJournalReport(rootDir, argv.slice(1))
  }
  return runJournalCheck(rootDir, sub === 'check' ? argv.slice(1) : argv)
}

export function maybeRunMain(
  moduleUrl: string = import.meta.url,
  argv: readonly string[] = process.argv,
  runner: (argv: readonly string[]) => number = runJournalCli,
): boolean {
  if (!argv[1] || path.resolve(argv[1]) !== fileURLToPath(moduleUrl)) {
    return false
  }
  process.exitCode = runner(argv.slice(2))
  return true
}

maybeRunMain()

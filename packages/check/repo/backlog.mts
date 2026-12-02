// max-file-lines: repo-backlog: shared upstream backlog schema, floor ratchet validator, and HTML report renderer.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { loadUpstreamBacklog } from './upstream-store.mts'

export type UpstreamLens = 'perf' | 'features' | 'issues'
export type UpstreamStatus =
  | 'untried'
  | 'adopted'
  | 'adapted'
  | 'beaten'
  | 'rejected'
  | 'not-applicable'
export type UpstreamTier = 'P0' | 'P1' | 'P2' | 'P3'

export interface UpstreamSourceConfig {
  key: string
  repo: string
  submodulePath?: string
  defaultSince?: string
  lenses?: UpstreamLens[]
  scopePattern?: string
  noisePattern?: string
}

export interface UpstreamRoutingRule {
  category: string
  subsystem: string
  pattern: string
  targets: string[]
  canonMatrices?: string[]
  weight?: number
}

export interface UpstreamConfig {
  schemaVersion: 1
  cadence: 'weekly'
  defaultWindowDays: number
  backlogPath: string
  budgetPath?: string
  reportPath: string
  perfReportPath?: string
  sources: UpstreamSourceConfig[]
  routing: UpstreamRoutingRule[]
}

export interface UpstreamBudget {
  schemaVersion: 1
  maxUntriedPerfP0: number
  maxUntriedPerfP1: number
  maxUntriedPerfP2: number
  maxUntriedPerfTotal: number
}

export interface UntriedPerfCounts {
  p0: number
  p1: number
  p2: number
  total: number
}

export interface SubmodulePin {
  name: string
  path: string
  url: string
  repo: string | null
  pinnedSha: string | null
}

export interface RawUpstreamPr {
  repo: string
  number: number
  title: string
  url: string
  state: 'MERGED' | 'OPEN'
  mergedAt: string | null
  updatedAt: string
  createdAt: string
  labels: string[]
  author: string
}

export interface UpstreamBacklogItem {
  id: string
  repo: string
  number: number
  title: string
  url: string
  state: 'MERGED' | 'OPEN'
  mergedAt: string | null
  updatedAt: string
  labels: string[]
  author: string
  lenses: UpstreamLens[]
  category: string
  subsystem: string
  targets: string[]
  canonMatrices: string[]
  rankScore: number
  tier: UpstreamTier
  status: UpstreamStatus
  note: string
  why: string
}

export interface UpstreamRepoCursor {
  repo: string
  submodulePath: string | null
  pinnedSha: string | null
  lastWindowEnd: string
  highWaterPr: number
}

export interface UpstreamBacklog {
  schemaVersion: 1
  cadence: 'weekly'
  cursors: Record<string, UpstreamRepoCursor>
  submodules: SubmodulePin[]
  items: UpstreamBacklogItem[]
}

export interface DateWindow {
  start: string
  end: string
}

export type ExecGhFn = (args: string[]) => string

export const VALID_LENSES: ReadonlySet<string> = new Set([
  'perf',
  'features',
  'issues',
])

export const VALID_STATUSES: ReadonlySet<string> = new Set([
  'untried',
  'adopted',
  'adapted',
  'beaten',
  'rejected',
  'not-applicable',
])

export const VALID_TIERS: ReadonlySet<string> = new Set([
  'P0',
  'P1',
  'P2',
  'P3',
])

export function extractGithubRepo(url: string): string | null {
  const m = /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/iu.exec(url.trim())
  return m?.[1] ?? null
}

function readSubmoduleSha(rootDir: string, subPath: string): string | null {
  if (!existsSync(path.join(rootDir, '.git'))) {
    return null
  }
  const res = spawnSync('git', ['-C', rootDir, 'ls-tree', 'HEAD', subPath], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') {
    return null
  }
  const parts = res.stdout.trim().split(/\s+/u)
  return parts[2] && /^[0-9a-f]{7,40}$/iu.test(parts[2]) ? parts[2] : null
}

export function parseGitmodules(
  rootDir: string,
  readPin = true,
): SubmodulePin[] {
  const gmPath = path.join(rootDir, '.gitmodules')
  if (!existsSync(gmPath)) {
    return []
  }
  const raw = readFileSync(gmPath, 'utf8')
  const pins: SubmodulePin[] = []
  let current: { name: string; path?: string; url?: string } | null = null

  const flush = () => {
    if (!current || !current.path || !current.url) {
      return
    }
    pins.push({
      name: current.name,
      path: current.path,
      url: current.url,
      repo: extractGithubRepo(current.url),
      pinnedSha: readPin ? readSubmoduleSha(rootDir, current.path) : null,
    })
  }

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    const header = /^\[submodule\s+"([^"]+)"\]\s*$/u.exec(trimmed)
    if (header?.[1]) {
      flush()
      current = { name: header[1] }
      continue
    }
    if (!current) {
      continue
    }
    const kv = /^([a-z]+)\s*=\s*(.+)$/iu.exec(trimmed)
    if (kv?.[1] === 'path' && kv[2]) {
      current.path = kv[2].trim()
    } else if (kv?.[1] === 'url' && kv[2]) {
      current.url = kv[2].trim()
    }
  }
  flush()
  return pins
}

export function loadUpstreamConfig(rootDir: string): UpstreamConfig {
  const cfgPath = path.join(rootDir, '.config/upstream.json')
  if (existsSync(cfgPath)) {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8')) as UpstreamConfig
    return {
      schemaVersion: 1,
      cadence: parsed.cadence ?? 'weekly',
      defaultWindowDays: parsed.defaultWindowDays ?? 7,
      backlogPath: parsed.backlogPath ?? 'data/upstream/state.json',
      budgetPath: parsed.budgetPath ?? 'data/upstream/budget.json',
      reportPath: parsed.reportPath ?? '.pulk/reports/upstream.html',
      perfReportPath:
        parsed.perfReportPath ?? '.pulk/reports/upstream/perf.html',
      sources: parsed.sources ?? [],
      routing: parsed.routing ?? [],
    }
  }
  const submodules = parseGitmodules(rootDir, false)
  const sources: UpstreamSourceConfig[] = submodules
    .filter(s => s.repo !== null)
    .map(s => ({
      key: path.basename(s.path),
      repo: s.repo!,
      submodulePath: s.path,
      lenses: ['perf', 'features', 'issues', 'parity'],
    }))
  return {
    schemaVersion: 1,
    cadence: 'weekly',
    defaultWindowDays: 7,
    backlogPath: 'data/upstream/state.json',
    budgetPath: 'data/upstream/budget.json',
    reportPath: '.pulk/reports/upstream.html',
    perfReportPath: '.pulk/reports/upstream/perf.html',
    sources,
    routing: [],
  }
}

export function scoreToTier(score: number): UpstreamTier {
  if (score >= 82) {
    return 'P0'
  }
  if (score >= 68) {
    return 'P1'
  }
  if (score >= 50) {
    return 'P2'
  }
  return 'P3'
}

export function mergeBacklog(
  existing: UpstreamBacklog | null,
  scanned: readonly UpstreamBacklogItem[],
  submodules: readonly SubmodulePin[],
  cursors: Record<string, UpstreamRepoCursor>,
): UpstreamBacklog {
  const byId = new Map<string, UpstreamBacklogItem>()
  for (const prev of existing?.items ?? []) {
    byId.set(prev.id, prev)
  }
  for (const item of scanned) {
    const prev = byId.get(item.id)
    byId.set(
      item.id,
      prev ? { ...item, status: prev.status, note: prev.note } : item,
    )
  }
  const items = [...byId.values()].toSorted((a, b) => {
    if (b.rankScore !== a.rankScore) {
      return b.rankScore - a.rankScore
    }
    if (b.number !== a.number) {
      return b.number - a.number
    }
    return a.repo.localeCompare(b.repo)
  })
  return {
    schemaVersion: 1,
    cadence: 'weekly',
    cursors,
    submodules: [...submodules],
    items,
  }
}

export function applyCurations(
  backlog: UpstreamBacklog,
  statusUpdates: ReadonlyMap<string, UpstreamStatus>,
  noteUpdates: ReadonlyMap<string, string>,
): UpstreamBacklog {
  const knownIds = new Set(backlog.items.map(i => i.id))
  for (const id of statusUpdates.keys()) {
    if (!knownIds.has(id)) {
      throw new Error(`Unknown upstream backlog item id: ${id}`)
    }
  }
  for (const id of noteUpdates.keys()) {
    if (!knownIds.has(id)) {
      throw new Error(`Unknown upstream backlog item id: ${id}`)
    }
  }
  const items = backlog.items.map(item => {
    const nextStatus = statusUpdates.get(item.id)
    const nextNote = noteUpdates.get(item.id)
    if (nextStatus === undefined && nextNote === undefined) {
      return item
    }
    return {
      ...item,
      ...(nextStatus !== undefined ? { status: nextStatus } : {}),
      ...(nextNote !== undefined ? { note: nextNote } : {}),
    }
  })
  return { ...backlog, items }
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function safeHref(url: string): string {
  return /^https?:\/\//iu.test(url) ? escapeHtml(url) : '#'
}

const ZERO_BREAKDOWN: UpstreamPerfBreakdownRow = {
  key: '',
  total: 0,
  adopted: 0,
  adapted: 0,
  beaten: 0,
  skipped: 0,
  untried: 0,
}

const REPO_SUMMARY_COLS =
  '<colgroup><col/><col style="width:106px"/><col style="width:106px"/><col style="width:94px"/><col style="width:68px"/><col style="width:80px"/><col style="width:80px"/><col style="width:74px"/><col style="width:62px"/><col style="width:76px"/></colgroup>'
const PR_TABLE_COLS =
  '<colgroup><col style="width:96px"/><col style="width:136px"/><col style="width:192px"/><col/><col style="width:236px"/></colgroup>'

function renderRepoSummaryHtml(
  backlog: UpstreamBacklog,
  byRepo: readonly UpstreamPerfBreakdownRow[],
): string {
  const countsMap = new Map(byRepo.map(r => [r.key, r]))
  const allRepos = [
    ...new Set([...Object.keys(backlog.cursors), ...countsMap.keys()]),
  ].toSorted()
  if (allRepos.length === 0) {
    return ''
  }
  const rows = allRepos
    .map(repo => {
      const c = backlog.cursors[repo]
      const r = countsMap.get(repo) ?? ZERO_BREAKDOWN
      const sub = c?.submodulePath
        ? ` <span class="chip">${escapeHtml(c.submodulePath)}</span>`
        : ''
      const sha = c?.pinnedSha
        ? `<a href="https://github.com/${escapeHtml(repo)}/commit/${escapeHtml(c.pinnedSha)}" target="_blank" rel="noreferrer">${escapeHtml(c.pinnedSha.slice(0, 10))}</a>`
        : 'unpinned'
      const scanned = c ? escapeHtml(c.lastWindowEnd) : '—'
      const latestPr =
        c && c.highWaterPr > 0
          ? `<a href="https://github.com/${escapeHtml(repo)}/pull/${c.highWaterPr}" target="_blank" rel="noreferrer">#${c.highWaterPr}</a>`
          : '—'
      return `<tr data-cursor-repo="${escapeHtml(repo)}"><td class="mono">${escapeHtml(repo)}${sub}</td><td class="mono">${sha}</td><td class="mono">${scanned}</td><td class="mono">${latestPr}</td><td class="mono num">${r.total}</td><td class="mono num">${r.adopted}</td><td class="mono num">${r.adapted}</td><td class="mono num">${r.beaten}</td><td class="mono num">${r.skipped}</td><td class="mono num">${r.untried}</td></tr>`
    })
    .join('\n')
  const head =
    '<tr><th>Repo</th><th>Pinned</th><th>Scanned</th><th>Latest PR</th><th class="num">Total</th><th class="num">Adopted</th><th class="num">Adapted</th><th class="num">Beaten</th><th class="num">N/A</th><th class="num">Untried</th></tr>'
  return `<details id="up-cursors" class="stats-section cursors"><summary>Repo Summary</summary><div class="repos-card"><div class="table-head"><table>${REPO_SUMMARY_COLS}<thead>${head}</thead></table></div><div class="repos-scroll"><table>${REPO_SUMMARY_COLS}<tbody>${rows}</tbody></table></div></div></details>`
}

function renderRepoDropdownHtml(repos: readonly string[]): string {
  return repos.length > 0
    ? `<div id="f-repos" class="repo-dd"><button type="button" id="f-repos-lbl" class="repo-dd-btn" popovertarget="f-repos-menu">All repos</button><div id="f-repos-menu" class="repo-dd-menu" popover="auto" role="group" aria-label="Filter by repository"><div class="repo-dd-top"><input id="f-repos-q" type="search" placeholder="Filter repos..."/><button type="button" id="f-repos-clr" class="repo-clr">Clear</button></div>${repos.map(r => `<label class="repo-opt" data-opt-repo="${escapeHtml(r.toLowerCase())}"><input type="checkbox" value="${escapeHtml(r)}"/><span>${escapeHtml(r)}</span></label>`).join('')}</div></div>`
    : ''
}

function renderUpstreamPageShellHtml(opts: {
  title: string
  subtitle: string
  quickStatsHtml: string
  aboveTableHtml: string
  filtersHtml: string
  tableHeadHtml: string
  rowsHtml: string
  emptyColspan: number
  emptyMessage: string
}): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<meta name="color-scheme" content="dark light"/>
<title>${opts.title}</title>
<style>
  :root{color-scheme:light dark;interpolate-size:allow-keywords;--bg:light-dark(#f6f8fc,#0b1220);--surface:light-dark(#ffffff,#111a2c);--surface2:light-dark(#eef2f9,#17233a);--border:light-dark(#d7dfec,#25334d);--border-hover:#10b981;--mint-bg:light-dark(rgba(16,185,129,.1),rgba(16,185,129,.12));--ring:light-dark(rgba(5,150,105,.22),rgba(110,231,183,.28));--text:light-dark(#0f172a,#e6edf7);--muted:light-dark(#475569,#94a3b8);--accent:light-dark(#059669,#6ee7b7);--shadow:light-dark(rgba(15,23,42,.12),rgba(0,0,0,.38));--chevron:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%2394a3b8' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")}
  :root[data-theme="dark"]{color-scheme:dark}
  :root[data-theme="light"]{color-scheme:light;--chevron:url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='14' height='14' viewBox='0 0 24 24' fill='none' stroke='%23475569' stroke-width='2.25' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")}
  *{box-sizing:border-box}::selection{background:rgba(16,185,129,.28);color:var(--text)}
  html{height:100%;overflow:hidden;background:var(--bg)}
  body{margin:0;width:100%;max-width:1280px;margin-inline:auto;height:100dvh;overflow:hidden;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;padding:24px 32px 20px}
  header{flex-shrink:0;margin:0 0 12px}@media (max-width:1280px){header{padding-left:52px;padding-right:52px}}
  h1{margin:0 0 6px;font-size:22px}h2{margin:20px 0 10px;font-size:15px;color:var(--muted)}h3{margin:0 0 10px;font-size:14px;color:var(--muted)}.sub{margin:0;color:var(--muted);font-size:13px}
  .kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:0}.kpi{background:var(--surface2);border:1px solid var(--border);border-radius:12px;padding:14px 16px}.kpi .num{font-size:26px;font-weight:700}.kpi .lbl{font-size:12px;color:var(--muted);margin-top:4px}
  .stats-section{flex-shrink:0;margin:0 0 12px;background:var(--surface);border:1px solid var(--border);border-radius:12px;padding:12px 16px;transition:border-color .15s}#up-quick[open]{max-height:36vh;overflow-y:auto;scrollbar-width:thin;scrollbar-color:var(--border) var(--surface)}
  .stats-section:hover,.stats-section:has(>summary:focus-visible){border-color:var(--border-hover)}.stats-section:has(>summary:focus-visible){box-shadow:0 0 0 1.5px var(--ring)}
  .stats-section>summary{display:flex;align-items:center;gap:6px;list-style:none;cursor:pointer;user-select:none;font-size:14px;font-weight:600;color:var(--text)}
  .stats-section>summary:hover,.stats-section>summary:focus-visible{outline:none;color:var(--accent)}
  .stats-section>summary::-webkit-details-marker{display:none}
  .stats-section>summary::before{content:"";width:12px;height:12px;flex-shrink:0;background:var(--chevron) no-repeat center/12px 12px;transform:rotate(-90deg);transition:transform .15s}
  .stats-section[open]>summary{margin-bottom:14px}.stats-section[open]>summary::before{transform:rotate(0)}
  .stats-section::details-content{transition:opacity .15s ease-out}@starting-style{.stats-section[open]::details-content{opacity:0}}
  #up-cursors.is-maxed[open]{display:flex;flex-direction:column;flex:1 1 0;min-height:160px}
  #up-cursors.is-maxed[open]::details-content,#up-cursors.is-maxed[open] .repos-card{flex:1 1 0;min-height:0;display:flex;flex-direction:column}
  #up-cursors.is-maxed[open] .repos-scroll{flex:1 1 0;min-height:0}
  .list-section{margin:0;padding:0;overflow:hidden}.list-section>summary{padding:12px 16px}.list-section[open]{display:flex;flex-direction:column;flex:1 1 0;min-height:160px}.list-section[open]>summary{flex-shrink:0;padding:12px 16px;margin:0;border-bottom:1px solid var(--border)}
  .list-section[open]::details-content,.table-card{flex:1 1 0;min-height:0;display:flex;flex-direction:column}
  .stats-table{margin-top:14px;background:var(--surface2)}th.num,td.num{text-align:right;font-variant-numeric:tabular-nums}tbody tr:not(#up-empty):hover{background:var(--mint-bg)}.filters{flex-shrink:0;display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 12px}
  select,input[type="search"]{background-color:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:8px 13px;font-size:13px;font-family:inherit;line-height:1.35;transition:border-color .15s,background-color .15s,box-shadow .15s}
  input::placeholder{color:light-dark(#64748b,#7488a6);opacity:1}
  select{-webkit-appearance:none;appearance:none;padding-right:36px;cursor:pointer;font-weight:500;background-image:var(--chevron);background-repeat:no-repeat;background-position:right 12px center;background-size:14px 14px}
  select:hover,input[type="search"]:hover{border-color:var(--border-hover);background-color:var(--surface2)}select:hover{color:var(--accent)}
  select:focus-visible,input[type="search"]:focus-visible{outline:none;border-color:var(--accent);box-shadow:0 0 0 1.5px var(--ring)}
  @supports (appearance:base-select){select,::picker(select){appearance:base-select}select{align-items:center}select::picker-icon{display:none}::picker(select){margin:6px 0 0;padding:5px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;box-shadow:0 12px 28px var(--shadow);opacity:0;transform:translateY(-4px);transition:opacity .14s ease-out,transform .14s ease-out,display .14s,overlay .14s;transition-behavior:allow-discrete}select:open::picker(select){opacity:1;transform:translateY(0)}@starting-style{select:open::picker(select){opacity:0;transform:translateY(-4px)}}option{padding:7px 10px;border-radius:7px;font-size:12.5px;color:var(--text);cursor:pointer}option:hover,option:focus-visible,option:checked{background:var(--mint-bg);color:var(--accent);outline:none}option:checked{font-weight:600}option::checkmark{color:var(--accent)}}
  #f-q{min-width:260px}
  .repo-dd{position:relative}.repo-dd-btn{anchor-name:--repo-dd;font-family:inherit;background-color:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:8px 36px 8px 13px;font-size:13px;font-weight:500;line-height:1.35;cursor:pointer;user-select:none;background-image:var(--chevron);background-repeat:no-repeat;background-position:right 12px center;background-size:14px 14px;transition:border-color .15s,background-color .15s,color .15s,box-shadow .15s}
  .repo-dd-btn:hover{border-color:var(--border-hover);background-color:var(--surface2);color:var(--accent)}
  .repo-dd:has(:popover-open) .repo-dd-btn,.repo-dd-btn:focus-visible{outline:none;border-color:var(--accent);box-shadow:0 0 0 1.5px var(--ring)}.repo-dd[data-active="true"] .repo-dd-btn{border-color:var(--accent);color:var(--accent)}
  .repo-dd-menu{margin:auto;inset:0;min-width:240px;max-height:260px;overflow-y:auto;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:10px;padding:6px;box-shadow:0 12px 28px var(--shadow);flex-direction:column;gap:2px;opacity:0;transform:translateY(-4px);transition:opacity .14s ease-out,transform .14s ease-out,display .14s,overlay .14s;transition-behavior:allow-discrete}
  .repo-dd-menu:popover-open{display:flex;opacity:1;transform:translateY(0)}
  @starting-style{.repo-dd-menu:popover-open{opacity:0;transform:translateY(-4px)}}
  @supports (anchor-name:--repo-dd){.repo-dd-menu{margin:0;inset:auto;position:fixed;position-anchor:--repo-dd;top:calc(anchor(bottom) + 6px);left:anchor(left);position-try-fallbacks:flip-block,flip-inline}}
  .repo-dd-top{display:flex;gap:6px;padding:2px 2px 6px;border-bottom:1px solid var(--border);margin-bottom:4px}#f-repos-q{flex:1;min-width:130px;padding:5px 9px;font-size:12px}.repo-clr{background:var(--surface2);color:var(--muted);border:1px solid var(--border);border-radius:8px;padding:4px 9px;font-size:11.5px;cursor:pointer}.repo-clr:hover,.repo-clr:focus-visible{outline:none;border-color:var(--border-hover);color:var(--accent);box-shadow:0 0 0 1.5px var(--ring)}
  .repo-opt{display:flex;align-items:center;gap:8px;padding:7px 10px;border-radius:7px;font-size:12.5px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--text);cursor:pointer;user-select:none}
  .repo-opt:hover,.repo-opt:has(input:checked){background:var(--mint-bg);color:var(--accent)}
  .repo-opt input{width:14px;height:14px;margin:0;padding:0;accent-color:var(--accent);cursor:pointer}.repo-opt input:focus-visible{outline:1.5px solid var(--accent);outline-offset:1px}
  .table-card{background:var(--surface);overflow:hidden}
  .repos-card{background:var(--surface2);border:1px solid var(--border);border-radius:12px;overflow:hidden}
  .table-head{flex-shrink:0;overflow-y:hidden;scrollbar-gutter:stable;scrollbar-width:thin;background:var(--surface2);border-bottom:1px solid var(--border)}.table-head th{border-bottom:0}
  .table-card table,.repos-card table{table-layout:fixed;border:0;border-radius:0}.repos-scroll>table{background:var(--surface2)}
  .table-scroll,.repos-scroll{overflow-y:auto;overflow-x:hidden;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:var(--border) transparent}.table-scroll{flex:1 1 0;min-height:0}
  .table-scroll tr:last-child td,.repos-scroll tr:last-child td{border-bottom:0}
  th[data-sort]{padding:0;user-select:none}
  .sort-btn{display:flex;align-items:center;gap:6px;width:100%;padding:11px 14px;border:0;background:transparent;color:inherit;font:inherit;text-transform:inherit;letter-spacing:inherit;text-align:left;cursor:pointer}
  .sort-btn:hover,.sort-btn:focus-visible{color:var(--accent);outline:none}
  th[aria-sort="ascending"] .sort-btn,th[aria-sort="descending"] .sort-btn{color:var(--accent)}
  .sort-ind::after{content:"↕";opacity:.45;font-size:11px}
  th[aria-sort="ascending"] .sort-ind::after{content:"↑";opacity:1}th[aria-sort="descending"] .sort-ind::after{content:"↓";opacity:1}
  table{width:100%;border-collapse:collapse;background:var(--surface);border:1px solid var(--border);border-radius:12px;overflow:hidden}th,td{padding:11px 14px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top;font-size:13px;overflow-wrap:break-word}th{background:var(--surface2);font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted)}
  a{color:var(--accent);text-decoration:none;font-weight:600}a:hover{text-decoration:underline}a:focus-visible{outline:1.5px solid var(--accent);outline-offset:1px;border-radius:3px}
  .why,.note{margin-top:4px;color:var(--muted);font-size:12px}
  .audit-note{margin-top:6px;padding:6px 9px;border-radius:8px;background:var(--surface2);color:var(--text);font-size:12px}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;white-space:nowrap}
  .badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:700}
  .tier-P0{background:rgba(239,68,68,.18);color:light-dark(#dc2626,#f87171)}.tier-P1{background:rgba(245,158,11,.18);color:light-dark(#b45309,#fbbf24)}.tier-P2{background:rgba(56,189,248,.18);color:light-dark(#0284c7,#38bdf8)}.tier-P3{background:rgba(148,163,184,.18);color:var(--muted)}
  .st-untried{background:rgba(56,189,248,.16);color:light-dark(#0284c7,#38bdf8)}.st-adopted,.st-adapted{background:rgba(16,185,129,.18);color:light-dark(#047857,#34d399)}.st-beaten{background:rgba(168,85,247,.2);color:light-dark(#7e22ce,#c084fc)}.st-rejected,.st-not-applicable{background:rgba(148,163,184,.18);color:var(--muted)}
  .chip{display:inline-block;margin:2px 4px 2px 0;padding:2px 7px;border-radius:6px;background:var(--surface2);border:1px solid var(--border);font-size:11px}
  .empty{text-align:center;color:var(--muted);padding:28px}.is-hidden{display:none}
  @media (prefers-reduced-motion:reduce){*,::before,::after,::details-content,::picker(select){transition:none!important;animation:none!important}}
</style>
</head>
<body>
<header>
  <h1>${opts.title}</h1>
  <p class="sub">${opts.subtitle}</p>
</header>
<details id="up-quick" class="stats-section"><summary>Quick Stats</summary>${opts.quickStatsHtml}</details>
<div class="filters">${opts.filtersHtml}</div>
${opts.aboveTableHtml}
<details id="up-list" class="stats-section list-section" open><summary>Pull Requests</summary><div class="table-card"><div class="table-head"><table>${PR_TABLE_COLS}<thead id="up-head"><tr>${opts.tableHeadHtml}</tr></thead></table></div><div class="table-scroll"><table>${PR_TABLE_COLS}<tbody id="up-rows">${opts.rowsHtml}<tr id="up-empty" class="is-hidden"><td colspan="${opts.emptyColspan}" class="empty">${opts.emptyMessage}</td></tr></tbody></table></div></div></details>
<script>
(function(){
  var st=document.getElementById('f-status'),le=document.getElementById('f-lens'),ti=document.getElementById('f-tier'),ca=document.getElementById('f-cat'),q=document.getElementById('f-q'),emp=document.getElementById('up-empty'),curBox=document.getElementById('up-cursors'),upQuick=document.getElementById('up-quick'),upList=document.getElementById('up-list'),rscroll=curBox&&curBox.querySelector?curBox.querySelector('.repos-scroll'):null,rdd=document.getElementById('f-repos'),rlbl=document.getElementById('f-repos-lbl'),rq=document.getElementById('f-repos-q'),rclr=document.getElementById('f-repos-clr'),tbody=document.getElementById('up-rows'),rbs=Array.prototype.slice.call(document.querySelectorAll('#f-repos input[type="checkbox"]')),ropts=Array.prototype.slice.call(document.querySelectorAll('#f-repos .repo-opt')),crows=Array.prototype.slice.call(document.querySelectorAll('#up-cursors tr[data-cursor-repo]')),ths=document.querySelectorAll('#up-head th[data-sort]'),rows=Array.prototype.slice.call(document.querySelectorAll('#up-rows tr[data-status]'));
  var sortKey='rank',sortDir='desc',autoCol=false;
  function syncLayout(fromList){
    if(!curBox||!upList||!rscroll){return;}
    if(!curBox.hasAttribute('open')){curBox.classList.toggle('is-maxed',false);if(autoCol){autoCol=false;upList.setAttribute('open','');}return;}
    var vh=(typeof window!=='undefined'&&window.innerHeight)||800,top=curBox.getBoundingClientRect?curBox.getBoundingClientRect().top:180,chrome=(curBox.offsetHeight||96)-(rscroll.clientHeight||0);
    if(chrome<60){chrome=96;}
    var fits=(vh-top-(chrome+(rscroll.scrollHeight||0))-32)>=230;
    if(!fits){if(fromList&&upList.hasAttribute('open')){curBox.removeAttribute('open');curBox.classList.toggle('is-maxed',false);autoCol=false;return;}curBox.classList.toggle('is-maxed',true);if(upList.hasAttribute('open')){autoCol=true;upList.removeAttribute('open');}}
    else{curBox.classList.toggle('is-maxed',false);if(autoCol){autoCol=false;upList.setAttribute('open','');}}
  }
  function apply(){
    var sv=st.value,lv=le?le.value:'',tv=ti.value,cv=ca.value,qv=(q.value||'').toLowerCase(),rset=null,rcnt=0,rfirst='',shown=0,cshown=0;
    for(var r=0;r<rbs.length;r+=1){if(rbs[r].checked){if(!rset){rset={};rfirst=rbs[r].value;}rset[rbs[r].value]=1;rcnt+=1;}}
    if(rlbl){rlbl.textContent=rcnt===0?'All repos':(rcnt===1?rfirst:(rcnt+' repos'));}
    if(rdd){rdd.setAttribute('data-active',rcnt>0?'true':'false');}
    for(var c=0;c<crows.length;c+=1){
      var cok=!rset||rset[crows[c].getAttribute('data-cursor-repo')]===1;
      crows[c].classList.toggle('is-hidden',!cok);
      if(cok){cshown+=1;}
    }
    if(curBox){curBox.classList.toggle('is-hidden',crows.length>0&&cshown===0);}
    for(var i=0;i<rows.length;i+=1){
      var tr=rows[i];
      var lenses=(tr.getAttribute('data-lens')||'').split(',');
      var ok=(!sv||tr.getAttribute('data-status')===sv)&&(!lv||lenses.indexOf(lv)!==-1)&&(!tv||tr.getAttribute('data-tier')===tv)&&(!rset||rset[tr.getAttribute('data-repo')]===1)&&(!cv||tr.getAttribute('data-cat')===cv)&&(!qv||tr.textContent.toLowerCase().indexOf(qv)!==-1);
      tr.classList.toggle('is-hidden',!ok);
      if(ok){shown+=1;}
    }
    if(emp){emp.classList.toggle('is-hidden',rows.length===0||shown>0);}
    syncLayout(false);
  }
  function cmpRows(a,b){var av,bv,d=0;if(sortKey==='rank'||sortKey==='num'){av=Number(a.getAttribute('data-'+sortKey)||0);bv=Number(b.getAttribute('data-'+sortKey)||0);d=av-bv;}else{av=(a.getAttribute('data-'+sortKey)||'').toLowerCase();bv=(b.getAttribute('data-'+sortKey)||'').toLowerCase();d=av<bv?-1:av>bv?1:0;}if(d!==0){return sortDir==='asc'?d:-d;}var rd=Number(b.getAttribute('data-rank')||0)-Number(a.getAttribute('data-rank')||0);return rd!==0?rd:Number(b.getAttribute('data-num')||0)-Number(a.getAttribute('data-num')||0);}
  function sortBy(th){var key=th.getAttribute('data-sort');if(!key){return;}if(sortKey===key){sortDir=sortDir==='asc'?'desc':'asc';}else{sortKey=key;sortDir=(key==='rank'||key==='num')?'desc':'asc';}for(var i=0;i<ths.length;i+=1){ths[i].setAttribute('aria-sort',ths[i]===th?(sortDir==='asc'?'ascending':'descending'):'none');}rows.sort(cmpRows);for(var j=0;j<rows.length;j+=1){tbody.appendChild(rows[j]);}if(emp){tbody.appendChild(emp);}apply();}
  for(var k=0;k<ths.length;k+=1){
    (function(th){
      var btn=th.querySelector('button');
      if(btn){btn.addEventListener('click',function(){sortBy(th);});}
    })(ths[k]);
  }
  if(rq){rq.addEventListener('input',function(){var f=(rq.value||'').toLowerCase();for(var i=0;i<ropts.length;i+=1){ropts[i].classList.toggle('is-hidden',f!==''&&(ropts[i].getAttribute('data-opt-repo')||'').indexOf(f)===-1);}});}
  if(rclr){rclr.addEventListener('click',function(){for(var i=0;i<rbs.length;i+=1){rbs[i].checked=false;}if(rq){rq.value='';for(var j=0;j<ropts.length;j+=1){ropts[j].classList.remove('is-hidden');}}apply();});}
  st.addEventListener('change',apply);if(le){le.addEventListener('change',apply);}ti.addEventListener('change',apply);for(var m=0;m<rbs.length;m+=1){rbs[m].addEventListener('change',apply);}ca.addEventListener('change',apply);q.addEventListener('input',apply);
  if(curBox){curBox.addEventListener('toggle',function(){syncLayout(false);});}if(upQuick){upQuick.addEventListener('toggle',function(){syncLayout(false);});}if(upList){upList.addEventListener('toggle',function(){syncLayout(true);});}if(typeof window!=='undefined'&&window.addEventListener){window.addEventListener('resize',function(){syncLayout(false);});}
  apply();
})();
</script>
</body>
</html>
`
}

function renderSortableHeadHtml(
  cols: ReadonlyArray<readonly [string, string]>,
): string {
  return cols
    .map(
      ([key, label]) =>
        `<th data-sort="${key}" aria-sort="${key === 'rank' ? 'descending' : 'none'}"><button type="button" class="sort-btn"><span>${label}</span><span class="sort-ind" aria-hidden="true"></span></button></th>`,
    )
    .join('')
}

function renderItemRowAttrs(item: UpstreamBacklogItem): string {
  return `data-repo="${escapeHtml(item.repo)}" data-lens="${escapeHtml(item.lenses.join(','))}" data-status="${escapeHtml(item.status)}" data-tier="${escapeHtml(item.tier)}" data-cat="${escapeHtml(item.category)}" data-rank="${item.rankScore}" data-num="${item.number}"`
}

export function renderUpstreamReportHtml(backlog: UpstreamBacklog): string {
  const untriedCount = backlog.items.filter(i => i.status === 'untried').length
  const highPriorityCount = backlog.items.filter(
    i => i.status === 'untried' && (i.tier === 'P0' || i.tier === 'P1'),
  ).length
  const resolvedCount = backlog.items.filter(
    i =>
      i.status === 'adopted' || i.status === 'adapted' || i.status === 'beaten',
  ).length

  const byRepo = tallyBreakdown(backlog.items, i => i.repo, false)
  const repos = [
    ...new Set([...Object.keys(backlog.cursors), ...byRepo.map(r => r.key)]),
  ].toSorted()
  const categories = [...new Set(backlog.items.map(i => i.category))].toSorted()

  const rowsHtml =
    backlog.items.length > 0
      ? backlog.items
          .map(item => {
            const lensesHtml = item.lenses
              .map(l => `<span class="chip">${escapeHtml(l)}</span>`)
              .join('')
            const noteHtml = item.note
              ? `<div class="note">${escapeHtml(item.note)}</div>`
              : ''
            return `<tr ${renderItemRowAttrs(item)}>
  <td><span class="badge tier-${escapeHtml(item.tier)}">${escapeHtml(item.tier)}</span> <span class="mono">${item.rankScore}</span></td>
  <td><span class="badge st-${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td>
  <td class="mono">${escapeHtml(item.repo)}</td>
  <td><a href="${safeHref(item.url)}" target="_blank" rel="noreferrer">#${item.number} ${escapeHtml(item.title)}</a><div class="why">${escapeHtml(item.why)}</div>${noteHtml}</td>
  <td>${lensesHtml}<span class="chip">${escapeHtml(item.category)}</span></td>
</tr>`
          })
          .join('\n')
      : '<tr><td colspan="5" class="empty">No upstream items tracked yet.</td></tr>'

  const catOpts = categories
    .map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
    .join('')

  return renderUpstreamPageShellHtml({
    title: 'Upstream Watch &amp; Ranked Backlog',
    subtitle:
      'Weekly submodule &amp; upstream tracker across perf, features, and issues',
    quickStatsHtml: `<div class="kpis">
  <div class="kpi"><div class="num">${untriedCount}</div><div class="lbl">Untried Backlog</div></div>
  <div class="kpi"><div class="num">${highPriorityCount}</div><div class="lbl">P0 / P1 Untried</div></div>
  <div class="kpi"><div class="num">${resolvedCount}</div><div class="lbl">Adopted / Adapted / Beaten</div></div>
  <div class="kpi"><div class="num">${backlog.submodules.length}</div><div class="lbl">Submodules</div></div>
</div>`,
    aboveTableHtml: renderRepoSummaryHtml(backlog, byRepo),
    filtersHtml: `
  <select id="f-status"><option value="">All statuses</option><option value="untried">Untried</option><option value="adopted">Adopted</option><option value="adapted">Adapted</option><option value="beaten">Beaten</option><option value="rejected">Rejected</option><option value="not-applicable">Not applicable</option></select>
  <select id="f-lens"><option value="">All lenses</option><option value="perf">Perf</option><option value="features">Features</option><option value="issues">Issues</option></select>
  <select id="f-tier"><option value="">All tiers</option><option value="P0">P0</option><option value="P1">P1</option><option value="P2">P2</option><option value="P3">P3</option></select>
  ${renderRepoDropdownHtml(repos)}
  <select id="f-cat"><option value="">All categories</option>${catOpts}</select>
  <input id="f-q" type="search" placeholder="Filter titles or notes..."/>
`,
    tableHeadHtml: renderSortableHeadHtml([
      ['rank', 'Rank'],
      ['status', 'Status'],
      ['repo', 'Repo'],
      ['num', 'PR &amp; Rationale'],
      ['cat', 'Lenses &amp; Chapter'],
    ]),
    rowsHtml,
    emptyColspan: 5,
    emptyMessage: 'No matching upstream items.',
  })
}

export interface UpstreamPerfBreakdownRow {
  key: string
  total: number
  adopted: number
  adapted: number
  beaten: number
  skipped: number
  untried: number
}

export interface UpstreamPerfAuditSummary {
  perfItems: UpstreamBacklogItem[]
  totalPerf: number
  untriedPerf: UntriedPerfCounts
  statusCounts: Record<UpstreamStatus, number>
  byChapter: UpstreamPerfBreakdownRow[]
  byRepo: UpstreamPerfBreakdownRow[]
}

function tallyBreakdown(
  items: readonly UpstreamBacklogItem[],
  keyFn: (item: UpstreamBacklogItem) => string,
  sortByCount: boolean,
): UpstreamPerfBreakdownRow[] {
  const map = new Map<string, UpstreamPerfBreakdownRow>()
  for (const item of items) {
    const key = keyFn(item)
    const row = map.get(key) ?? {
      key,
      total: 0,
      adopted: 0,
      adapted: 0,
      beaten: 0,
      skipped: 0,
      untried: 0,
    }
    row.total += 1
    if (item.status === 'adopted') {
      row.adopted += 1
    } else if (item.status === 'adapted') {
      row.adapted += 1
    } else if (item.status === 'beaten') {
      row.beaten += 1
    } else if (item.status === 'untried') {
      row.untried += 1
    } else {
      row.skipped += 1
    }
    map.set(key, row)
  }
  return [...map.values()].toSorted((a, b) =>
    sortByCount && b.total !== a.total
      ? b.total - a.total
      : a.key.localeCompare(b.key),
  )
}

export function summarizeUpstreamPerfAudit(
  backlog: UpstreamBacklog,
): UpstreamPerfAuditSummary {
  const perfItems = backlog.items.filter(i => i.lenses.includes('perf'))
  const statusCounts: Record<UpstreamStatus, number> = {
    untried: 0,
    adopted: 0,
    adapted: 0,
    beaten: 0,
    rejected: 0,
    'not-applicable': 0,
  }
  for (const item of perfItems) {
    statusCounts[item.status] += 1
  }
  const untriedPerf = measureUntriedPerfCounts(perfItems)
  return {
    perfItems,
    totalPerf: perfItems.length,
    untriedPerf,
    statusCounts,
    byChapter: tallyBreakdown(perfItems, i => i.category, true),
    byRepo: tallyBreakdown(perfItems, i => i.repo, false),
  }
}

export function renderUpstreamPerfAuditHtml(backlog: UpstreamBacklog): string {
  const summary = summarizeUpstreamPerfAudit(backlog)
  const repos = [
    ...new Set([
      ...Object.keys(backlog.cursors),
      ...summary.byRepo.map(r => r.key),
    ]),
  ].toSorted()
  const categories = [
    ...new Set(summary.perfItems.map(i => i.category)),
  ].toSorted()
  const skippedCount =
    summary.statusCounts['not-applicable'] + summary.statusCounts.rejected
  const rowsHtml =
    summary.perfItems.length > 0
      ? summary.perfItems
          .map(item => {
            const targetChips = item.targets
              .map(t => `<span class="chip">${escapeHtml(t)}</span>`)
              .join('')
            const noteHtml = item.note
              ? `<div class="audit-note"><strong>Audit:</strong> ${escapeHtml(item.note)}</div>`
              : ''
            return `<tr ${renderItemRowAttrs(item)}>
  <td><span class="badge tier-${escapeHtml(item.tier)}">${escapeHtml(item.tier)}</span> <span class="mono">${item.rankScore}</span></td>
  <td><span class="badge st-${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></td>
  <td class="mono">${escapeHtml(item.repo)}</td>
  <td><a href="${safeHref(item.url)}" target="_blank" rel="noreferrer">#${item.number} ${escapeHtml(item.title)}</a><div class="why">${escapeHtml(item.why)}</div>${noteHtml}</td>
  <td><span class="chip">${escapeHtml(item.category)}</span>${targetChips}</td>
</tr>`
          })
          .join('\n')
      : '<tr><td colspan="5" class="empty">No perf items tracked yet.</td></tr>'

  const chapterRows = summary.byChapter
    .map(
      r =>
        `<tr><td class="mono">${escapeHtml(r.key)}</td><td class="mono num">${r.total}</td><td class="mono num">${r.adopted}</td><td class="mono num">${r.adapted}</td><td class="mono num">${r.beaten}</td><td class="mono num">${r.skipped}</td><td class="mono num">${r.untried}</td></tr>`,
    )
    .join('\n')
  const breakdownHtml =
    summary.totalPerf > 0
      ? `<table class="stats-table"><thead><tr><th>Chapter</th><th class="num">Total</th><th class="num">Adopted</th><th class="num">Adapted</th><th class="num">Beaten</th><th class="num">N/A</th><th class="num">Untried</th></tr></thead><tbody>${chapterRows}</tbody></table>`
      : ''

  const catOpts = categories
    .map(c => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`)
    .join('')

  return renderUpstreamPageShellHtml({
    title: 'Upstream Performance Audit',
    subtitle:
      'Code-verified audit of upstream performance PRs, verdicts, rationale, and target subsystems',
    quickStatsHtml: `<div class="kpis">
  <div class="kpi"><div class="num">${summary.totalPerf}</div><div class="lbl">Total</div></div>
  <div class="kpi"><div class="num">${summary.statusCounts.adopted}</div><div class="lbl">Adopted</div></div>
  <div class="kpi"><div class="num">${summary.statusCounts.adapted}</div><div class="lbl">Adapted</div></div>
  <div class="kpi"><div class="num">${summary.statusCounts.beaten}</div><div class="lbl">Beaten</div></div>
  <div class="kpi"><div class="num">${skippedCount}</div><div class="lbl">N/A</div></div>
  <div class="kpi"><div class="num">${summary.untriedPerf.total}</div><div class="lbl">Untried</div></div>
</div>${breakdownHtml}`,
    aboveTableHtml: renderRepoSummaryHtml(backlog, summary.byRepo),
    filtersHtml: `
  <select id="f-status"><option value="">All verdicts</option><option value="untried">Untried</option><option value="adopted">Adopted</option><option value="adapted">Adapted</option><option value="beaten">Beaten</option><option value="not-applicable">Not applicable</option><option value="rejected">Rejected</option></select>
  <select id="f-tier"><option value="">All tiers</option><option value="P0">P0</option><option value="P1">P1</option><option value="P2">P2</option><option value="P3">P3</option></select>
  ${renderRepoDropdownHtml(repos)}
  <select id="f-cat"><option value="">All chapters</option>${catOpts}</select>
  <input id="f-q" type="search" placeholder="Filter PRs, targets, or audit notes..."/>
`,
    tableHeadHtml: renderSortableHeadHtml([
      ['rank', 'Rank'],
      ['status', 'Verdict'],
      ['repo', 'Repo'],
      ['num', 'PR, Rationale &amp; Audit Note'],
      ['cat', 'Chapter &amp; Targets'],
    ]),
    rowsHtml,
    emptyColspan: 5,
    emptyMessage: 'No matching perf audit items.',
  })
}

function validateBacklogItemFields(
  item: UpstreamBacklogItem,
  errors: string[],
): void {
  const expectedId = `${item.repo}#${item.number}`
  if (item.id !== expectedId) {
    errors.push(`Mismatched id "${item.id}" (expected "${expectedId}")`)
  }
  if (!/^https?:\/\//iu.test(item.url ?? '')) {
    errors.push(`Invalid url "${String(item.url)}" on ${item.id}`)
  }
  if (!item.title?.trim()) {
    errors.push(`Empty title on ${item.id}`)
  }
  if (!item.lenses || item.lenses.length === 0) {
    errors.push(`Empty lenses on ${item.id}`)
  }
  if (
    !Number.isFinite(item.rankScore) ||
    item.rankScore < 0 ||
    item.rankScore > 100
  ) {
    errors.push(
      `Out-of-range rankScore ${String(item.rankScore)} on ${item.id}`,
    )
  } else if (item.tier !== scoreToTier(item.rankScore)) {
    errors.push(
      `Tier "${item.tier}" does not match rankScore ${item.rankScore} on ${item.id}`,
    )
  }
}

function validateBacklogItem(
  item: UpstreamBacklogItem,
  seenIds: Set<string>,
  prevScore: number,
  errors: string[],
  statusCounts: Record<string, number>,
): boolean {
  if (seenIds.has(item.id)) {
    errors.push(`Duplicate backlog item id: ${item.id}`)
  }
  seenIds.add(item.id)
  validateBacklogItemFields(item, errors)
  if (!VALID_STATUSES.has(item.status)) {
    errors.push(`Invalid status "${item.status}" on ${item.id}`)
  } else {
    statusCounts[item.status] = (statusCounts[item.status] ?? 0) + 1
  }
  if (!VALID_TIERS.has(item.tier)) {
    errors.push(`Invalid tier "${item.tier}" on ${item.id}`)
  }
  for (const lens of item.lenses ?? []) {
    if (!VALID_LENSES.has(lens)) {
      errors.push(`Invalid lens "${lens}" on ${item.id}`)
    }
  }
  if (item.rankScore > prevScore) {
    errors.push(`Backlog items not sorted by rankScore desc at ${item.id}`)
  }
  return item.status === 'untried' && (item.tier === 'P0' || item.tier === 'P1')
}

export function measureUntriedPerfCounts(
  items: readonly UpstreamBacklogItem[],
): UntriedPerfCounts {
  let p0 = 0
  let p1 = 0
  let p2 = 0
  let total = 0
  for (const item of items) {
    if (item.status !== 'untried' || !item.lenses.includes('perf')) {
      continue
    }
    total += 1
    if (item.tier === 'P0') {
      p0 += 1
    } else if (item.tier === 'P1') {
      p1 += 1
    } else if (item.tier === 'P2') {
      p2 += 1
    }
  }
  return { p0, p1, p2, total }
}

function readUpstreamBudget(
  budgetAbs: string,
  errors: string[],
): UpstreamBudget | null {
  if (!existsSync(budgetAbs)) {
    return null
  }
  const raw = JSON.parse(
    readFileSync(budgetAbs, 'utf8'),
  ) as Partial<UpstreamBudget>
  const keys = [
    'maxUntriedPerfP0',
    'maxUntriedPerfP1',
    'maxUntriedPerfP2',
    'maxUntriedPerfTotal',
  ] as const
  if (
    raw.schemaVersion !== 1 ||
    keys.some(
      k =>
        typeof raw[k] !== 'number' || !Number.isInteger(raw[k]) || raw[k]! < 0,
    )
  ) {
    errors.push(`Invalid upstream budget schema at ${budgetAbs}`)
    return null
  }
  return raw as UpstreamBudget
}

function checkUntriedPerfBudget(
  untriedPerf: UntriedPerfCounts,
  budget: UpstreamBudget | null,
  errors: string[],
): boolean {
  if (!budget) {
    return false
  }
  const checks: ReadonlyArray<[number, number, string]> = [
    [untriedPerf.p0, budget.maxUntriedPerfP0, 'Untried P0 perf'],
    [untriedPerf.p1, budget.maxUntriedPerfP1, 'Untried P1 perf'],
    [untriedPerf.p2, budget.maxUntriedPerfP2, 'Untried P2 perf'],
    [untriedPerf.total, budget.maxUntriedPerfTotal, 'Untried perf total'],
  ]
  for (const [actual, max, label] of checks) {
    if (actual > max) {
      errors.push(`${label} (${actual}) exceeds budget (${max})`)
    }
  }
  return errors.length === 0 && checks.some(([actual, max]) => actual < max)
}

export function validateUpstreamBacklog(rootDir: string): {
  ok: boolean
  errors: string[]
  itemCount: number
  statusCounts: Record<string, number>
  highPriorityUntried: number
  untriedPerf: UntriedPerfCounts
  budget: UpstreamBudget | null
  canRatchet: boolean
} {
  const cfg = loadUpstreamConfig(rootDir)
  const budgetAbs = path.resolve(
    rootDir,
    cfg.budgetPath ?? 'data/upstream/budget.json',
  )
  const statusCounts: Record<string, number> = {}
  const zeroPerf: UntriedPerfCounts = { p0: 0, p1: 0, p2: 0, total: 0 }
  const backlog = loadUpstreamBacklog(rootDir, cfg.backlogPath)
  if (!backlog) {
    return {
      ok: false,
      errors: [`Missing upstream backlog at ${cfg.backlogPath}`],
      itemCount: 0,
      statusCounts,
      highPriorityUntried: 0,
      untriedPerf: zeroPerf,
      budget: null,
      canRatchet: false,
    }
  }
  const errors: string[] = []
  if (backlog.schemaVersion !== 1) {
    errors.push(`Invalid schemaVersion: ${String(backlog.schemaVersion)}`)
  }
  const seenIds = new Set<string>()
  let prevScore = Number.POSITIVE_INFINITY
  let highPriorityUntried = 0
  for (const item of backlog.items ?? []) {
    if (validateBacklogItem(item, seenIds, prevScore, errors, statusCounts)) {
      highPriorityUntried += 1
    }
    prevScore = item.rankScore
  }
  const untriedPerf = measureUntriedPerfCounts(backlog.items ?? [])
  const budget = readUpstreamBudget(budgetAbs, errors)
  const canRatchet = checkUntriedPerfBudget(untriedPerf, budget, errors)
  return {
    ok: errors.length === 0,
    errors,
    itemCount: backlog.items?.length ?? 0,
    statusCounts,
    highPriorityUntried,
    untriedPerf,
    budget,
    canRatchet,
  }
}

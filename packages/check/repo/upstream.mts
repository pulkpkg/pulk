#!/usr/bin/env node
// max-file-lines: repo-upstream: weekly upstream watch scanner, classifier, floor ratchet CLI, and report runner.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import {
  VALID_STATUSES,
  applyCurations,
  loadUpstreamConfig,
  mergeBacklog,
  parseGitmodules,
  renderUpstreamPerfAuditHtml,
  renderUpstreamReportHtml,
  scoreToTier,
  validateUpstreamBacklog,
  type DateWindow,
  type ExecGhFn,
  type RawUpstreamPr,
  type SubmodulePin,
  type UpstreamBacklog,
  type UpstreamBacklogItem,
  type UpstreamBudget,
  type UpstreamConfig,
  type UpstreamLens,
  type UpstreamRepoCursor,
  type UpstreamRoutingRule,
  type UpstreamSourceConfig,
  type UpstreamStatus,
} from './backlog.mts'
import { spawnSync } from 'node:child_process'
import { loadUpstreamBacklog, saveUpstreamBacklog } from './upstream-store.mts'

export {
  VALID_TIERS,
  applyCurations,
  escapeHtml,
  extractGithubRepo,
  loadUpstreamConfig,
  measureUntriedPerfCounts,
  mergeBacklog,
  parseGitmodules,
  renderUpstreamPerfAuditHtml,
  renderUpstreamReportHtml,
  safeHref,
  scoreToTier,
  summarizeUpstreamPerfAudit,
  validateUpstreamBacklog,
} from './backlog.mts'
export type {
  UpstreamPerfAuditSummary,
  UpstreamPerfBreakdownRow,
} from './backlog.mts'
export type {
  DateWindow,
  ExecGhFn,
  RawUpstreamPr,
  SubmodulePin,
  UntriedPerfCounts,
  UpstreamBacklog,
  UpstreamBacklogItem,
  UpstreamBudget,
  UpstreamConfig,
  UpstreamLens,
  UpstreamRepoCursor,
  UpstreamRoutingRule,
  UpstreamSourceConfig,
  UpstreamStatus,
  UpstreamTier,
} from './backlog.mts'

const PERF_TITLE_RE =
  /\b(?:perf|performance|optimi[sz]\w*|faster|speedup|simd|lut|branchless|zero[- ]copy|arena|alloc\w*|inline\w*|cache\w*|soa|fast[- ]path|throughput|latency|\d+(?:\.\d+)?%\s*(?:faster|speedup|reduction|less))\b/iu

const CONVENTIONAL_FEAT_RE = /^feat(?:\([^)]+\))?:/iu
const CONVENTIONAL_FIX_RE = /^fix(?:\([^)]+\))?:/iu
const MEASURED_GAIN_RE = /\b\d+(?:\.\d+)?(?:%|x)\b/iu
const CONVENTIONAL_TEST_RE = /^test(?:\([^)]+\))?:/iu
const CONFORMANCE_ISSUE_RE = /\b(?:test262|conformance)\b/iu

const DEFAULT_NOISE_RE =
  /\b(?:linter|oxlint|mini?fi+er\w*|mangle|formatter\w*|bundler|rolldown|css|docs|ci|chore\(deps\)|renovate|website|benchmark\w*|testsuite|gungraun|skills?)\b/iu

const DEFAULT_SCOPE_RE =
  /\b(?:lexer|lex|token|parser|parse|ast|arena|span|codegen|emit|printer|napi|wasm|wasi|simd|utf-?8|utf-?16|estree|comment|jsdoc|isolated[_-]declarations)\b/iu

const NON_PARSER_CONV_TYPE_RE = /^(?:ci|docs|chore|style)$/iu

const NON_PARSER_CONV_SCOPE_RE =
  /(?:^|[\s,/_-])(?:mini?fi+er\w*|mangle\w*|linter\w*|oxlint\w*|formatter\w*|prettier\w*|rolldown\w*|bundler\w*|css\w*|html\w*|toml\w*|yaml\w*|markdown\w*|mdx\w*|jsonc?\w*|graphql\w*|markup\w*|react[_-]compiler|transforms?\w*|semantic\w*|traverse\w*|preset[_-]env|renamer|compat|plugin(?:\/|_)\w*|tasks|website|cli\/fmt|benchmark\w*|testsuite\w*|diagnostics\w*|ecmascript|lsp|skills?\w*|es\/optimization\w*)\b/iu

const CORE_JS_TS_SCOPE_RE =
  /\b(?:parser|lexer|ast|codegen|ecma|napi|wasm|bridge|decoder|allocator|syntax|isolated[_-]declarations)\b/iu

const STRICT_OTHER_LANG_SUBJECT_RE =
  /\b(?:CSS|TOML|YAML|Markdown|MDX|GraphQL|markup)\b/u

const OTHER_LANG_SUBJECT_RE =
  /\b(?:CSS|HTML|TOML|YAML|Markdown|MDX|JSONC|JSON|GraphQL|markup)\b/u
const JS_TS_SUBJECT_RE =
  /\b(?:JS|JSX|TS|TSX|JavaScript|TypeScript|ESTree|ECMAScript)\b/iu
const STRICT_PERF_TITLE_RE =
  /\b(?:perf|performance|optimi[sz]\w*|faster|speedup|throughput|latency|\d+(?:\.\d+)?%\s*(?:faster|speedup|reduction|less))\b/iu

export function buildDateWindows(
  sinceDate: string,
  untilDate: string,
  windowDays = 30,
): DateWindow[] {
  const startMs = Date.parse(`${sinceDate}T00:00:00Z`)
  const endMs = Date.parse(`${untilDate}T00:00:00Z`)
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs > endMs) {
    throw new Error(`Invalid date window: ${sinceDate}..${untilDate}`)
  }
  const stepMs = Math.max(1, windowDays) * 24 * 60 * 60 * 1000
  const windows: DateWindow[] = []
  let cur = startMs
  while (cur <= endMs) {
    const winEnd = Math.min(endMs, cur + stepMs - 24 * 60 * 60 * 1000)
    windows.push({
      start: new Date(cur).toISOString().slice(0, 10),
      end: new Date(winEnd).toISOString().slice(0, 10),
    })
    cur = winEnd + 24 * 60 * 60 * 1000
  }
  return windows
}

export function shiftIsoDate(dateStr: string, deltaDays: number): string {
  const ms = Date.parse(`${dateStr}T00:00:00Z`)
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ISO date: ${dateStr}`)
  }
  return new Date(ms + deltaDays * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10)
}

export function buildLensSearchQuery(
  lens: UpstreamLens,
  state: 'merged' | 'open',
  window: DateWindow,
): string {
  const dateFilter =
    state === 'merged'
      ? `merged:${window.start}..${window.end}`
      : `updated:>=${window.start}`
  if (lens === 'perf') {
    return `${dateFilter} (perf OR performance OR optimize OR faster OR speedup OR simd OR alloc OR arena OR inline OR cache OR "zero-copy")`
  }
  if (lens === 'features') {
    return `${dateFilter} (feat OR feature OR support OR syntax OR es2025 OR es2026 OR codegen OR typescript OR jsx)`
  }
  return `${dateFilter} (fix OR bug OR crash OR panic OR asi OR precedence OR span OR utf16 OR utf8 OR test262 OR conformance OR estree)`
}

function parseConventionalTitle(title: string): {
  convType: string
  convScope: string
  convSubject: string
} {
  const conv = /^([a-z]+)(?:\(([^)]+)\))?!?:\s*(.*)$/iu.exec(title.trim())
  return {
    convType: conv?.[1]?.toLowerCase() ?? '',
    convScope: conv?.[2] ?? '',
    convSubject: conv?.[3] ?? title,
  }
}

function isNonParserNoise(
  convType: string,
  convScope: string,
  convSubject: string,
): boolean {
  if (convType && NON_PARSER_CONV_TYPE_RE.test(convType)) {
    return true
  }
  if (convScope && NON_PARSER_CONV_SCOPE_RE.test(convScope)) {
    return true
  }
  const otherLangRe =
    convScope && CORE_JS_TS_SCOPE_RE.test(convScope)
      ? STRICT_OTHER_LANG_SUBJECT_RE
      : OTHER_LANG_SUBJECT_RE
  return otherLangRe.test(convSubject) && !JS_TS_SUBJECT_RE.test(convSubject)
}

function detectLenses(
  pr: RawUpstreamPr,
  convType: string,
  text: string,
  inCoreScope: boolean,
  hasPerfLabel: boolean,
): UpstreamLens[] {
  const lenses: UpstreamLens[] = []
  const isPerfTitle = convType
    ? convType === 'perf' || hasPerfLabel || STRICT_PERF_TITLE_RE.test(pr.title)
    : hasPerfLabel || PERF_TITLE_RE.test(text)
  if (isPerfTitle) {
    lenses.push('perf')
  }
  if (
    inCoreScope &&
    (CONVENTIONAL_FEAT_RE.test(pr.title) ||
      pr.labels.some(l => /feat|enhancement/iu.test(l)))
  ) {
    lenses.push('features')
  }
  if (
    inCoreScope &&
    (CONVENTIONAL_FIX_RE.test(pr.title) ||
      pr.labels.some(l => /bug|fix/iu.test(l)) ||
      (CONVENTIONAL_TEST_RE.test(pr.title) && CONFORMANCE_ISSUE_RE.test(text)))
  ) {
    lenses.push('issues')
  }
  return lenses
}

function matchRoutingRule(
  routing: readonly UpstreamRoutingRule[],
  convScope: string,
  text: string,
): UpstreamRoutingRule | undefined {
  if (convScope) {
    for (const rule of routing) {
      if (new RegExp(rule.pattern, 'iu').test(convScope)) {
        return rule
      }
    }
  }
  for (const rule of routing) {
    if (new RegExp(rule.pattern, 'iu').test(text)) {
      return rule
    }
  }
  return undefined
}

function computeRankScore(
  pr: RawUpstreamPr,
  isPerfConv: boolean,
  lenses: readonly UpstreamLens[],
  hasPerfLabel: boolean,
  inCoreScope: boolean,
  isNoise: boolean,
  convScope: string,
  matchedRule: UpstreamRoutingRule | undefined,
): number {
  let score = 25
  score += isPerfConv ? 25 : lenses.includes('perf') ? 15 : 0
  score += hasPerfLabel ? 8 : 0
  score += inCoreScope ? 12 : 0
  score += MEASURED_GAIN_RE.test(pr.title) ? 14 : 0
  score += pr.state === 'MERGED' ? 8 : 2
  score += matchedRule?.weight ?? 0
  score -= convScope.startsWith('packages/') ? 8 : 0
  score -= isNoise ? 15 : 0
  return Math.max(0, Math.min(100, score))
}

export function classifyUpstreamItem(
  pr: RawUpstreamPr,
  source: UpstreamSourceConfig,
  routing: readonly UpstreamRoutingRule[],
): UpstreamBacklogItem | null {
  const { convType, convScope, convSubject } = parseConventionalTitle(pr.title)
  if (isNonParserNoise(convType, convScope, convSubject)) {
    return null
  }

  const text = `${pr.title} ${pr.labels.join(' ')}`
  const scopeRe = source.scopePattern
    ? new RegExp(source.scopePattern, 'iu')
    : DEFAULT_SCOPE_RE
  const noiseRe = source.noisePattern
    ? new RegExp(source.noisePattern, 'iu')
    : DEFAULT_NOISE_RE

  const inCoreScope = scopeRe.test(text)
  const isNoise = noiseRe.test(text)
  if (isNoise && !inCoreScope) {
    return null
  }

  const hasPerfLabel = pr.labels.some(l => /perf|performance/iu.test(l))
  const lenses = detectLenses(pr, convType, text, inCoreScope, hasPerfLabel)
  if (lenses.length === 0) {
    return null
  }

  const matchedRule = matchRoutingRule(routing, convScope, text)
  const subsystem = matchedRule?.subsystem ?? 'parser core'
  const rankScore = computeRankScore(
    pr,
    convType === 'perf',
    lenses,
    hasPerfLabel,
    inCoreScope,
    isNoise,
    convScope,
    matchedRule,
  )

  return {
    id: `${pr.repo}#${pr.number}`,
    repo: pr.repo,
    number: pr.number,
    title: pr.title,
    url: pr.url,
    state: pr.state,
    mergedAt: pr.mergedAt,
    updatedAt: pr.updatedAt,
    labels: [...pr.labels],
    author: pr.author,
    lenses,
    category: matchedRule?.category ?? 'parse-complexity',
    subsystem,
    targets: [...(matchedRule?.targets ?? ['parser'])],
    canonMatrices: [...(matchedRule?.canonMatrices ?? [])],
    rankScore,
    tier: scoreToTier(rankScore),
    status: 'untried',
    note: '',
    why: `${lenses.join('/')} change in ${subsystem}`,
  }
}

export function defaultExecGh(
  args: string[],
  runner: typeof spawnSync = spawnSync,
): string {
  const res = runner('gh', args, { encoding: 'utf8' })
  if (res.error) {
    throw res.error
  }
  if (res.status !== 0) {
    throw new Error(
      `gh ${args.join(' ')} failed: ${String(res.stderr ?? '').trim()}`,
    )
  }
  return String(res.stdout ?? '')
}

interface RawGhRow {
  number: number
  title: string
  url: string
  state: 'MERGED' | 'OPEN'
  mergedAt?: string | null
  updatedAt: string
  createdAt: string
  labels?: Array<{ name: string }>
  author?: { login?: string } | null
}

export function fetchSourcePrs(
  source: UpstreamSourceConfig,
  sinceDate: string,
  untilDate: string,
  limit = 100,
  execGh: ExecGhFn = defaultExecGh,
): RawUpstreamPr[] {
  const lenses = source.lenses ?? ['perf', 'features', 'issues']
  const windows = buildDateWindows(sinceDate, untilDate, 30)
  const seen = new Map<string, RawUpstreamPr>()

  const pushRows = (rawJson: string) => {
    const rows = JSON.parse(rawJson) as RawGhRow[]
    for (const row of rows) {
      const key = `${source.repo}#${row.number}`
      if (!seen.has(key)) {
        seen.set(key, {
          repo: source.repo,
          number: row.number,
          title: row.title,
          url: row.url,
          state: row.state,
          mergedAt: row.mergedAt ?? null,
          updatedAt: row.updatedAt,
          createdAt: row.createdAt,
          labels: (row.labels ?? []).map(l => l.name),
          author: row.author?.login ?? 'unknown',
        })
      }
    }
  }

  for (const lens of lenses) {
    for (const win of windows) {
      pushRows(
        execGh([
          'pr',
          'list',
          '--repo',
          source.repo,
          '--state',
          'merged',
          '--search',
          buildLensSearchQuery(lens, 'merged', win),
          '--limit',
          String(limit),
          '--json',
          'number,title,url,state,mergedAt,updatedAt,createdAt,labels,author',
        ]),
      )
    }
    pushRows(
      execGh([
        'pr',
        'list',
        '--repo',
        source.repo,
        '--state',
        'open',
        '--search',
        buildLensSearchQuery(lens, 'open', {
          start: sinceDate,
          end: untilDate,
        }),
        '--limit',
        String(limit),
        '--json',
        'number,title,url,state,mergedAt,updatedAt,createdAt,labels,author',
      ]),
    )
  }

  return [...seen.values()]
}

interface WatchOptions {
  json: boolean
  reclassify: boolean
  sinceOverride: string | null
  inputPath: string | null
  curateOnly: boolean
  limit: number
  statusUpdates: Map<string, UpstreamStatus>
  noteUpdates: Map<string, string>
}

function loadCurationFile(
  filePath: string,
  statusUpdates: Map<string, UpstreamStatus>,
  noteUpdates: Map<string, string>,
): void {
  const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<
    string,
    { status?: string; note?: string }
  >
  for (const [id, entry] of Object.entries(parsed)) {
    if (entry.status !== undefined) {
      if (!VALID_STATUSES.has(entry.status)) {
        throw new Error(`Invalid status "${entry.status}" for ${id}`)
      }
      statusUpdates.set(id, entry.status as UpstreamStatus)
    }
    if (entry.note !== undefined) {
      noteUpdates.set(id, entry.note)
    }
  }
}

function applyWatchOption(
  arg: string,
  rootDir: string,
  opts: WatchOptions,
): void {
  if (arg === '--json') {
    opts.json = true
    return
  }
  if (arg === '--reclassify') {
    opts.reclassify = true
    return
  }
  if (arg.startsWith('--since=')) {
    opts.sinceOverride = arg.slice('--since='.length)
    return
  }
  if (arg.startsWith('--input=')) {
    opts.inputPath = path.resolve(rootDir, arg.slice('--input='.length))
    return
  }
  if (arg.startsWith('--curate-file=')) {
    loadCurationFile(
      path.resolve(rootDir, arg.slice('--curate-file='.length)),
      opts.statusUpdates,
      opts.noteUpdates,
    )
    opts.curateOnly = true
    return
  }
  if (arg.startsWith('--limit=')) {
    const n = Number(arg.slice('--limit='.length))
    if (!Number.isFinite(n) || n <= 0) {
      throw new Error(`Invalid --limit value: ${arg}`)
    }
    opts.limit = Math.floor(n)
    return
  }
  if (arg.startsWith('--set-status=')) {
    const raw = arg.slice('--set-status='.length)
    const sep = raw.lastIndexOf(':')
    if (sep <= 0) {
      throw new Error(`Invalid --set-status value: ${arg}`)
    }
    const st = raw.slice(sep + 1)
    if (!VALID_STATUSES.has(st)) {
      throw new Error(`Invalid status "${st}" in ${arg}`)
    }
    opts.statusUpdates.set(raw.slice(0, sep), st as UpstreamStatus)
    opts.curateOnly = true
    return
  }
  if (arg.startsWith('--set-note=')) {
    const raw = arg.slice('--set-note='.length)
    const sep = raw.indexOf(':')
    if (sep <= 0) {
      throw new Error(`Invalid --set-note value: ${arg}`)
    }
    opts.noteUpdates.set(raw.slice(0, sep), raw.slice(sep + 1))
    opts.curateOnly = true
    return
  }
  throw new Error(`Unknown upstream:watch option: ${arg}`)
}

function parseWatchOptions(
  rootDir: string,
  args: readonly string[],
): WatchOptions {
  const opts: WatchOptions = {
    json: false,
    reclassify: false,
    sinceOverride: null,
    inputPath: null,
    curateOnly: false,
    limit: 100,
    statusUpdates: new Map(),
    noteUpdates: new Map(),
  }
  for (const arg of args) {
    applyWatchOption(arg, rootDir, opts)
  }
  return opts
}

function reclassifyBacklog(
  existing: UpstreamBacklog | null,
  cfg: UpstreamConfig,
  submodules: readonly SubmodulePin[],
  cursors: Record<string, UpstreamRepoCursor>,
): UpstreamBacklog {
  const scanned: UpstreamBacklogItem[] = []
  const prevStatus = new Map<string, UpstreamStatus>()
  const prevNote = new Map<string, string>()
  const hasConfiguredSources = cfg.sources.length > 0
  const activeCursors: Record<string, UpstreamRepoCursor> = hasConfiguredSources
    ? Object.fromEntries(
        Object.entries(cursors).filter(([repo]) => cfg.sources.some(s => s.repo === repo)),
      )
    : cursors
  for (const prev of existing?.items ?? []) {
    const configured = cfg.sources.find(s => s.repo === prev.repo)
    if (!configured && hasConfiguredSources) {
      continue
    }
    const source = configured ?? {
      key: prev.repo,
      repo: prev.repo,
    }
    const classified = classifyUpstreamItem(
      {
        repo: prev.repo,
        number: prev.number,
        title: prev.title,
        url: prev.url,
        state: prev.state,
        mergedAt: prev.mergedAt,
        updatedAt: prev.updatedAt,
        createdAt: prev.updatedAt,
        labels: prev.labels,
        author: prev.author,
      },
      source,
      cfg.routing,
    )
    if (classified) {
      scanned.push(classified)
      prevStatus.set(classified.id, prev.status)
      if (prev.note) {
        prevNote.set(classified.id, prev.note)
      }
    }
  }
  const merged = mergeBacklog(null, scanned, submodules, activeCursors)
  return applyCurations(merged, prevStatus, prevNote)
}

function scanFromInput(
  inputPath: string,
  cfg: UpstreamConfig,
): UpstreamBacklogItem[] {
  const fixtureRows = JSON.parse(
    readFileSync(inputPath, 'utf8'),
  ) as RawUpstreamPr[]
  const scanned: UpstreamBacklogItem[] = []
  for (const row of fixtureRows) {
    const source = cfg.sources.find(s => s.repo === row.repo) ?? {
      key: row.repo,
      repo: row.repo,
    }
    const classified = classifyUpstreamItem(row, source, cfg.routing)
    if (classified) {
      scanned.push(classified)
    }
  }
  return scanned
}

function resolveSinceDate(
  source: UpstreamSourceConfig,
  prevCursor: UpstreamRepoCursor | undefined,
  opts: WatchOptions,
  cfg: UpstreamConfig,
  untilDate: string,
): string {
  if (opts.sinceOverride) {
    return opts.sinceOverride
  }
  if (prevCursor?.lastWindowEnd) {
    return shiftIsoDate(prevCursor.lastWindowEnd, -2)
  }
  return source.defaultSince ?? shiftIsoDate(untilDate, -cfg.defaultWindowDays)
}

function scanSingleSource(
  source: UpstreamSourceConfig,
  cfg: UpstreamConfig,
  submodules: readonly SubmodulePin[],
  cursors: Record<string, UpstreamRepoCursor>,
  opts: WatchOptions,
  untilDate: string,
  execGh?: ExecGhFn,
): UpstreamBacklogItem[] {
  const prevCursor = cursors[source.repo]
  const sinceDate = resolveSinceDate(source, prevCursor, opts, cfg, untilDate)
  const rawPrs = fetchSourcePrs(
    source,
    sinceDate,
    untilDate,
    opts.limit,
    execGh,
  )
  const scanned: UpstreamBacklogItem[] = []
  let highWater = prevCursor?.highWaterPr ?? 0
  for (const pr of rawPrs) {
    if (pr.number > highWater) {
      highWater = pr.number
    }
    const classified = classifyUpstreamItem(pr, source, cfg.routing)
    if (classified) {
      scanned.push(classified)
    }
  }
  const pin = submodules.find(s => s.repo === source.repo)
  cursors[source.repo] = {
    repo: source.repo,
    submodulePath: source.submodulePath ?? pin?.path ?? null,
    pinnedSha: pin?.pinnedSha ?? prevCursor?.pinnedSha ?? null,
    lastWindowEnd: untilDate,
    highWaterPr: highWater,
  }
  return scanned
}

function scanFromGithub(
  cfg: UpstreamConfig,
  submodules: readonly SubmodulePin[],
  cursors: Record<string, UpstreamRepoCursor>,
  opts: WatchOptions,
  untilDate: string,
  execGh?: ExecGhFn,
): UpstreamBacklogItem[] {
  const scanned: UpstreamBacklogItem[] = []
  for (const source of cfg.sources) {
    scanned.push(
      ...scanSingleSource(
        source,
        cfg,
        submodules,
        cursors,
        opts,
        untilDate,
        execGh,
      ),
    )
  }
  return scanned
}

function buildNextBacklog(
  existing: UpstreamBacklog | null,
  cfg: UpstreamConfig,
  submodules: readonly SubmodulePin[],
  cursors: Record<string, UpstreamRepoCursor>,
  opts: WatchOptions,
  untilDate: string,
  execGh?: ExecGhFn,
): UpstreamBacklog {
  let next: UpstreamBacklog
  if (opts.reclassify) {
    next = reclassifyBacklog(existing, cfg, submodules, cursors)
  } else if (opts.curateOnly && !opts.inputPath && !opts.sinceOverride) {
    next = mergeBacklog(existing, [], submodules, cursors)
  } else {
    const scanned = opts.inputPath
      ? scanFromInput(opts.inputPath, cfg)
      : scanFromGithub(cfg, submodules, cursors, opts, untilDate, execGh)
    next = mergeBacklog(existing, scanned, submodules, cursors)
  }
  if (opts.statusUpdates.size > 0 || opts.noteUpdates.size > 0) {
    return applyCurations(next, opts.statusUpdates, opts.noteUpdates)
  }
  return next
}

export function runUpstreamWatch(
  rootDir: string,
  args: readonly string[] = [],
  deps: { now?: Date; execGh?: ExecGhFn } = {},
): number {
  const now = deps.now ?? new Date()
  const cfg = loadUpstreamConfig(rootDir)
  const opts = parseWatchOptions(rootDir, args)
  const reportAbs = path.resolve(rootDir, cfg.reportPath)

  const existing: UpstreamBacklog | null = loadUpstreamBacklog(
    rootDir,
    cfg.backlogPath,
  )
  const submodules = parseGitmodules(rootDir, true)
  const untilDate = now.toISOString().slice(0, 10)
  const cursors: Record<string, UpstreamRepoCursor> = {
    ...(existing?.cursors ?? {}),
  }

  const nextBacklog = buildNextBacklog(
    existing,
    cfg,
    submodules,
    cursors,
    opts,
    untilDate,
    deps.execGh,
  )

  saveUpstreamBacklog(rootDir, nextBacklog, cfg.backlogPath)
  mkdirSync(path.dirname(reportAbs), { recursive: true })
  writeFileSync(reportAbs, renderUpstreamReportHtml(nextBacklog), 'utf8')
  const perfReportRel = cfg.perfReportPath ?? '.pulk/reports/upstream/perf.html'
  const perfReportAbs = path.resolve(rootDir, perfReportRel)
  mkdirSync(path.dirname(perfReportAbs), { recursive: true })
  writeFileSync(perfReportAbs, renderUpstreamPerfAuditHtml(nextBacklog), 'utf8')

  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, task: 'upstream:watch', reclassify: opts.reclassify, totalItems: nextBacklog.items.length, backlogPath: cfg.backlogPath, reportPath: cfg.reportPath }, null, 2)}\n`,
    )
  } else {
    const mode = opts.reclassify ? 'reclassify' : 'watch'
    process.stdout.write(
      `Upstream ${mode} complete: ${nextBacklog.items.length} item(s) in ${cfg.backlogPath} -> ${cfg.reportPath}\n`,
    )
  }
  return 0
}

export function runUpstreamCheck(
  rootDir: string,
  args: readonly string[] = [],
): number {
  const json = args.includes('--json')
  const ratchet = args.includes('--ratchet')
  const res = validateUpstreamBacklog(rootDir)
  if (!res.ok) {
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: false, task: 'upstream:check', ...res }, null, 2)}\n`,
      )
    } else {
      for (const err of res.errors) {
        process.stderr.write(`FAIL: ${err}\n`)
      }
    }
    return 1
  }
  if (ratchet) {
    const cfg = loadUpstreamConfig(rootDir)
    const budgetRel = cfg.budgetPath ?? 'data/upstream/budget.json'
    const budgetAbs = path.resolve(rootDir, budgetRel)
    const nextBudget: UpstreamBudget = {
      schemaVersion: 1,
      maxUntriedPerfP0: res.budget
        ? Math.min(res.budget.maxUntriedPerfP0, res.untriedPerf.p0)
        : res.untriedPerf.p0,
      maxUntriedPerfP1: res.budget
        ? Math.min(res.budget.maxUntriedPerfP1, res.untriedPerf.p1)
        : res.untriedPerf.p1,
      maxUntriedPerfP2: res.budget
        ? Math.min(res.budget.maxUntriedPerfP2, res.untriedPerf.p2)
        : res.untriedPerf.p2,
      maxUntriedPerfTotal: res.budget
        ? Math.min(res.budget.maxUntriedPerfTotal, res.untriedPerf.total)
        : res.untriedPerf.total,
    }
    mkdirSync(path.dirname(budgetAbs), { recursive: true })
    writeFileSync(budgetAbs, `${JSON.stringify(nextBudget, null, 2)}\n`, 'utf8')
    if (json) {
      process.stdout.write(
        `${JSON.stringify({ ok: true, task: 'upstream:check', ratcheted: true, budget: nextBudget, ...res }, null, 2)}\n`,
      )
    } else {
      process.stdout.write(
        `Ratcheted ${budgetRel}: P0=${nextBudget.maxUntriedPerfP0}, P1=${nextBudget.maxUntriedPerfP1}, P2=${nextBudget.maxUntriedPerfP2}, total=${nextBudget.maxUntriedPerfTotal}\n`,
      )
    }
    return 0
  }
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, task: 'upstream:check', ...res }, null, 2)}\n`,
    )
  } else {
    process.stdout.write(
      `Upstream backlog check passed (${res.itemCount} item(s), ${res.highPriorityUntried} P0/P1 untried).\n`,
    )
    if (res.canRatchet) {
      const budgetRel =
        loadUpstreamConfig(rootDir).budgetPath ?? 'data/upstream/budget.json'
      process.stdout.write(
        `Floor breaker! Untried perf backlog dropped below ${budgetRel}. Run: upstream:check --ratchet\n`,
      )
    }
  }
  return 0
}

export function runUpstreamReport(
  rootDir: string,
  args: readonly string[] = [],
): number {
  const cfg = loadUpstreamConfig(rootDir)
  const perfOnly = args.includes('--perf')
  const outArg = args.find(a => a.startsWith('--out='))
  const defaultRel = perfOnly
    ? (cfg.perfReportPath ?? '.pulk/reports/upstream/perf.html')
    : cfg.reportPath
  const outRel = outArg
    ? outArg.slice('--out='.length).trim() || defaultRel
    : defaultRel
  const reportAbs = path.resolve(rootDir, outRel)
  const backlog: UpstreamBacklog = loadUpstreamBacklog(
    rootDir,
    cfg.backlogPath,
  ) ?? {
    schemaVersion: 1,
    cadence: 'weekly',
    cursors: {},
    submodules: parseGitmodules(rootDir, true),
    items: [],
  }
  mkdirSync(path.dirname(reportAbs), { recursive: true })
  writeFileSync(
    reportAbs,
    perfOnly
      ? renderUpstreamPerfAuditHtml(backlog)
      : renderUpstreamReportHtml(backlog),
    'utf8',
  )
  const itemCount = perfOnly
    ? backlog.items.filter(i => i.lenses.includes('perf')).length
    : backlog.items.length
  if (args.includes('--json')) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, task: perfOnly ? 'upstream:perf-report' : 'upstream:report', reportPath: outRel, items: itemCount }, null, 2)}\n`,
    )
  } else {
    process.stdout.write(`Wrote ${outRel}\n`)
  }
  return 0
}

export function runUpstreamPerfReport(
  rootDir: string,
  args: readonly string[] = [],
): number {
  return runUpstreamReport(rootDir, ['--perf', ...args])
}

export const SCRIPT_META = {
  describe:
    'Scan weekly upstream repos/submodules, rank backlog, ratchet perf floors, and build .pulk/reports/upstream.html + upstream/perf.html',
  help: 'Usage: node .pulk/scripts/repository/upstream.mts [watch|check|report|perf-report] [--perf] [--out=<path>] [--reclassify] [--ratchet] [--since=YYYY-MM-DD] [--input=<file>] [--curate-file=<file>] [--set-status=<id>:<status>] [--set-note=<id>:<note>] [--limit=<n>] [--json]',
  category: 'pulk',
  json: 'native',
  mutates: false,
  intents: [
    'watch upstream repos',
    'weekly upstream scan',
    'check upstream backlog',
    'ratchet upstream floor',
    'render upstream report',
    'render upstream perf audit report',
  ],
  replaces: [
    'gh pr list --repo oxc-project/oxc',
    'gh pr list --repo swc-project/swc',
    'gh pr list --repo swc-project/swc-next',
  ],
  recipes: [
    { intent: 'run weekly upstream watch', args: ['watch'], mutates: true },
    {
      intent: 'reclassify upstream backlog',
      args: ['watch', '--reclassify'],
      mutates: true,
    },
    { intent: 'check upstream backlog', args: ['check'], mutates: false },
    {
      intent: 'ratchet upstream perf floor',
      args: ['check', '--ratchet'],
      mutates: true,
    },
    { intent: 'render upstream HTML report', args: ['report'], mutates: true },
    {
      intent: 'render upstream perf audit report',
      args: ['perf-report'],
      mutates: true,
    },
  ],
} as const

export function runUpstreamCli(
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
  if (sub === 'watch') {
    return runUpstreamWatch(rootDir, argv.slice(1))
  }
  if (sub === 'report') {
    return runUpstreamReport(rootDir, argv.slice(1))
  }
  if (sub === 'perf-report') {
    return runUpstreamPerfReport(rootDir, argv.slice(1))
  }
  if (sub === 'check') {
    return runUpstreamCheck(rootDir, argv.slice(1))
  }
  const isWatchFlag = argv.some(
    a =>
      a === '--reclassify' ||
      a.startsWith('--since=') ||
      a.startsWith('--input=') ||
      a.startsWith('--curate-file=') ||
      a.startsWith('--set-status=') ||
      a.startsWith('--set-note='),
  )
  return isWatchFlag
    ? runUpstreamWatch(rootDir, argv)
    : runUpstreamCheck(rootDir, argv)
}

export function maybeRunMain(
  moduleUrl: string = import.meta.url,
  argv: readonly string[] = process.argv,
  runner: (argv: readonly string[]) => number = runUpstreamCli,
): boolean {
  if (!argv[1] || path.resolve(argv[1]) !== fileURLToPath(moduleUrl)) {
    return false
  }
  process.exitCode = runner(argv.slice(2))
  return true
}

maybeRunMain()

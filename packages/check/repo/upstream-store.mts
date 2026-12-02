// max-file-lines: repo-upstream-store: JSONL + state.json storage and WAL-mode SQLite FTS5 cache for upstream backlog.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import process from 'node:process'
import type {
  SubmodulePin,
  UpstreamBacklog,
  UpstreamBacklogItem,
  UpstreamRepoCursor,
} from './backlog.mts'

export interface UpstreamStateFile {
  schemaVersion: 1
  cadence: 'weekly'
  cursors: Record<string, UpstreamRepoCursor>
  submodules: SubmodulePin[]
}

export interface UpstreamStorePaths {
  dir: string
  statePath: string
  itemsPath: string
  legacyBacklogPath: string
  sqlitePath: string
}

// Source: @pulk/pasta (utility/json/jsonl)
export function parseJsonl<T = unknown>(text: string, source = '<jsonl>'): T[] {
  const lines = text.split(/\r?\n/u)
  const items: T[] = []
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i]!.trim()
    if (line.length === 0) {
      continue
    }
    try {
      items.push(JSON.parse(line) as T)
    } catch (cause) {
      throw new Error(
        `Invalid JSONL at ${source}:${i + 1}: ${(cause as Error).message}`,
        { cause },
      )
    }
  }
  return items
}

export function stringifyJsonl<T>(items: readonly T[]): string {
  if (items.length === 0) {
    return ''
  }
  return `${items.map(item => JSON.stringify(item)).join('\n')}\n`
}

export function resolveUpstreamStorePaths(
  rootDir: string,
  backlogPath = 'data/upstream/state.json',
): UpstreamStorePaths {
  const resolved = path.resolve(rootDir, backlogPath)
  const dir = path.dirname(resolved)
  return {
    dir,
    statePath: path.join(dir, 'state.json'),
    itemsPath: path.join(dir, 'items.jsonl'),
    legacyBacklogPath: path.join(dir, 'backlog.json'),
    sqlitePath: path.resolve(rootDir, '.cache/pulk/upstream.sqlite'),
  }
}

export function computeUpstreamContentSha256(
  stateJson: string,
  itemsJsonl: string,
): string {
  return createHash('sha256')
    .update(stateJson)
    .update('\0')
    .update(itemsJsonl)
    .digest('hex')
}

export function loadUpstreamBacklog(
  rootDir: string,
  backlogPath = 'data/upstream/state.json',
): UpstreamBacklog | null {
  const paths = resolveUpstreamStorePaths(rootDir, backlogPath)
  if (existsSync(paths.statePath)) {
    const state = JSON.parse(
      readFileSync(paths.statePath, 'utf8'),
    ) as UpstreamStateFile
    const items = existsSync(paths.itemsPath)
      ? parseJsonl<UpstreamBacklogItem>(
          readFileSync(paths.itemsPath, 'utf8'),
          paths.itemsPath,
        )
      : []
    return {
      schemaVersion: state.schemaVersion,
      cadence: state.cadence,
      cursors: state.cursors,
      submodules: state.submodules,
      items,
    }
  }
  if (existsSync(paths.legacyBacklogPath)) {
    return JSON.parse(
      readFileSync(paths.legacyBacklogPath, 'utf8'),
    ) as UpstreamBacklog
  }
  return null
}

function openSqliteDb(sqlitePath: string): DatabaseSync {
  const { DatabaseSync: Ctor } = process.getBuiltinModule('node:sqlite') as {
    DatabaseSync: typeof DatabaseSync
  }
  return new Ctor(sqlitePath)
}

function toSqliteRowParams(item: UpstreamBacklogItem) {
  const note = item.note ?? ''
  return {
    id: item.id,
    repo: item.repo,
    number: item.number,
    title: item.title,
    url: item.url,
    state: item.state ?? 'MERGED',
    status: item.status ?? 'untried',
    tier: item.tier ?? 'P3',
    category: item.category ?? '',
    subsystem: item.subsystem ?? '',
    score: item.score ?? 0,
    mergedAt: item.mergedAt ?? null,
    updatedAt: item.updatedAt ?? '',
    createdAt: item.createdAt ?? '',
    note,
  }
}

function replaceSqliteBacklogRows(
  db: DatabaseSync,
  items: readonly UpstreamBacklogItem[],
  contentSha256: string,
): void {
  const insertItem = db.prepare(`
    INSERT INTO items (
      id, repo, number, title, url, state, status, tier,
      category, subsystem, score, merged_at, updated_at, created_at, note, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertFts = db.prepare(`
    INSERT INTO items_fts (id, title, category, subsystem, note)
    VALUES (?, ?, ?, ?, ?)
  `)
  db.exec('BEGIN;')
  try {
    db.exec('DELETE FROM items; DELETE FROM items_fts;')
    for (const item of items) {
      const r = toSqliteRowParams(item)
      insertItem.run(
        r.id,
        r.repo,
        r.number,
        r.title,
        r.url,
        r.state,
        r.status,
        r.tier,
        r.category,
        r.subsystem,
        r.score,
        r.mergedAt,
        r.updatedAt,
        r.createdAt,
        r.note,
        JSON.stringify(item),
      )
      insertFts.run(r.id, r.title, r.category, r.subsystem, r.note)
    }
    db.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('content_sha256', ?)",
    ).run(contentSha256)
    db.exec('COMMIT;')
  } catch (error) {
    db.exec('ROLLBACK;')
    throw error
  }
}

export function syncUpstreamSqliteCache(
  rootDir: string,
  backlog: UpstreamBacklog,
  contentSha256: string,
  backlogPath = 'data/upstream/state.json',
): { sqlitePath: string; synced: boolean } {
  const { sqlitePath } = resolveUpstreamStorePaths(rootDir, backlogPath)
  mkdirSync(path.dirname(sqlitePath), { recursive: true })
  const db = openSqliteDb(sqlitePath)
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA synchronous = NORMAL;')
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        url TEXT NOT NULL,
        state TEXT NOT NULL,
        status TEXT NOT NULL,
        tier TEXT NOT NULL,
        category TEXT NOT NULL,
        subsystem TEXT NOT NULL,
        score INTEGER NOT NULL,
        merged_at TEXT,
        updated_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        note TEXT,
        raw_json TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
        id UNINDEXED,
        title,
        category,
        subsystem,
        note
      );
    `)
    const existing = db
      .prepare("SELECT value FROM meta WHERE key = 'content_sha256'")
      .get() as { value: string } | undefined
    if (existing?.value === contentSha256) {
      return { sqlitePath, synced: false }
    }
    replaceSqliteBacklogRows(db, backlog.items, contentSha256)
    return { sqlitePath, synced: true }
  } finally {
    db.close()
  }
}

export function saveUpstreamBacklog(
  rootDir: string,
  backlog: UpstreamBacklog,
  backlogPath = 'data/upstream/state.json',
): {
  statePath: string
  itemsPath: string
  contentSha256: string
  sqlitePath: string
} {
  const paths = resolveUpstreamStorePaths(rootDir, backlogPath)
  mkdirSync(paths.dir, { recursive: true })
  const stateObj: UpstreamStateFile = {
    schemaVersion: backlog.schemaVersion,
    cadence: backlog.cadence,
    cursors: backlog.cursors,
    submodules: backlog.submodules,
  }
  const stateJson = `${JSON.stringify(stateObj, null, 2)}\n`
  const itemsJsonl = stringifyJsonl(backlog.items)
  writeFileSync(paths.statePath, stateJson, 'utf8')
  writeFileSync(paths.itemsPath, itemsJsonl, 'utf8')
  const contentSha256 = computeUpstreamContentSha256(stateJson, itemsJsonl)
  const { sqlitePath } = syncUpstreamSqliteCache(
    rootDir,
    backlog,
    contentSha256,
    backlogPath,
  )
  return {
    statePath: paths.statePath,
    itemsPath: paths.itemsPath,
    contentSha256,
    sqlitePath,
  }
}

export function queryUpstreamSqliteCache(
  rootDir: string,
  query: string,
  limit = 50,
  backlogPath = 'data/upstream/state.json',
): UpstreamBacklogItem[] {
  const trimmed = query.trim()
  if (trimmed.length === 0 || limit <= 0) {
    return []
  }
  const { sqlitePath } = resolveUpstreamStorePaths(rootDir, backlogPath)
  if (!existsSync(sqlitePath)) {
    return []
  }
  const db = openSqliteDb(sqlitePath)
  try {
    const rows = db
      .prepare(
        `
        SELECT items.raw_json AS raw_json
        FROM items_fts
        JOIN items ON items.id = items_fts.id
        WHERE items_fts MATCH ?
        ORDER BY bm25(items_fts)
        LIMIT ?
      `,
      )
      .all(trimmed, limit) as Array<{ raw_json: string }>
    return rows.map(row => JSON.parse(row.raw_json) as UpstreamBacklogItem)
  } finally {
    db.close()
  }
}

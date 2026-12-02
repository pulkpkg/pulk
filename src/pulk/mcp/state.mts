import {
  mkdirSync,
  lstatSync,
  chmodSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  linkSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { randomUUID, createHash } from 'node:crypto'
import { storagePaths } from '../../../packages/pasta/src/storage-paths.mts'

export const LIFECYCLE_STATUS = Object.freeze({
  ACTIVE: 'active',
  ARCHIVED: 'archived',
  REMOVED: 'removed',
} as const)

export type LifecycleStatus =
  (typeof LIFECYCLE_STATUS)[keyof typeof LIFECYCLE_STATUS]

export const USAGE_EVENT_KIND = Object.freeze({
  SUGGESTED: 'suggested',
  INSPECTED: 'inspected',
  PREVIEWED: 'previewed',
  COPIED: 'copied',
  ...LIFECYCLE_STATUS,
} as const)

export type UsageEventKind =
  (typeof USAGE_EVENT_KIND)[keyof typeof USAGE_EVENT_KIND]

type CounterEventKind = 'suggested' | 'inspected' | 'previewed' | 'copied'

export interface UsageStats {
  suggested: number
  inspected: number
  previewed: number
  copied: number
  status?: LifecycleStatus | undefined
  statusAt?: number | undefined
  lastUsedAt?: number | undefined
  copiesSinceStatus?: number | undefined
}

export interface UsageEvent {
  readonly eventId?: string | undefined
  readonly id: string
  readonly kind: UsageEventKind
  readonly at: number
  readonly order?: string | number | undefined
}

const LIFECYCLE_STATUS_SET = new Set<string>(Object.values(LIFECYCLE_STATUS))
const COUNTER_EVENT_KINDS = new Set<string>([
  USAGE_EVENT_KIND.SUGGESTED,
  USAGE_EVENT_KIND.INSPECTED,
  USAGE_EVENT_KIND.PREVIEWED,
  USAGE_EVENT_KIND.COPIED,
])
const VALID_EVENT_KINDS = new Set<string>(Object.values(USAGE_EVENT_KIND))

export function applyUsageEvent(
  stats: UsageStats = {
    suggested: 0,
    inspected: 0,
    previewed: 0,
    copied: 0,
  },
  event: UsageEvent,
): UsageStats {
  if (LIFECYCLE_STATUS_SET.has(event.kind)) {
    stats.status = event.kind as LifecycleStatus
    stats.statusAt = event.at
    stats.copiesSinceStatus = 0
  } else if (COUNTER_EVENT_KINDS.has(event.kind)) {
    stats[event.kind as CounterEventKind] += 1
    if (event.kind === USAGE_EVENT_KIND.COPIED) {
      stats.lastUsedAt = event.at
      stats.copiesSinceStatus = (stats.copiesSinceStatus ?? 0) + 1
    }
  }
  return stats
}

export function stateStore(
  home: string = process.env.PULK_HOME || path.join(os.homedir(), '.pulk'),
  now: () => number = () => Date.now(),
) {
  const locations = storagePaths({ root: path.resolve(home) })
  const directory = path.join(locations.state, 'mcp')
  function privateDirectory(dir: string): void {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) {
      throw new Error('Pulk state must be a real directory')
    }
    chmodSync(dir, 0o700)
  }
  privateDirectory(locations.root)
  privateDirectory(locations.state)
  privateDirectory(directory)
  function publish(file: string, data: unknown): void {
    const temp = path.join(directory, '.' + randomUUID() + '.tmp')
    writeFileSync(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
    try {
      linkSync(temp, file)
    } finally {
      unlinkSync(temp)
    }
  }
  const start = path.join(directory, 'started.json')
  try {
    publish(start, { startedAt: now() })
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
      throw error
    }
  }
  if (!lstatSync(start).isFile() || lstatSync(start).isSymbolicLink()) {
    throw new Error('Invalid Pulk tracking metadata')
  }
  const { startedAt } = JSON.parse(readFileSync(start, 'utf8')) as {
    startedAt: number
  }
  if (!Number.isFinite(startedAt)) {
    throw new Error('Invalid tracking start time')
  }
  const eventFilePattern = /^(?:[a-f0-9-]{36}|[a-f0-9]{64})\.json$/
  const parsedEvents = new Map<string, UsageEvent>()
  let cachedSortedEvents: UsageEvent[] | null = null
  let cachedStats: Map<string, UsageStats> | null = null

  function readUsageEventFile(file: string): UsageEvent {
    const full = path.join(directory, file)
    const info = lstatSync(full)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error('Invalid usage file')
    }
    return {
      eventId: file.slice(0, -'.json'.length),
      ...(JSON.parse(readFileSync(full, 'utf8')) as Omit<
        UsageEvent,
        'eventId'
      >),
    }
  }

  function syncEventsCache(): UsageEvent[] {
    const present = new Set<string>()
    let changed = cachedSortedEvents === null
    for (const file of readdirSync(directory)) {
      if (file === 'started.json' || !eventFilePattern.test(file)) {
        continue
      }
      present.add(file)
      if (!parsedEvents.has(file)) {
        parsedEvents.set(file, readUsageEventFile(file))
        changed = true
      }
    }
    for (const file of parsedEvents.keys()) {
      if (!present.has(file)) {
        parsedEvents.delete(file)
        changed = true
      }
    }
    if (changed || cachedSortedEvents === null) {
      cachedSortedEvents = [...parsedEvents.values()].toSorted(
        (a, b) =>
          a.at - b.at || (BigInt(a.order ?? 0) < BigInt(b.order ?? 0) ? -1 : 1),
      )
      cachedStats = null
    }
    return cachedSortedEvents
  }

  return {
    directory,
    startedAt,
    record(id: string, kind: UsageEventKind, eventId?: string): boolean {
      if (!VALID_EVENT_KINDS.has(kind)) {
        throw new Error('Invalid usage event')
      }
      // No prompts, repository paths, file contents, credentials or client identifiers are stored.
      const key = eventId
        ? createHash('sha256')
            .update(JSON.stringify([id, kind, eventId]))
            .digest('hex')
        : randomUUID()
      const event: UsageEvent = {
        id,
        kind,
        at: now(),
        order: process.hrtime.bigint().toString(),
      }
      const filename = key + '.json'
      try {
        publish(path.join(directory, filename), event)
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
          throw error
        }
        return false
      }
      parsedEvents.set(filename, { eventId: key, ...event })
      cachedSortedEvents = null
      cachedStats = null
      return true
    },
    listEvents(): UsageEvent[] {
      return syncEventsCache().slice()
    },
    stats(): Map<string, UsageStats> {
      const events = syncEventsCache()
      if (!cachedStats) {
        const records = new Map<string, UsageStats>()
        for (const event of events) {
          records.set(event.id, applyUsageEvent(records.get(event.id), event))
        }
        cachedStats = records
      }
      return new Map(cachedStats)
    },
  }
}

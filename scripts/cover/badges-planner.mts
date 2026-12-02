/**
 * @file Coverage batch deduplication, LCOV line-hit merging, and bounded
 *   concurrency helpers shared by `scripts/cover/badges.mts` and
 *   `scripts/cover/gate.mts`.
 */

import { spawn } from 'node:child_process'
import { globSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface CoverageBatchSpec {
  readonly dirName: string
  readonly includeGlobs: readonly string[]
  readonly excludeGlobs?: readonly string[] | undefined
  readonly testPaths: readonly string[]
  readonly conditionsSource?: boolean | undefined
  readonly metadataOnly?: boolean | undefined
  readonly withTestTools?: boolean | undefined
  readonly expandGlobs?: boolean | undefined
}

export interface PlannedCoverageBatch {
  readonly id: string
  readonly testTargets: readonly string[]
  readonly includeGlobs: readonly string[]
  readonly excludeGlobs: readonly string[]
  readonly conditionsSource: boolean
  readonly withTestTools: boolean
  readonly metadataOnly: boolean
  readonly useLcov: boolean
  readonly specNames: readonly string[]
}

export interface CoverageExecutionPlan {
  readonly batches: readonly PlannedCoverageBatch[]
  readonly batchIdsBySpec: ReadonlyMap<string, readonly string[]>
  readonly emptySpecs: ReadonlySet<string>
}

export interface AsyncSpawnResult {
  readonly status: number | null
  readonly stdout: string
  readonly stderr: string
  readonly error?: Error | undefined
}

export type AsyncCommandRunner = (
  command: string,
  args: readonly string[],
  options: { cwd: string; maxBuffer?: number | undefined },
) => Promise<AsyncSpawnResult>

export function defaultCoverConcurrency(): number {
  const cpus =
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : 4
  return Math.min(4, Math.max(1, cpus))
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const limit = Number.isNaN(concurrency)
    ? 1
    : Math.max(1, Math.floor(concurrency))
  const results = Array.from<R>({ length: items.length })
  let nextIndex = 0

  async function consume(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current]!, current)
    }
  }

  const workerCount = Math.min(limit, items.length)
  const workers: Array<Promise<void>> = []
  for (let i = 0; i < workerCount; i += 1) {
    workers.push(consume())
  }
  await Promise.all(workers)
  return results
}

export function runCommandAsync(
  command: string,
  args: readonly string[],
  options: { cwd: string; maxBuffer?: number | undefined },
): Promise<AsyncSpawnResult> {
  return new Promise(resolve => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const maxBuffer = options.maxBuffer ?? 32 * 1024 * 1024
    let stdout = ''
    let stderr = ''
    let settled = false

    const finish = (result: AsyncSpawnResult): void => {
      if (settled) {
        return
      }
      settled = true
      resolve(result)
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < maxBuffer) {
        stdout += chunk
      }
    })
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < maxBuffer) {
        stderr += chunk
      }
    })
    child.on('error', error => {
      finish({ status: null, stdout, stderr, error })
    })
    child.on('close', code => {
      finish({ status: code, stdout, stderr })
    })
  })
}

export function parseLcovLineHits(
  lcov: string,
  repoRoot: string,
): Map<string, Map<number, number>> {
  const hitsByFile = new Map<string, Map<number, number>>()
  const lines = lcov.split(/\r?\n/u)
  let currentFile: Map<number, number> | undefined

  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i]!
    if (line.startsWith('SF:')) {
      const rawPath = line.slice(3).trim()
      const absPath = path.isAbsolute(rawPath)
        ? rawPath
        : path.resolve(repoRoot, rawPath)
      const relPath = path.relative(repoRoot, absPath).replaceAll('\\', '/')
      let fileMap = hitsByFile.get(relPath)
      if (!fileMap) {
        fileMap = new Map<number, number>()
        hitsByFile.set(relPath, fileMap)
      }
      currentFile = fileMap
    } else if (line.startsWith('DA:') && currentFile) {
      const body = line.slice(3)
      const comma = body.indexOf(',')
      if (comma > 0) {
        const lineNo = Number.parseInt(body.slice(0, comma), 10)
        const hits = Number.parseInt(body.slice(comma + 1), 10)
        if (Number.isFinite(lineNo) && Number.isFinite(hits)) {
          currentFile.set(lineNo, (currentFile.get(lineNo) ?? 0) + hits)
        }
      }
    } else if (line === 'end_of_record') {
      currentFile = undefined
    }
  }
  return hitsByFile
}

export function mergeLcovLineHits(
  maps: readonly ReadonlyMap<string, ReadonlyMap<number, number>>[],
): Map<string, Map<number, number>> {
  const merged = new Map<string, Map<number, number>>()
  for (let i = 0, { length } = maps; i < length; i += 1) {
    for (const [file, lineHits] of maps[i]!) {
      let target = merged.get(file)
      if (!target) {
        target = new Map<number, number>()
        merged.set(file, target)
      }
      for (const [lineNo, hits] of lineHits) {
        target.set(lineNo, (target.get(lineNo) ?? 0) + hits)
      }
    }
  }
  return merged
}

export function computeSpecLineCoverageFromLcov(
  hitsByFile: ReadonlyMap<string, ReadonlyMap<number, number>>,
  spec: Pick<CoverageBatchSpec, 'includeGlobs' | 'excludeGlobs'>,
  minCoveragePct: number,
): { ok: boolean; pct: number; detail?: string | undefined } {
  let totalLines = 0
  let hitLines = 0
  const excludes = spec.excludeGlobs ?? []

  for (const [relPath, lineHits] of hitsByFile) {
    let included = false
    for (let i = 0, { length } = spec.includeGlobs; i < length; i += 1) {
      if (path.matchesGlob(relPath, spec.includeGlobs[i]!)) {
        included = true
        break
      }
    }
    if (!included) {
      continue
    }
    let excluded = false
    for (let i = 0, { length } = excludes; i < length; i += 1) {
      if (path.matchesGlob(relPath, excludes[i]!)) {
        excluded = true
        break
      }
    }
    if (excluded) {
      continue
    }
    for (const hits of lineHits.values()) {
      totalLines += 1
      if (hits > 0) {
        hitLines += 1
      }
    }
  }

  if (totalLines === 0) {
    return {
      ok: false,
      pct: 0,
      detail: 'no coverage data collected for included files',
    }
  }
  const pct = Number(((hitLines / totalLines) * 100).toFixed(2))
  const ok = hitLines * 100 >= totalLines * minCoveragePct
  return { ok, pct }
}

function resolveTestTargets(
  repoRoot: string,
  spec: CoverageBatchSpec,
): string[] {
  if (!spec.expandGlobs) {
    return [...spec.testPaths]
  }
  const expanded = new Set<string>()
  for (let i = 0, { length } = spec.testPaths; i < length; i += 1) {
    const matches = globSync(spec.testPaths[i]!, { cwd: repoRoot })
    for (let j = 0, mLen = matches.length; j < mLen; j += 1) {
      expanded.add(matches[j]!.replaceAll('\\', '/'))
    }
  }
  return [...expanded].toSorted()
}

export function planCoverageBatches(
  repoRoot: string,
  specs: readonly CoverageBatchSpec[],
): CoverageExecutionPlan {
  const expandedBySpec = new Map<string, string[]>()
  const sharedUsage = new Map<string, CoverageBatchSpec[]>()
  const emptySpecs = new Set<string>()

  for (let i = 0, { length } = specs; i < length; i += 1) {
    const spec = specs[i]!
    const targets = resolveTestTargets(repoRoot, spec)
    expandedBySpec.set(spec.dirName, targets)
    if (targets.length === 0) {
      emptySpecs.add(spec.dirName)
      continue
    }
    if (spec.metadataOnly) {
      continue
    }
    const useTools = Boolean(spec.withTestTools || spec.dirName === 'prim')
    const profileKey = `${spec.conditionsSource ? '1' : '0'}:${useTools ? '1' : '0'}`
    for (let j = 0, tLen = targets.length; j < tLen; j += 1) {
      const sharedKey = `${profileKey}:${targets[j]!}`
      const users = sharedUsage.get(sharedKey)
      if (users) {
        users.push(spec)
      } else {
        sharedUsage.set(sharedKey, [spec])
      }
    }
  }

  const batches: PlannedCoverageBatch[] = []
  const batchIdsBySpec = new Map<string, string[]>()
  const sharedBatchIdByKey = new Map<string, string>()

  for (const [sharedKey, users] of sharedUsage) {
    if (users.length < 2) {
      continue
    }
    const first = users[0]!
    const target = sharedKey.slice(sharedKey.indexOf(':', 2) + 1)
    const id = `shared:${sharedKey}`
    const includeSet = new Set<string>()
    let commonExcludes = new Set<string>(first.excludeGlobs ?? [])
    const specNames: string[] = []
    for (let i = 0, { length } = users; i < length; i += 1) {
      const spec = users[i]!
      specNames.push(spec.dirName)
      for (let j = 0, gLen = spec.includeGlobs.length; j < gLen; j += 1) {
        includeSet.add(spec.includeGlobs[j]!)
      }
      if (i > 0 && commonExcludes.size > 0) {
        const specExcludes = new Set<string>(spec.excludeGlobs ?? [])
        commonExcludes = new Set(
          [...commonExcludes].filter(glob => specExcludes.has(glob)),
        )
      }
    }
    sharedBatchIdByKey.set(sharedKey, id)
    batches.push({
      id,
      testTargets: [target],
      includeGlobs: [...includeSet].toSorted(),
      excludeGlobs: [...commonExcludes].toSorted(),
      conditionsSource: Boolean(first.conditionsSource),
      withTestTools: Boolean(first.withTestTools || first.dirName === 'prim'),
      metadataOnly: false,
      useLcov: true,
      specNames,
    })
  }

  for (let i = 0, { length } = specs; i < length; i += 1) {
    const spec = specs[i]!
    const targets = expandedBySpec.get(spec.dirName) ?? []
    if (targets.length === 0) {
      batchIdsBySpec.set(spec.dirName, [])
      continue
    }
    const useTools = Boolean(spec.withTestTools || spec.dirName === 'prim')
    if (spec.metadataOnly) {
      const id = `meta:${spec.dirName}`
      batches.push({
        id,
        testTargets: targets,
        includeGlobs: [],
        excludeGlobs: [],
        conditionsSource: Boolean(spec.conditionsSource),
        withTestTools: false,
        metadataOnly: true,
        useLcov: false,
        specNames: [spec.dirName],
      })
      batchIdsBySpec.set(spec.dirName, [id])
      continue
    }

    const profileKey = `${spec.conditionsSource ? '1' : '0'}:${useTools ? '1' : '0'}`
    const assignedIds: string[] = []
    const remainingTargets: string[] = []
    for (let j = 0, tLen = targets.length; j < tLen; j += 1) {
      const target = targets[j]!
      const sharedId = sharedBatchIdByKey.get(`${profileKey}:${target}`)
      if (sharedId) {
        assignedIds.push(sharedId)
      } else {
        remainingTargets.push(target)
      }
    }
    if (remainingTargets.length > 0) {
      const id = `spec:${spec.dirName}`
      const hasShared = assignedIds.length > 0
      batches.push({
        id,
        testTargets: remainingTargets,
        includeGlobs: [...spec.includeGlobs],
        excludeGlobs: [...(spec.excludeGlobs ?? [])],
        conditionsSource: Boolean(spec.conditionsSource),
        withTestTools: useTools,
        metadataOnly: false,
        useLcov: hasShared,
        specNames: [spec.dirName],
      })
      assignedIds.push(id)
    }
    batchIdsBySpec.set(spec.dirName, assignedIds)
  }

  return { batches, batchIdsBySpec, emptySpecs }
}

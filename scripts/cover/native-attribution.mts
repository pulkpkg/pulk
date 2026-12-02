/**
 * @file Native V8 coverage attribution, Istanbul conversion, merging, and
 *   cross-provider comparison helpers for `scripts/cover/native.mts`.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { restoreCoveragePaths } from './strict.mts'

export function hashSource(source) {
  return createHash('sha256').update(source).digest('hex')
}

function indexAuthoredSources(root, files) {
  const jsByCode = new Map()
  const tsByCode = new Map()
  for (const relative of files) {
    const filename = path.join(root, relative)
    const original = readFileSync(filename, 'utf8')
    const typescript = filename.endsWith('.mts')
    const code = typescript
      ? stripTypeScriptTypes(original, { mode: 'strip' })
      : original
    const source = {
      relative,
      filename,
      original,
      code,
      typescript,
      originalHash: hashSource(original),
      strippedHash: hashSource(code),
    }
    const bucketMap = typescript ? tsByCode : jsByCode
    const existing = bucketMap.get(code)
    if (existing) existing.push(source)
    else bucketMap.set(code, [source])
  }
  return { jsByCode, tsByCode }
}

function matchAuthoredSources(index, loaded) {
  const matches = []
  for (const source of index.jsByCode.get(loaded.source) ?? []) {
    matches.push({ source, method: 'exact-javascript-bytes' })
  }
  const tsSuffix = '\n\n//# sourceURL=' + loaded.url
  if (loaded.source.endsWith(tsSuffix)) {
    const stripped = loaded.source.slice(0, -tsSuffix.length)
    for (const source of index.tsByCode.get(stripped) ?? []) {
      if (
        loaded.source !==
        stripTypeScriptTypes(source.original, {
          mode: 'strip',
          sourceUrl: loaded.url,
        })
      ) {
        throw new Error('Node TypeScript sourceURL normalization changed')
      }
      matches.push({ source, method: 'node-typescript-strip-and-source-url' })
    }
  }
  return matches
}

function normalizedFunctions(coverage, loaded, source) {
  const canonicalLength = source.typescript
    ? stripTypeScriptTypes(source.original, {
        mode: 'strip',
        sourceUrl: pathToFileURL(source.filename).href,
      }).length
    : source.code.length
  return coverage.functions.map(fn => ({
    ...fn,
    ranges: fn.ranges.map(range => {
      if (
        range.startOffset < 0 ||
        range.startOffset > source.code.length ||
        range.endOffset < range.startOffset ||
        range.endOffset > loaded.source.length ||
        (range.endOffset > source.code.length &&
          !loaded.source
            .slice(source.code.length)
            .startsWith('\n\n//# sourceURL='))
      ) {
        throw new Error(
          'Observed coverage source offset mismatch: ' + loaded.url,
        )
      }
      return {
        ...range,
        endOffset:
          range.endOffset >= source.code.length
            ? canonicalLength
            : range.endOffset,
      }
    }),
  }))
}

export function createNativeObservationAttributor(
  root,
  files,
  { retainReports = true } = {},
) {
  const index = indexAuthoredSources(root, files)
  const accepted = []
  const rejected = []
  const skipped = []
  const reports = []
  const copyReports = []
  return {
    add(observation) {
      const processIdentity = {
        pid: observation.pid,
        threadId: observation.threadId,
      }
      if (observation.skipped) {
        skipped.push({ ...processIdentity, reason: observation.skipped })
        return
      }
      if (observation.errors?.length) {
        throw new Error(
          'Inspector observer failed: ' + JSON.stringify(observation.errors),
        )
      }
      const loadedSources = new Map(
        observation.sources.map(source => [source.scriptId, source]),
      )
      const result = []
      const copies = []
      for (const coverage of observation.result) {
        const loaded = loadedSources.get(coverage.scriptId)
        if (!loaded || loaded.url !== coverage.url) {
          throw new Error(
            'Inspector coverage has no matching loaded source: ' +
              coverage.scriptId,
          )
        }
        const identity = {
          ...processIdentity,
          scriptId: coverage.scriptId,
          loadedURL: loaded.url,
          loadedHash: hashSource(loaded.source),
        }
        const matches = matchAuthoredSources(index, loaded)
        const loadedPath = fileURLToPath(loaded.url)
        const direct = matches.find(m => m.source.filename === loadedPath)
        const match = direct ?? (matches.length === 1 ? matches[0] : undefined)
        if (!match) {
          rejected.push({
            ...identity,
            reason: matches.length
              ? 'ambiguous-identical-sources'
              : 'no-byte-identical-authored-source',
          })
          continue
        }
        const { source, method } = match
        const attributed = {
          ...coverage,
          url: pathToFileURL(source.filename).href,
          functions: normalizedFunctions(coverage, loaded, source),
        }
        const copy = source.filename !== loadedPath
        if (retainReports) result.push(attributed)
        if (copy) copies.push(attributed)
        accepted.push({
          ...identity,
          sourceFile: source.relative,
          sourceHash: source.originalHash,
          strippedHash: source.strippedHash,
          method,
          copy,
        })
      }
      if (retainReports) reports.push({ result })
      if (retainReports || copies.length > 0) {
        copyReports.push({ result: copies })
      }
    },
    finish() {
      return {
        reports,
        copyReports,
        evidence: {
          nodeVersion: process.versions.node,
          sourceHashKind:
            'SHA256 of strict mirror UTF-8 source; loadedHash covers the inspector-loaded code.',
          accepted,
          rejected,
          skipped,
        },
      }
    },
  }
}

export function attributeNativeObservations(root, files, observations) {
  const attributor = createNativeObservationAttributor(root, files)
  for (const observation of observations) {
    attributor.add(observation)
  }
  return attributor.finish()
}

export function passingTapTestNames(tap) {
  const lines = tap.split(/\r?\n/u)
  const passed = []
  let pendingName
  let fileWrapper = false
  for (const line of lines) {
    if (/^1\.\.0$/u.test(line)) {
      fileWrapper = true
    }
    const subtest = /^# Subtest: (.+)$/u.exec(line)
    if (subtest) {
      pendingName = fileWrapper ? undefined : subtest[1]
      fileWrapper = false
      continue
    }
    if (!/^ok \d+ - /u.test(line)) {
      continue
    }
    const skipped = / # (?:SKIP|TODO)(?:\s|$)/u.test(line)
    const name =
      pendingName ?? line.replace(/^ok \d+ - /u, '').replace(/ #.*$/u, '')
    if (
      !skipped &&
      !name.endsWith('.test.mts') &&
      !name.endsWith('.test.mjs')
    ) {
      passed.push(name)
    }
    pendingName = undefined
  }
  return passed
}

export function scopedRawReports(mirror, files, reports) {
  const included = new Set(files.map(file => path.join(mirror, file)))
  return reports.map(report => ({
    result: report.result.filter(
      script =>
        script.url.startsWith('file:') &&
        included.has(fileURLToPath(script.url)),
    ),
  }))
}

function coverageResult(files, map, executed, measuredScripts) {
  const summary = { total: map.getCoverageSummary().toJSON() }
  const coverage = {}
  for (const filename of map.files().toSorted()) {
    const fileCoverage = map.fileCoverageFor(filename)
    coverage[filename] = fileCoverage.toJSON()
    summary[filename] = fileCoverage.toSummary().toJSON()
  }
  return {
    coverage,
    summary,
    executedFiles: [...executed].toSorted(),
    unexecutedFiles: files.filter(relative => !executed.has(relative)),
    measuredScripts,
  }
}

// Cache pristine parser output, then clone it for each conversion. The converter
// mutates nodes and marks logical expressions visited in module-level WeakSets.
// Reusing converted nodes would silently drop later recorded branch counts.
// Node's strip mode preserves positions, including UTF-16 character offsets.
export async function convertNativeCoverage(root, files, rawReports, tools) {
  const map = tools.createCoverageMap({})
  const included = new Set(files.map(relative => path.join(root, relative)))
  const entriesByFile = new Map()
  for (const report of rawReports) {
    for (const coverage of report.result) {
      const filename = coverage.url.startsWith('file:')
        ? fileURLToPath(coverage.url)
        : undefined
      if (!filename || !included.has(filename)) continue
      const bucket = entriesByFile.get(filename) ?? []
      bucket.push(coverage)
      entriesByFile.set(filename, bucket)
    }
  }
  const executed = new Set()
  let measuredScripts = 0
  for (const relative of files) {
    const filename = path.join(root, relative)
    const original = readFileSync(filename, 'utf8')
    const url = pathToFileURL(filename).href
    const code = filename.endsWith('.mts')
      ? stripTypeScriptTypes(original, { mode: 'strip', sourceUrl: url })
      : original
    const parsed = tools.parseSync(filename, code, { lang: 'js' })
    if (parsed.errors.length) {
      throw new Error('Cannot parse native coverage source: ' + relative)
    }
    const fileEntries = entriesByFile.get(filename) ?? []
    entriesByFile.delete(filename)
    const baseAst = parsed.program
    const zeroFunctions = [
      {
        functionName: '',
        ranges: [{ startOffset: 0, endOffset: code.length, count: 0 }],
        isBlockCoverage: true,
      },
    ]
    map.merge(
      await tools.convert({
        code,
        ast: fileEntries.length ? structuredClone(baseAst) : baseAst,
        coverage: { url, functions: zeroFunctions },
      }),
    )
    for (let i = 0, { length } = fileEntries; i < length; i += 1) {
      const coverage = fileEntries[i]!
      if (
        coverage.functions.some(fn =>
          fn.ranges.some(range => range.endOffset > code.length),
        )
      ) {
        throw new Error('Native coverage source offset mismatch: ' + filename)
      }
      map.merge(
        await tools.convert({
          code,
          ast: i + 1 < length ? structuredClone(baseAst) : baseAst,
          coverage,
        }),
      )
      executed.add(relative)
      measuredScripts += 1
    }
  }
  return coverageResult(files, map, executed, measuredScripts)
}

// These maps came from the same source snapshot and converter. Retain every
// original location and counter; a disagreement is an error, not a remapping.
export function mergeNativeCoverage(root, files, results, tools) {
  if (!results.length) {
    throw new Error('Native coverage merge requires converted inputs')
  }
  const map = tools.createCoverageMap({})
  const reference = results[0].coverage
  const executed = new Set()
  let measuredScripts = 0
  for (const result of results) {
    for (const file of files) {
      const filename = path.join(root, file)
      if (!reference[filename] || !result.coverage[filename]) {
        throw new Error('Native coverage merge is missing source: ' + file)
      }
      for (const metric of ['statementMap', 'fnMap', 'branchMap']) {
        if (
          JSON.stringify(result.coverage[filename]?.[metric]) !==
          JSON.stringify(reference[filename]?.[metric])
        ) {
          throw new Error(`Native coverage maps differ: ${file} ${metric}`)
        }
      }
    }
    // Istanbul can mutate the supplied data while merging. Keep direct and
    // copied evidence intact, including infinite end columns until serialization.
    map.merge(structuredClone(result.coverage))
    for (const file of result.executedFiles) {
      executed.add(file)
    }
    measuredScripts += result.measuredScripts
  }
  return coverageResult(files, map, executed, measuredScripts)
}

export function providerLocationDifferences(native, provider) {
  const shared = Object.keys(native)
    .filter(file => provider[file])
    .toSorted()
  const differences = shared.flatMap(file =>
    ['statementMap', 'fnMap', 'branchMap'].flatMap(metric => {
      const left = Object.values(native[file][metric])
      const right = Object.values(provider[file][metric])
      const keys = values => new Set(values.map(value => JSON.stringify(value)))
      const leftKeys = keys(left)
      const rightKeys = keys(right)
      const nativeOnly = left.filter(
        value => !rightKeys.has(JSON.stringify(value)),
      )
      const providerOnly = right.filter(
        value => !leftKeys.has(JSON.stringify(value)),
      )
      return nativeOnly.length || providerOnly.length
        ? [{ file, metric, nativeOnly, providerOnly }]
        : []
    }),
  )
  return { sharedFiles: shared.length, differences }
}

export function coverageTotals(tools, reports) {
  const map = tools.createCoverageMap({})
  for (const report of reports) {
    // Compare exactly the JSON artifacts consumed by the merger. In-memory
    // converter locations can use Infinity for line ends, serialized as null.
    map.merge(JSON.parse(JSON.stringify(report)))
  }
  const summary = map.getCoverageSummary().toJSON()
  return {
    files: map.files().length,
    ...Object.fromEntries(
      ['lines', 'statements', 'functions', 'branches'].map(metric => [
        metric,
        summary[metric].total,
      ]),
    ),
  }
}

export function compareProvider(root, directory, native, versions, tools) {
  let provider
  let snapshot
  try {
    provider = JSON.parse(
      readFileSync(
        path.join(root, 'docs/audit', directory, 'coverage-final.json'),
        'utf8',
      ),
    )
    snapshot = JSON.parse(
      readFileSync(
        path.join(root, 'docs/audit', directory, 'source-snapshot.json'),
        'utf8',
      ),
    )
  } catch (error) {
    return { directory, status: 'unavailable', reason: error.message }
  }
  const shared = Object.keys(provider).filter(file => native[file])
  const staleSources = shared.filter(
    file =>
      snapshot[path.relative(root, file).replaceAll(path.sep, '/')] !==
      versions.get(path.relative(root, file)),
  )
  const fresh = Object.fromEntries(
    shared
      .filter(file => !staleSources.includes(file))
      .map(file => [file, provider[file]]),
  )
  const comparison = providerLocationDifferences(native, fresh)
  const evidence = {
    directory,
    status: staleSources.length ? 'partial-stale-sources' : 'compared',
    staleSources,
    ...comparison,
  }
  if (!staleSources.length) {
    const previousScope = Object.fromEntries(
      Object.entries(native).filter(
        ([file]) =>
          !file.startsWith(path.join(root, 'packages/pasta/src') + path.sep),
      ),
    )
    const before = coverageTotals(tools, [provider, previousScope])
    const after = coverageTotals(tools, [provider, native])
    return {
      ...evidence,
      previousUnion: before,
      expandedUnion: after,
      denominatorDelta: Object.fromEntries(
        Object.keys(before).map(metric => [
          metric,
          after[metric] - before[metric],
        ]),
      ),
    }
  }
  return evidence
}

export function providerCompatibility(root, mirror, coverage, versions, tools) {
  const native = JSON.parse(
    JSON.stringify(restoreCoveragePaths(coverage, mirror, root)),
  )
  const hashes = new Map(
    versions.map(version => [version.file, version.sha256]),
  )
  return {
    policy:
      'Retain original native and Vitest source locations. No statements, functions or branches are collapsed or excluded to align providers.',
    peers: ['strict-execution-coverage', 'extra-strict-execution-coverage'].map(
      directory => compareProvider(root, directory, native, hashes, tools),
    ),
  }
}

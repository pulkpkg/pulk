import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

import {
  ENDPOINT_RETRY_BACKOFF_MS,
  MAX_CHECK_PURL_BYTES,
  MAX_CHECK_REQUEST_BYTES,
  ORG_CHECKS_BASE_URL,
  PURL_API_BATCH_URL,
  PURL_MALWARE_CHECKS_URL,
  buildOrgChecksUrl,
  chunkCheckPurls,
  createEndpointAvailability,
  parseMalwareChecksResponse,
  parseOrgChecksResponse,
  partitionValidCheckPurls,
  purlEcosystem,
  validateOrgSlug,
} from './api-routes.mts'
import {
  FILTER_RESULT,
  FILTER_RETRY_BACKOFF_MS,
  MAX_WASM_FILTER_BYTES,
  MAX_WASM_FILTER_INPUT_LENGTH,
  PURL_MALWARE_FILTER_URL,
  createMalwareFilterLoader,
  isValidSha256Etag,
  loadWasmMalwareFilter,
  sha256Etag,
  writeFileAtomic,
} from './malware-filter.mts'

export {
  ENDPOINT_RETRY_BACKOFF_MS,
  FILTER_RESULT,
  FILTER_RETRY_BACKOFF_MS,
  MAX_CHECK_PURL_BYTES,
  MAX_CHECK_REQUEST_BYTES,
  MAX_WASM_FILTER_BYTES,
  MAX_WASM_FILTER_INPUT_LENGTH,
  ORG_CHECKS_BASE_URL,
  PURL_API_BATCH_URL,
  PURL_MALWARE_CHECKS_URL,
  PURL_MALWARE_FILTER_URL,
  buildOrgChecksUrl,
  chunkCheckPurls,
  createEndpointAvailability,
  createMalwareFilterLoader,
  isValidSha256Etag,
  loadWasmMalwareFilter,
  parseMalwareChecksResponse,
  parseOrgChecksResponse,
  partitionValidCheckPurls,
  purlEcosystem,
  sha256Etag,
  validateOrgSlug,
  writeFileAtomic,
}

export const PURL_MALWARE_BATCH_SIZE = 100
export const PURL_MALWARE_CACHE_TTL_MS = 60_000
export const PURL_MALWARE_TIMEOUT_MS = 10_000
export const PURL_API_MAX_RESPONSE_BYTES = 2_000_000
const CLEAN_CACHE_TTL_MS = 15 * 60_000
const ACTIONABLE_CACHE_TTL_MS = 5 * 60_000

export const PURL_RESULT_STATUS = Object.freeze({
  NO_KNOWN_MALWARE: 'no_known_malware',
  ALERTS_FOUND: 'alerts_found',
  UNKNOWN: 'unknown',
  ERROR: 'error',
})

export const RESULT_PRECEDENCE = Object.freeze({
  [PURL_RESULT_STATUS.NO_KNOWN_MALWARE]: 0,
  [PURL_RESULT_STATUS.ALERTS_FOUND]: 1,
  [PURL_RESULT_STATUS.UNKNOWN]: 2,
  [PURL_RESULT_STATUS.ERROR]: 3,
})

const PURL_SEMVER_RE =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/u
const API_CACHE_VERSION = 1
const API_CACHE_LIMIT = 2000

export function cacheFilePath(
  env = process.env,
  home = os.homedir(),
  scope = 'anon',
) {
  const root =
    env['XDG_CACHE_HOME'] || env['LOCALAPPDATA'] || path.join(home, '.cache')
  const filename =
    typeof scope === 'string' && scope.length > 0 && scope !== 'anon'
      ? `purl-cache-v1-${scope}.json`
      : 'purl-cache-v1.json'
  return path.join(root, 'pulk', 'security-scanner', filename)
}

export function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isClearResult(result) {
  return (
    result?.status === PURL_RESULT_STATUS.NO_KNOWN_MALWARE &&
    Array.isArray(result.reasonCodes) &&
    result.reasonCodes.length === 0 &&
    Array.isArray(result.findings) &&
    result.findings.length === 0 &&
    typeof result.inputPurl === 'string'
  )
}

export function isAlertResult(result) {
  return (
    result?.status === PURL_RESULT_STATUS.ALERTS_FOUND &&
    Array.isArray(result.findings) &&
    result.findings.length > 0 &&
    result.findings.every(
      finding =>
        isRecord(finding) &&
        typeof finding.code === 'string' &&
        typeof finding.type === 'string' &&
        ['error', 'warn'].includes(finding.action) &&
        typeof finding.description === 'string',
    )
  )
}

export function safeCachedResult(result) {
  return (
    result?.cacheable !== false &&
    (isClearResult(result) || isAlertResult(result))
  )
}

function resultPrecedence(status) {
  return Object.hasOwn(RESULT_PRECEDENCE, status)
    ? RESULT_PRECEDENCE[status]
    : -1
}

function mergeReasonCodes(previous, incoming) {
  return [
    ...new Set([
      ...(previous.reasonCodes ?? []),
      ...(incoming.reasonCodes ?? []),
    ]),
  ]
}

function mergeFindings(previous, incoming) {
  const findings = [...(previous.findings ?? []), ...(incoming.findings ?? [])]
  return [
    ...new Map(
      findings.map(finding => [
        `${finding.action}\0${finding.code}\0${finding.type}\0${finding.description}`,
        finding,
      ]),
    ).values(),
  ]
}

export function mergePurlResult(previous, incoming) {
  if (!previous) {
    return incoming
  }
  const status =
    resultPrecedence(previous.status) >= resultPrecedence(incoming.status)
      ? previous.status
      : incoming.status
  switch (status) {
    case PURL_RESULT_STATUS.ERROR:
    case PURL_RESULT_STATUS.UNKNOWN: {
      return {
        inputPurl: incoming.inputPurl,
        reasonCodes: mergeReasonCodes(previous, incoming),
        status,
      }
    }
    case PURL_RESULT_STATUS.ALERTS_FOUND: {
      const findings = mergeFindings(previous, incoming)
      return findings.length > 0
        ? {
            findings,
            inputPurl: incoming.inputPurl,
            status: PURL_RESULT_STATUS.ALERTS_FOUND,
          }
        : incoming
    }
    default: {
      return incoming
    }
  }
}

export function npmPackagePurl(name, version) {
  if (typeof name !== 'string' || !NPM_NAME_RE.test(name)) {
    throw new TypeError('Unsupported npm package name.')
  }
  if (typeof version !== 'string' || !PURL_SEMVER_RE.test(version)) {
    throw new TypeError(
      'An exact semantic version that has already resolved is required.',
    )
  }
  const encodedName = name.startsWith('@') ? `%40${name.slice(1)}` : name
  const encodedVersion = version.replaceAll('+', '%2B')
  return `pkg:npm/${encodedName}@${encodedVersion}`
}

export function responseReason(result) {
  const reasons = Array.isArray(result.reasonCodes)
    ? result.reasonCodes.filter(reason => typeof reason === 'string')
    : []
  return reasons.length > 0
    ? reasons.join(', ')
    : `status=${String(result?.status ?? 'invalid_response')}`
}

export function advisoryForPurlResult(packageInfo, result) {
  const packageName = `${packageInfo.name}@${packageInfo.version}`
  if (!isRecord(result)) {
    return {
      level: 'fatal',
      package: packageInfo.name,
      description: `Pulk received no valid malware result for ${packageName}.`,
    }
  }
  if (isClearResult(result)) {
    return undefined
  }
  if (isAlertResult(result)) {
    const findings = result.findings
    return {
      level: findings.some(finding => finding.action === 'error')
        ? 'fatal'
        : 'warn',
      package: packageInfo.name,
      description: findings
        .map(finding => {
          const lines = [`${finding.type}: ${finding.description}`]
          if (finding.notes) {
            lines.push(finding.notes)
          }
          if (finding.fix) {
            lines.push(`Fix: ${finding.fix}`)
          }
          return lines.join('\n')
        })
        .join('\n\n'),
    }
  }
  return {
    level: 'fatal',
    package: packageInfo.name,
    description: `Pulk could not establish a clean malware result for ${packageName} (${responseReason(result)}).`,
  }
}

export async function readLimitedBody(response) {
  const announcedSize = Number(response.headers?.get?.('content-length'))
  if (
    Number.isFinite(announcedSize) &&
    announcedSize > PURL_API_MAX_RESPONSE_BYTES
  ) {
    throw new Error('PURL API response exceeded the 2 MB limit.')
  }
  if (!response.body?.getReader) {
    const text = await response.text()
    if (
      new TextEncoder().encode(text).byteLength > PURL_API_MAX_RESPONSE_BYTES
    ) {
      throw new Error('PURL API response exceeded the 2 MB limit.')
    }
    return text
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    size += value.byteLength
    if (size > PURL_API_MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw new Error('PURL API response exceeded the 2 MB limit.')
    }
    text += decoder.decode(value, { stream: true })
  }
  return text + decoder.decode()
}

function alertNotes(props) {
  if (typeof props?.notes === 'string') {
    return props.notes
  }
  if (typeof props?.note === 'string') {
    return props.note
  }
  return undefined
}

function buildAlertFinding(alert) {
  const notes = alertNotes(alert.props)
  const fix =
    typeof alert.fix?.description === 'string'
      ? alert.fix.description
      : undefined
  return {
    action: alert.action,
    code: String(alert.key ?? alert.type ?? 'alert'),
    description:
      typeof alert.props?.description === 'string'
        ? alert.props.description
        : `${String(alert.type ?? 'security')} alert (${String(alert.severity ?? 'unknown')} severity)`,
    ...(notes !== undefined ? { notes } : {}),
    ...(fix !== undefined ? { fix } : {}),
    type: String(alert.type ?? 'security'),
  }
}

function parseNdjsonRecord(line, lineIndex) {
  let record
  try {
    record = JSON.parse(line)
  } catch {
    throw new Error(`PURL API record ${lineIndex} was invalid JSON.`)
  }
  if (!isRecord(record)) {
    throw new Error(`PURL API record ${lineIndex} was not an object.`)
  }
  return record
}

function artifactResultFromRecord(record, inputPurl, lineIndex) {
  if (!Array.isArray(record.alerts) || typeof record.type !== 'string') {
    throw new Error(`PURL API artifact ${lineIndex} was malformed.`)
  }
  const alerts = record.alerts.filter(isRecord)
  const incompleteAlert = alerts.find(alert =>
    ['pendingScan', 'notFound'].includes(alert.type),
  )
  const actionableAlerts = alerts.filter(alert =>
    ['error', 'warn'].includes(alert.action),
  )
  if (actionableAlerts.length > 0) {
    return {
      findings: actionableAlerts.map(buildAlertFinding),
      inputPurl,
      status: PURL_RESULT_STATUS.ALERTS_FOUND,
    }
  }
  if (incompleteAlert) {
    return {
      inputPurl,
      reasonCodes: [
        incompleteAlert.type === 'notFound'
          ? 'package_not_found'
          : 'coverage_incomplete',
      ],
      status: PURL_RESULT_STATUS.UNKNOWN,
    }
  }
  return {
    findings: [],
    inputPurl,
    reasonCodes: [],
    status: PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
  }
}

function parseBatchResults(body, purls) {
  const results = new Map()
  for (const [lineIndex, line] of body.split(/\r?\n/u).entries()) {
    if (line.trim() === '') {
      continue
    }
    const record = parseNdjsonRecord(line, lineIndex)
    if (record._type === 'summary') {
      continue
    }
    const errorRecord = record._type === 'purlError' ? record.value : undefined
    const inputPurl = errorRecord?.inputPurl ?? record.inputPurl
    if (typeof inputPurl !== 'string' || !purls.includes(inputPurl)) {
      throw new Error(`PURL API record ${lineIndex} did not match the request.`)
    }
    const nextResult = errorRecord
      ? {
          inputPurl,
          reasonCodes: [String(errorRecord.error ?? 'lookup_failed')],
          status: PURL_RESULT_STATUS.ERROR,
        }
      : artifactResultFromRecord(record, inputPurl, lineIndex)
    results.set(inputPurl, mergePurlResult(results.get(inputPurl), nextResult))
  }
  for (const purl of purls) {
    if (!results.has(purl)) {
      throw new Error(`PURL API returned no result for ${purl}.`)
    }
  }
  return results
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined
}

function computeCacheScope(token, orgSlug) {
  if (token && orgSlug) {
    return createHash('sha256')
      .update(`${token}\0${orgSlug}`)
      .digest('hex')
      .slice(0, 12)
  }
  if (token) {
    return createHash('sha256').update(token).digest('hex').slice(0, 12)
  }
  return 'anon'
}

function resolveEnvToken(env) {
  return (
    nonEmptyString(env['SOCKET_API_TOKEN']) ??
    nonEmptyString(env['SOCKET_API_KEY'])
  )
}

function resolveEnvOrgSlug(env) {
  return (
    nonEmptyString(env['PULK_ORG_SLUG']) ??
    nonEmptyString(env['SOCKET_CLI_ORG_SLUG']) ??
    nonEmptyString(env['SOCKET_ORG_SLUG'])
  )
}

function resolveClientAuthOptions(opts, env) {
  const useEnvDefaults = opts.env !== undefined || opts.fetch === undefined
  const token =
    opts.token !== undefined
      ? nonEmptyString(opts.token)
      : useEnvDefaults
        ? resolveEnvToken(env)
        : undefined
  const rawOrgSlug =
    opts.orgSlug !== undefined
      ? nonEmptyString(opts.orgSlug)
      : useEnvDefaults
        ? resolveEnvOrgSlug(env)
        : undefined
  return { rawOrgSlug, token, useEnvDefaults }
}

export function createPurlMalwareClient(options = {}) {
  const opts = { __proto__: null, ...options }
  const fetchImpl = opts.fetch ?? ((...args) => globalThis.fetch(...args))
  const now = opts.now ?? Date.now
  const env = opts.env ?? process.env
  const { rawOrgSlug, token, useEnvDefaults } = resolveClientAuthOptions(
    opts,
    env,
  )
  const cleanCacheTtlMs = opts.cacheTtlMs ?? CLEAN_CACHE_TTL_MS
  const actionableCacheTtlMs = opts.cacheTtlMs ?? ACTIONABLE_CACHE_TTL_MS
  const timeoutMs = opts.timeoutMs ?? PURL_MALWARE_TIMEOUT_MS
  const endpoint = opts.endpoint ?? PURL_API_BATCH_URL
  const filterUrl =
    opts.filterUrl === undefined
      ? opts.fetch === undefined
        ? PURL_MALWARE_FILTER_URL
        : null
      : opts.filterUrl
  const malwareChecksUrl =
    opts.malwareChecksUrl === undefined
      ? useEnvDefaults
        ? PURL_MALWARE_CHECKS_URL
        : null
      : opts.malwareChecksUrl
  const orgChecksBaseUrl = opts.orgChecksBaseUrl ?? ORG_CHECKS_BASE_URL
  const orgSlug = rawOrgSlug ? validateOrgSlug(rawOrgSlug) : undefined
  const cacheScope = computeCacheScope(token, orgSlug)
  const cachePath =
    opts.cachePath ?? cacheFilePath(env, os.homedir(), cacheScope)
  const filterCacheDir = opts.filterCacheDir ?? path.dirname(cachePath)
  const memoryCache = new Map()
  const filterLoader = createMalwareFilterLoader({
    cache: opts.cache,
    fetchImpl,
    filterCacheDir,
    filterUrl,
    now,
    timeoutMs,
  })
  const malwareChecksAvailability = createEndpointAvailability(now)
  // A proxy can receive the same artifact request from concurrent package
  // manager workers before the first verdict reaches the cache. Share the
  // in-flight check so that overlap does not multiply PURL API traffic.
  const inFlight = new Map()

  async function readDiskCache() {
    try {
      const text = await readFile(cachePath, 'utf8')
      if (text.length > 2_000_000) {
        return new Map()
      }
      const data = JSON.parse(text)
      if (
        !isRecord(data) ||
        data.version !== API_CACHE_VERSION ||
        !Array.isArray(data.entries)
      ) {
        return new Map()
      }
      const cache = new Map()
      const time = now()
      for (const entry of data.entries.slice(-API_CACHE_LIMIT)) {
        if (
          isRecord(entry) &&
          typeof entry.purl === 'string' &&
          Number.isFinite(entry.expiresAt) &&
          entry.expiresAt > time &&
          safeCachedResult(entry.result) &&
          entry.result.inputPurl === entry.purl
        ) {
          cache.set(entry.purl, entry)
        }
      }
      return cache
    } catch {
      return new Map()
    }
  }

  async function writeDiskCache() {
    const entries = [...memoryCache.values()]
      .filter(
        entry => entry.expiresAt > now() && safeCachedResult(entry.result),
      )
      .slice(-API_CACHE_LIMIT)
    try {
      await mkdir(path.dirname(cachePath), { recursive: true, mode: 0o700 })
      const tempPath = `${cachePath}.${process.pid}.${randomUUID()}.tmp`
      await writeFile(
        tempPath,
        JSON.stringify({ version: API_CACHE_VERSION, entries }),
        { encoding: 'utf8', mode: 0o600, flag: 'wx' },
      )
      await rename(tempPath, cachePath)
    } catch {
      // Cache persistence is an optimization. The live API decision remains
      // authoritative and must not be converted into a scan failure.
    }
  }

  async function postJsonRequest(url, bodyPayload, label, bearerToken) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const headers = {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'pulk-security-scanner/0.1.0',
        ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
      }
      const response = await fetchImpl(url, {
        body: JSON.stringify(bodyPayload),
        headers,
        method: 'POST',
        signal: controller.signal,
      })
      if (!response?.ok) {
        const err = new Error(
          `${label} returned HTTP ${response?.status ?? 'unknown'}.`,
        )
        err.status = response?.status
        throw err
      }
      try {
        return await readLimitedBody(response)
      } catch (error) {
        if (error instanceof Error && error.message.includes('2 MB limit')) {
          throw error
        }
        throw new Error(`${label} returned an unreadable response.`)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async function requestBatch(purls) {
    const url = new URL(endpoint)
    url.searchParams.set('alerts', 'true')
    url.searchParams.set('purlErrors', 'true')
    const socketApiOrigin =
      url.protocol === 'https:' && url.hostname === 'purl-api.socket.dev'
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const response = await fetchImpl(url, {
        headers: {
          accept: 'application/x-ndjson, application/json',
          'content-type': 'application/json',
          'user-agent': 'pulk-security-scanner/0.1.0',
          ...(socketApiOrigin && token
            ? { authorization: `Bearer ${token}` }
            : {}),
        },
        method: 'POST',
        body: JSON.stringify({ components: purls.map(purl => ({ purl })) }),
        signal: controller.signal,
      })
      if (!response?.ok) {
        throw new Error(
          `PURL malware API returned HTTP ${response?.status ?? 'unknown'}.`,
        )
      }
      let body
      try {
        body = await readLimitedBody(response)
      } catch (error) {
        if (error instanceof Error && error.message.includes('2 MB limit')) {
          throw error
        }
        throw new Error('PURL API returned an unreadable response.')
      }
      return parseBatchResults(body, purls)
    } finally {
      clearTimeout(timer)
    }
  }

  function claimInFlightChecks(unique) {
    const owned = []
    const ownedSet = new Set()
    const waiting = []
    for (const purl of unique) {
      const active = inFlight.get(purl)
      if (active) {
        waiting.push(active.promise.then(result => [purl, result]))
        continue
      }
      let resolve
      let reject
      const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
      })
      // An owner may be the only caller. Mark the shared rejection handled
      // locally while preserving it for any concurrent waiters.
      promise.catch(() => {})
      inFlight.set(purl, { promise, resolve, reject })
      owned.push(purl)
      ownedSet.add(purl)
    }
    return { owned, ownedSet, waiting }
  }

  function cacheTtlFor(result) {
    return result?.status === PURL_RESULT_STATUS.ALERTS_FOUND
      ? actionableCacheTtlMs
      : cleanCacheTtlMs
  }

  async function resolveCachedChecks(unique, ownedSet, results) {
    const orgPolicyActive = Boolean(token && orgSlug)
    const disk = opts.cache === false ? new Map() : await readDiskCache()
    const time = now()
    for (const [purl, entry] of disk) {
      if (
        !memoryCache.has(purl) ||
        memoryCache.get(purl).expiresAt < entry.expiresAt
      ) {
        memoryCache.set(purl, entry)
      }
    }
    const missing = []
    for (const purl of unique) {
      if (!ownedSet.has(purl)) {
        continue
      }
      const eco = purlEcosystem(purl)
      const bypassCache = orgPolicyActive && (eco === 'npm' || eco === 'pypi')
      const entry = memoryCache.get(purl)
      if (
        !bypassCache &&
        opts.cache !== false &&
        entry &&
        entry.expiresAt > time
      ) {
        results.set(purl, entry.result)
      } else {
        if (!bypassCache) {
          memoryCache.delete(purl)
        }
        missing.push(purl)
      }
    }
    return missing
  }

  function settlePurl(purl, result, results) {
    results.set(purl, result)
    const active = inFlight.get(purl)
    if (active) {
      active.resolve(result)
    }
    if (opts.cache !== false && safeCachedResult(result)) {
      memoryCache.set(purl, {
        expiresAt: now() + cacheTtlFor(result),
        purl,
        result,
      })
    }
  }

  async function fetchMissingBatches(missing, results) {
    const orgPolicyActive = Boolean(token && orgSlug)
    const orgPurls = []
    const malwarePurls = []
    const batchPurls = []

    for (const purl of missing) {
      const eco = purlEcosystem(purl)
      if (orgPolicyActive && (eco === 'npm' || eco === 'pypi')) {
        orgPurls.push(purl)
      } else if (
        !token &&
        eco === 'npm' &&
        malwareChecksUrl &&
        malwareChecksAvailability.isAvailable()
      ) {
        malwarePurls.push(purl)
      } else {
        batchPurls.push(purl)
      }
    }

    if (orgPurls.length > 0) {
      const { valid, invalidResults } = partitionValidCheckPurls(
        orgPurls,
        'Org policy API error',
      )
      for (const [purl, res] of invalidResults) {
        settlePurl(purl, res, results)
      }
      if (valid.length > 0) {
        const url = buildOrgChecksUrl(orgChecksBaseUrl, orgSlug)
        const socketApiOrigin =
          url.protocol === 'https:' && url.hostname === 'api.socket.dev'
        for (const chunk of chunkCheckPurls(valid)) {
          const text = await postJsonRequest(
            url,
            { packages: chunk.map(purl => ({ purl })) },
            'Org policy API',
            socketApiOrigin ? token : undefined,
          )
          const parsed = parseOrgChecksResponse(text, chunk, orgSlug)
          for (const purl of chunk) {
            settlePurl(purl, parsed.get(purl), results)
          }
        }
      }
    }

    if (malwarePurls.length > 0) {
      const { valid, invalidResults } = partitionValidCheckPurls(
        malwarePurls,
        'Malware checks API error',
      )
      for (const [purl, res] of invalidResults) {
        settlePurl(purl, res, results)
      }
      const chunks = chunkCheckPurls(valid)
      for (let i = 0; i < chunks.length; i += 1) {
        const chunk = chunks[i]
        try {
          const text = await postJsonRequest(
            malwareChecksUrl,
            { packages: chunk.map(purl => ({ purl })) },
            'Malware checks API',
            undefined,
          )
          malwareChecksAvailability.markAvailable()
          const { results: found, unsupported } = parseMalwareChecksResponse(
            text,
            chunk,
          )
          for (const [purl, res] of found) {
            settlePurl(purl, res, results)
          }
          batchPurls.push(...unsupported)
        } catch (error) {
          if (
            error?.status === 404 ||
            error?.status === 405 ||
            error?.status === 501
          ) {
            malwareChecksAvailability.markUnavailable()
            for (let j = i; j < chunks.length; j += 1) {
              batchPurls.push(...chunks[j])
            }
            break
          }
          throw error
        }
      }
    }

    for (
      let start = 0;
      start < batchPurls.length;
      start += PURL_MALWARE_BATCH_SIZE
    ) {
      const batch = batchPurls.slice(start, start + PURL_MALWARE_BATCH_SIZE)
      const batchResults = await requestBatch(batch)
      for (const purl of batch) {
        settlePurl(purl, batchResults.get(purl), results)
      }
    }
  }

  return Object.freeze({
    async check(purls) {
      if (
        !Array.isArray(purls) ||
        purls.some(purl => typeof purl !== 'string')
      ) {
        throw new TypeError('PURL checks require an array of strings.')
      }
      if (purls.length === 0) {
        return new Map()
      }

      const unique = [...new Set(purls)]
      const { owned, ownedSet, waiting } = claimInFlightChecks(unique)
      try {
        const results = new Map()
        const missing = await resolveCachedChecks(unique, ownedSet, results)
        let batchMissing = missing
        if (missing.length > 0 && filterUrl && !token) {
          const filterEligible = missing.filter(
            purl =>
              purlEcosystem(purl) === 'npm' &&
              purl.length > 0 &&
              purl.length <= MAX_CHECK_PURL_BYTES,
          )
          if (filterEligible.length > 0) {
            const filter = await filterLoader.getFilter()
            if (filter) {
              const filterSet = new Set(filterEligible)
              batchMissing = []
              const expiresAt = now() + cleanCacheTtlMs
              for (const purl of missing) {
                if (
                  filterSet.has(purl) &&
                  filter.checkPurl(purl) === FILTER_RESULT.NO_FILTER_MATCH
                ) {
                  const clearResult = {
                    inputPurl: purl,
                    status: PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
                    reasonCodes: [],
                    findings: [],
                  }
                  results.set(purl, clearResult)
                  if (opts.cache !== false) {
                    memoryCache.set(purl, {
                      purl,
                      expiresAt,
                      result: clearResult,
                    })
                  }
                } else {
                  batchMissing.push(purl)
                }
              }
            }
          }
        }
        await fetchMissingBatches(batchMissing, results)
        for (const purl of owned) {
          const active = inFlight.get(purl)
          if (active) {
            const result = results.get(purl)
            if (result !== undefined) {
              active.resolve(result)
            }
            inFlight.delete(purl)
          }
        }
        if (opts.cache !== false && missing.length > 0) {
          await writeDiskCache()
        }
        const shared = await Promise.all(waiting)
        for (const [purl, result] of shared) {
          results.set(purl, result)
        }
        return new Map(purls.map(purl => [purl, results.get(purl)]))
      } catch (error) {
        for (const purl of owned) {
          const active = inFlight.get(purl)
          if (active) {
            active.reject(error)
            inFlight.delete(purl)
          }
        }
        throw error
      }
    },
  })
}

function prepareCheckedPackages(packages, advisories) {
  const checked = []
  for (const pkg of packages) {
    try {
      checked.push({
        packageInfo: pkg,
        purl: npmPackagePurl(pkg?.name, pkg?.version),
      })
    } catch (error) {
      advisories.push({
        level: 'fatal',
        package: typeof pkg?.name === 'string' ? pkg.name : '(unknown package)',
        description: `Pulk cannot verify this package with the npm malware service: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
  return checked
}

export function createSecurityScanner(options = {}) {
  const opts = { __proto__: null, ...options }
  const fixedClient = opts.client
  let cachedKey
  let cachedClient

  function resolveClient() {
    if (fixedClient) {
      return fixedClient
    }
    const env = opts.env ?? process.env
    const { rawOrgSlug, token } = resolveClientAuthOptions(opts, env)
    const cacheEnvKey =
      opts.cachePath === undefined
        ? `${env['XDG_CACHE_HOME'] ?? ''}\0${env['LOCALAPPDATA'] ?? ''}`
        : ''
    const key = `${token ?? ''}\0${rawOrgSlug ?? ''}\0${cacheEnvKey}`
    if (cachedClient && cachedKey === key) {
      return cachedClient
    }
    cachedClient = createPurlMalwareClient({
      ...opts,
      orgSlug: rawOrgSlug ?? '',
      token: token ?? '',
    })
    cachedKey = key
    return cachedClient
  }

  return Object.freeze({
    version: '1',
    async scan(input) {
      if (!Array.isArray(input?.packages)) {
        return [
          {
            level: 'fatal',
            package: '(request)',
            description:
              'Pulk received an invalid package list for malware scanning.',
          },
        ]
      }
      const advisories = []
      const checked = prepareCheckedPackages(input.packages, advisories)
      if (checked.length === 0) {
        return advisories
      }
      let results
      try {
        results = await resolveClient().check(checked.map(entry => entry.purl))
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        for (const { packageInfo } of checked) {
          advisories.push({
            level: 'fatal',
            package: packageInfo.name,
            description: `Pulk malware lookup failed; package safety is unknown: ${detail}`,
          })
        }
        return advisories
      }
      for (const { packageInfo, purl } of checked) {
        const advisory = advisoryForPurlResult(packageInfo, results.get(purl))
        if (advisory) {
          advisories.push(advisory)
        }
      }
      return advisories
    },
  })
}

export const scanner = createSecurityScanner()

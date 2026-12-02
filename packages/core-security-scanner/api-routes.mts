export const PURL_API_BATCH_URL = 'https://purl-api.socket.dev/batch'
export const PURL_MALWARE_CHECKS_URL =
  'https://purl-api.socket.dev/v1/packages/malware/checks'
export const ORG_CHECKS_BASE_URL = 'https://api.socket.dev'
export const MAX_CHECK_PURL_BYTES = 2048
export const MAX_CHECK_REQUEST_BYTES = 256 * 1024
export const ENDPOINT_RETRY_BACKOFF_MS = 60_000

const PURL_RESULT_STATUS = Object.freeze({
  NO_KNOWN_MALWARE: 'no_known_malware',
  ALERTS_FOUND: 'alerts_found',
  UNKNOWN: 'unknown',
  ERROR: 'error',
})

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function purlEcosystem(purl) {
  if (typeof purl !== 'string' || !purl.startsWith('pkg:')) {
    return 'other'
  }
  const slashIndex = purl.indexOf('/', 4)
  if (slashIndex === -1) {
    return 'other'
  }
  const eco = purl.slice(4, slashIndex).toLowerCase()
  if (eco === 'npm' || eco === 'pypi') {
    return eco
  }
  return 'other'
}

export function validateOrgSlug(raw) {
  if (typeof raw !== 'string') {
    throw new Error(`Invalid Socket organization slug: ${String(raw)}`)
  }
  const slug = raw.trim()
  if (
    slug.length === 0 ||
    slug === '.' ||
    slug === '..' ||
    slug.length > 256 ||
    /[\x00-\x20\x7f/\\?#%]/u.test(slug)
  ) {
    throw new Error(`Invalid Socket organization slug: ${JSON.stringify(raw)}`)
  }
  return slug
}

export function buildOrgChecksUrl(baseUrl, orgSlug) {
  const slug = validateOrgSlug(orgSlug)
  const url = new URL(baseUrl)
  const basePath = url.pathname.endsWith('/')
    ? url.pathname.slice(0, -1)
    : url.pathname
  url.pathname = `${basePath}/v1/orgs/${slug}/packages/checks`
  return url
}

export function partitionValidCheckPurls(purls, apiLabel) {
  const encoder = new TextEncoder()
  const valid = []
  const invalidResults = new Map()
  for (const purl of purls) {
    const byteLen = encoder.encode(purl).byteLength
    if (byteLen === 0 || byteLen > MAX_CHECK_PURL_BYTES) {
      invalidResults.set(purl, {
        cacheable: false,
        inputPurl: purl,
        reasonCodes: [
          `${apiLabel}: PURL length must be 1..=${MAX_CHECK_PURL_BYTES} bytes`,
        ],
        status: PURL_RESULT_STATUS.ERROR,
      })
    } else {
      valid.push(purl)
    }
  }
  return { valid, invalidResults }
}

export function chunkCheckPurls(
  purls,
  maxItems = 100,
  maxBytes = MAX_CHECK_REQUEST_BYTES,
) {
  const ENVELOPE_BYTES = 15
  const ENTRY_OVERHEAD_BYTES = 9
  const chunks = []
  let start = 0
  while (start < purls.length) {
    let end = start
    let bytes = ENVELOPE_BYTES
    while (end < purls.length && end - start < maxItems) {
      const purlJsonLen = JSON.stringify(purls[end]).length
      const entryBytes =
        ENTRY_OVERHEAD_BYTES + purlJsonLen + (end > start ? 1 : 0)
      if (end > start && bytes + entryBytes > maxBytes) {
        break
      }
      bytes += entryBytes
      end += 1
    }
    chunks.push(purls.slice(start, end))
    start = end
  }
  return chunks
}

export function createEndpointAvailability(now = Date.now) {
  let state = { kind: 'available' }
  return Object.freeze({
    isAvailable() {
      return state.kind === 'available' || now() >= state.retryAtMs
    },
    markAvailable() {
      state = { kind: 'available' }
    },
    markUnavailable() {
      state = { kind: 'backing_off', retryAtMs: now() + ENDPOINT_RETRY_BACKOFF_MS }
    },
  })
}

function formatMalwareFindings(findings, reasonCodes) {
  const parts = []
  for (const finding of findings) {
    if (!isRecord(finding)) {
      continue
    }
    const code =
      typeof finding.code === 'string' && finding.code.length > 0
        ? finding.code
        : undefined
    const scope =
      typeof finding.scope === 'string' && finding.scope.length > 0
        ? finding.scope
        : undefined
    const url =
      typeof finding.url === 'string' && finding.url.length > 0
        ? finding.url
        : undefined
    const description = [finding.description, finding.message].find(
      v => typeof v === 'string' && v.trim().length > 0,
    )?.trim()
    if (code && scope && url) {
      parts.push(`${code} (${scope}): ${url}`)
    } else if (code && scope) {
      parts.push(`${code} (${scope})`)
    } else if (code && url) {
      parts.push(`${code}: ${url}`)
    } else if (description) {
      parts.push(description)
    } else if (code) {
      parts.push(code)
    }
  }
  if (parts.length > 0) {
    return parts.join('; ')
  }
  const codes = reasonCodes.filter(c => typeof c === 'string' && c.length > 0)
  return codes.length > 0 ? codes.join(', ') : 'confirmed malware'
}

export function parseMalwareChecksResponse(body, requested) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('Malware checks API error: invalid JSON response')
  }
  if (!isRecord(parsed) || parsed.context?.reuse !== 'none') {
    throw new Error(
      'Malware checks API error: missing or invalid context.reuse',
    )
  }
  if (!Array.isArray(parsed.results)) {
    throw new Error('Malware checks API error: missing results array')
  }
  if (parsed.results.length !== requested.length) {
    throw new Error(
      'Malware checks API error: result count did not match request',
    )
  }

  const results = new Map()
  const unsupported = []
  for (let idx = 0; idx < parsed.results.length; idx += 1) {
    const item = parsed.results[idx]
    const expectedPurl = requested[idx]
    if (
      !isRecord(item) ||
      item.index !== idx ||
      item.inputPurl !== expectedPurl
    ) {
      throw new Error(
        'Malware checks API error: response did not match the requested PURL',
      )
    }
    if (!Array.isArray(item.findings)) {
      throw new Error('Malware checks API error: missing findings array')
    }
    if (!Array.isArray(item.reasonCodes)) {
      throw new Error('Malware checks API error: missing reasonCodes array')
    }
    if (typeof item.status !== 'string') {
      throw new Error('Malware checks API error: missing status')
    }

    switch (item.status) {
      case 'confirmed_malware': {
        results.set(expectedPurl, {
          cacheable: false,
          findings: [
            {
              action: 'error',
              code: 'malware',
              description: formatMalwareFindings(
                item.findings,
                item.reasonCodes,
              ),
              type: 'malware',
            },
          ],
          inputPurl: expectedPurl,
          status: PURL_RESULT_STATUS.ALERTS_FOUND,
        })
        break
      }
      case 'no_known_malware': {
        if (item.findings.length > 0) {
          results.set(expectedPurl, {
            cacheable: false,
            findings: [
              {
                action: 'error',
                code: 'malware',
                description: formatMalwareFindings(
                  item.findings,
                  item.reasonCodes,
                ),
                type: 'malware',
              },
            ],
            inputPurl: expectedPurl,
            status: PURL_RESULT_STATUS.ALERTS_FOUND,
          })
        } else {
          results.set(expectedPurl, {
            cacheable: false,
            findings: [],
            inputPurl: expectedPurl,
            reasonCodes: [],
            status: PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
          })
        }
        break
      }
      case 'unsupported': {
        unsupported.push(expectedPurl)
        break
      }
      case 'unknown':
      case 'error': {
        const codes = item.reasonCodes.filter(
          c => typeof c === 'string' && c.length > 0,
        )
        results.set(expectedPurl, {
          cacheable: false,
          inputPurl: expectedPurl,
          reasonCodes:
            codes.length > 0 ? codes : ['incomplete_malware_verdict'],
          status:
            item.status === 'error'
              ? PURL_RESULT_STATUS.ERROR
              : PURL_RESULT_STATUS.UNKNOWN,
        })
        break
      }
      default: {
        throw new Error(
          `Malware checks API error: unknown status ${item.status}`,
        )
      }
    }
  }
  return { results, unsupported }
}

function formatOrgReasons(reasons) {
  const parts = []
  for (const reason of reasons) {
    if (typeof reason === 'string') {
      const trimmed = reason.trim()
      if (trimmed.length > 0) {
        parts.push(trimmed)
      }
      continue
    }
    if (!isRecord(reason)) {
      continue
    }
    const code =
      typeof reason.code === 'string' && reason.code.trim().length > 0
        ? reason.code.trim()
        : undefined
    const alertType = [reason.alertType, reason.type]
      .find(v => typeof v === 'string' && v.trim().length > 0)
      ?.trim()
    const label =
      code && alertType && code !== alertType
        ? `${code} (${alertType})`
        : (code ?? alertType)
    const message = [reason.message, reason.description, reason.detail]
      .find(v => typeof v === 'string' && v.trim().length > 0)
      ?.trim()
    if (label && message) {
      parts.push(`${label}: ${message}`)
    } else if (message) {
      parts.push(message)
    } else if (label) {
      parts.push(label)
    }
  }
  return parts.join('; ')
}

function formatIncompleteOrgVerdict(
  action,
  status,
  coverageComplete,
  coverageReason,
  freshnessState,
  reasons,
) {
  const signals = [`action=${action}`, `status=${status}`]
  if (!coverageComplete) {
    signals.push(
      coverageReason ? `coverage=${coverageReason}` : 'coverage=incomplete',
    )
  } else if (coverageReason) {
    signals.push(`coverage=${coverageReason}`)
  }
  if (freshnessState !== 'current') {
    signals.push(`freshness=${freshnessState}`)
  }
  const reasonText = formatOrgReasons(reasons)
  return reasonText.length > 0
    ? `incomplete org policy verdict (${signals.join(', ')}; ${reasonText})`
    : `incomplete org policy verdict (${signals.join(', ')})`
}

export function parseOrgChecksResponse(body, requested, expectedOrgSlug) {
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new Error('Org policy API error: invalid JSON response')
  }
  if (!isRecord(parsed) || !isRecord(parsed.context)) {
    throw new Error('Org policy API error: missing context object')
  }
  if (parsed.context.mode !== 'organization') {
    throw new Error('Org policy API error: unexpected context.mode')
  }
  if (
    typeof parsed.context.organizationSlug !== 'string' ||
    parsed.context.organizationSlug.toLowerCase() !==
      expectedOrgSlug.toLowerCase()
  ) {
    throw new Error(
      'Org policy API error: response organization did not match requested organization',
    )
  }
  if (!Array.isArray(parsed.results)) {
    throw new Error('Org policy API error: missing results array')
  }
  if (parsed.results.length !== requested.length) {
    throw new Error(
      'Org policy API error: result count did not match request',
    )
  }

  const results = new Map()
  for (let idx = 0; idx < parsed.results.length; idx += 1) {
    const item = parsed.results[idx]
    const expectedPurl = requested[idx]
    if (
      !isRecord(item) ||
      item.index !== idx ||
      item.inputPurl !== expectedPurl
    ) {
      throw new Error(
        'Org policy API error: response did not match the requested PURL',
      )
    }
    if (typeof item.status !== 'string') {
      throw new Error('Org policy API error: missing status')
    }
    if (typeof item.action !== 'string') {
      throw new Error('Org policy API error: missing action')
    }
    if (!Array.isArray(item.reasons)) {
      throw new Error('Org policy API error: missing reasons array')
    }
    if (!isRecord(item.coverage)) {
      throw new Error('Org policy API error: missing coverage object')
    }
    if (typeof item.coverage.complete !== 'boolean') {
      throw new Error('Org policy API error: missing coverage.complete')
    }
    let coverageReason
    if (item.coverage.reason !== undefined && item.coverage.reason !== null) {
      if (typeof item.coverage.reason !== 'string') {
        throw new Error('Org policy API error: malformed coverage.reason')
      }
      const trimmed = item.coverage.reason.trim()
      if (trimmed.length > 0) {
        coverageReason = trimmed
      }
    }
    if (typeof item.freshness?.state !== 'string') {
      throw new Error('Org policy API error: missing freshness.state')
    }

    const complete =
      item.status === 'complete' &&
      item.coverage.complete &&
      coverageReason === undefined &&
      item.freshness.state === 'current'

    switch (item.action) {
      case 'block': {
        const detail =
          formatOrgReasons(item.reasons) || 'blocked by organization policy'
        results.set(expectedPurl, {
          cacheable: false,
          findings: [
            {
              action: 'error',
              code: 'org_policy',
              description: detail,
              type: 'policy',
            },
          ],
          inputPurl: expectedPurl,
          status: PURL_RESULT_STATUS.ALERTS_FOUND,
        })
        break
      }
      case 'allow':
      case 'monitor':
      case 'warn': {
        if (!complete) {
          results.set(expectedPurl, {
            cacheable: false,
            inputPurl: expectedPurl,
            reasonCodes: [
              formatIncompleteOrgVerdict(
                item.action,
                item.status,
                item.coverage.complete,
                coverageReason,
                item.freshness.state,
                item.reasons,
              ),
            ],
            status: PURL_RESULT_STATUS.UNKNOWN,
          })
        } else if (item.action === 'warn') {
          const detail =
            formatOrgReasons(item.reasons) || 'warning from organization policy'
          results.set(expectedPurl, {
            cacheable: false,
            findings: [
              {
                action: 'warn',
                code: 'org_policy',
                description: detail,
                type: 'policy',
              },
            ],
            inputPurl: expectedPurl,
            status: PURL_RESULT_STATUS.ALERTS_FOUND,
          })
        } else {
          results.set(expectedPurl, {
            cacheable: false,
            findings: [],
            inputPurl: expectedPurl,
            reasonCodes: [],
            status: PURL_RESULT_STATUS.NO_KNOWN_MALWARE,
          })
        }
        break
      }
      case 'indeterminate': {
        results.set(expectedPurl, {
          cacheable: false,
          inputPurl: expectedPurl,
          reasonCodes: [
            formatIncompleteOrgVerdict(
              item.action,
              item.status,
              item.coverage.complete,
              coverageReason,
              item.freshness.state,
              item.reasons,
            ),
          ],
          status: PURL_RESULT_STATUS.UNKNOWN,
        })
        break
      }
      default: {
        throw new Error(`Org policy API error: unknown action ${item.action}`)
      }
    }
  }
  return results
}

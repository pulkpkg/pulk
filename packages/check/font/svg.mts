/**
 * @file Zero-execution OpenType `SVG ` table scanner with bounded gzip
 *   decompression, UTF-16/NUL normalization, 2-pass XML entity decoding, CSS
 *   backslash-hex unescaping, SMIL/SVG Tiny `<handler>`/`<?xml-stylesheet?>`
 *   detection, and cap-overflow flagging.
 */

import { gunzipSync } from 'node:zlib'

import {
  MAX_DECOMPRESSED_TABLE_BYTES,
  readU16BE,
  readU32BE,
} from './container.mts'

export const MAX_SVG_DOCS = 4096
const MAX_SVG_DOC_BYTES = 4 * 1024 * 1024

const SAFE_XML_NS_URLS = [
  'http://www.w3.org/2000/svg',
  'https://www.w3.org/2000/svg',
  'http://www.w3.org/1999/xlink',
  'https://www.w3.org/1999/xlink',
  'http://www.w3.org/1999/xhtml',
  'http://www.w3.org/2000/xmlns/',
  'http://www.w3.org/xml/1998/namespace',
] as const

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
  colon: ':',
  tab: '\t',
  newline: '\n',
}

export interface SvgTableSummary {
  present: boolean
  byteSize: number
  documentCount: number
  hasScript: boolean
  hasEventHandler: boolean
  hasForeignObject: boolean
  hasJavascriptUri: boolean
  hasExternalRef: boolean
  capOverflow: boolean
}

export interface SvgInspectionResult {
  readonly summary: SvgTableSummary
  readonly decompressionBomb: string | null
}

export function emptySvgSummary(): SvgTableSummary {
  return {
    present: false,
    byteSize: 0,
    documentCount: 0,
    hasScript: false,
    hasEventHandler: false,
    hasForeignObject: false,
    hasJavascriptUri: false,
    hasExternalRef: false,
    capOverflow: false,
  }
}

const SVG_SCRIPT_OR_HANDLER_RE =
  /<(?:[a-z0-9_.-]+:)?(?:script|handler)(?:[\s/>]|$)/iu
const SVG_FOREIGN_OBJECT_RE = /<(?:[a-z0-9_.-]+:)?foreignobject(?:[\s/>]|$)/iu
const SVG_DANGEROUS_URI_RE =
  /(?:^|[^a-z0-9])(?:(?:javascript|vbscript)\s*:|data\s*:\s*(?:text\/html|image\/svg\+xml))/iu
const SVG_HREF_SRC_RE =
  /(?:^|[^a-z0-9])(?:href|src)\s*=\s*['"]?\s*((?:https?|ftp):\/\/[^\s'"<>]+|\/\/[^\s'"<>]+)/giu
const SVG_CSS_URL_RE = /url\(\s*['"]?\s*(?:(?:https?|ftp):\/\/|\/\/)/iu
const SVG_CSS_IMPORT_RE = /@import\s*['"]?\s*(?:(?:https?|ftp):\/\/|\/\/)/iu
const SVG_EXTERNAL_DTD_RE =
  /<!(?:entity|doctype)[^>]*\b(?:system|public)\b[^>]*(?:https?|file|ftp):\/\//iu
const XML_ENTITY_RE =
  /&(?:#x([0-9a-f]{1,64});?|#([0-9]{1,64});?|([a-z]{2,10});)/giu
const CSS_ESCAPE_RE =
  /\\(?:\r\n|[\n\r\f]|([0-9a-f]{1,6})(?:\r\n|[ \t\n\r\f])?|([\s\S]))/giu
const XML_STYLESHEET_RE = /<\?xml-stylesheet(?=[\s?]|$)([\s\S]*?)(?:\?>|$)/giu
const EVENT_NAME_RE = /^on[a-z]{2,}$/u
const SMIL_SCHEME_RE = /^(?:javascript|vbscript|data)\s*:/u

function decodeUtf16BE(bytes: Uint8Array): string {
  const evenLen = bytes.length - (bytes.length % 2)
  const swapped = Buffer.alloc(evenLen)
  for (let i = 0; i < evenLen; i += 2) {
    swapped[i] = bytes[i + 1]!
    swapped[i + 1] = bytes[i]!
  }
  return swapped.toString('utf16le')
}

function decodeSvgText(payload: Uint8Array): string {
  let raw: string
  if (payload.length >= 2 && payload[0] === 0xff && payload[1] === 0xfe) {
    raw = Buffer.from(
      payload.buffer,
      payload.byteOffset + 2,
      payload.byteLength - 2,
    ).toString('utf16le')
  } else if (
    payload.length >= 2 &&
    payload[0] === 0xfe &&
    payload[1] === 0xff
  ) {
    raw = decodeUtf16BE(payload.subarray(2))
  } else {
    raw = Buffer.from(
      payload.buffer,
      payload.byteOffset,
      payload.byteLength,
    ).toString('utf8')
  }
  return raw.replaceAll('\0', '')
}

function toAsciiLower(text: string): string {
  let out = ''
  for (let i = 0, { length } = text; i < length; i += 1) {
    const code = text.charCodeAt(i)
    out +=
      code >= 0x41 && code <= 0x5a ? String.fromCharCode(code + 32) : text[i]!
  }
  return out
}

function decodeNumericEntity(
  digits: string,
  radix: 10 | 16,
  maxSignificantLen: number,
  fallback: string,
): string {
  const trimmed = digits.replace(/^0+/u, '')
  if (trimmed.length > maxSignificantLen) {
    return fallback
  }
  const code = trimmed.length === 0 ? 0 : Number.parseInt(trimmed, radix)
  return code >= 0 &&
    code <= 0x10_ff_ff &&
    !(code >= 0xd8_00 && code <= 0xdf_ff)
    ? String.fromCodePoint(code)
    : fallback
}

function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) {
    return text
  }
  return text.replaceAll(
    XML_ENTITY_RE,
    (match, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        return decodeNumericEntity(hex, 16, 6, match)
      }
      if (dec !== undefined) {
        return decodeNumericEntity(dec, 10, 7, match)
      }
      if (named !== undefined) {
        return NAMED_XML_ENTITIES[named.toLowerCase()] ?? match
      }
      return match
    },
  )
}

function decodeCssEscapes(text: string): string {
  if (!text.includes('\\')) {
    return text
  }
  return text.replaceAll(
    CSS_ESCAPE_RE,
    (_match, hex?: string, literal?: string) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16)
        if (
          code > 0 &&
          code <= 0x10_ff_ff &&
          !(code >= 0xd8_00 && code <= 0xdf_ff)
        ) {
          return String.fromCodePoint(code)
        }
        return ''
      }
      return literal ?? ''
    },
  )
}

function stripAsciiControlChars(text: string): string {
  let out = ''
  for (let i = 0, { length } = text; i < length; i += 1) {
    const code = text.charCodeAt(i)
    if (code > 0x1f && code !== 0x7f) {
      out += text[i]
    }
  }
  return out
}

function isSafeXmlNamespaceUrl(url: string): boolean {
  for (const ns of SAFE_XML_NS_URLS) {
    if (url.startsWith(ns)) {
      const next = url[ns.length]
      if (
        next === undefined ||
        next === '"' ||
        next === "'" ||
        next === ' ' ||
        next === '\t' ||
        next === '\r' ||
        next === '\n' ||
        next === '>' ||
        next === '/'
      ) {
        return true
      }
    }
  }
  return false
}

function hasExternalUrlPrefix(value: string): boolean {
  return (
    value.startsWith('http://') ||
    value.startsWith('https://') ||
    value.startsWith('//') ||
    value.startsWith('ftp://')
  )
}

function isAsciiWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  )
}

function isTagNameChar(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f ||
    code === 0x2d ||
    code === 0x2e ||
    code === 0x3a
  )
}

function findTagEnd(lower: string, start: number): number {
  let quote = 0
  for (let i = start, { length } = lower; i < length; i += 1) {
    const c = lower.charCodeAt(i)
    if (quote !== 0) {
      if (c === quote) {
        quote = 0
      }
    } else if (c === 0x22 || c === 0x27) {
      quote = c
    } else if (c === 0x3e) {
      return i
    }
  }
  return lower.length
}

function readAttrValue(
  tagBody: string,
  start: number,
): readonly [string, number] {
  const { length } = tagBody
  const first = tagBody.charCodeAt(start)
  if (first === 0x22 || first === 0x27) {
    let i = start + 1
    const valStart = i
    while (i < length && tagBody.charCodeAt(i) !== first) {
      i += 1
    }
    const val = tagBody.slice(valStart, i)
    return [val, i < length ? i + 1 : i]
  }
  let i = start
  while (i < length) {
    const c = tagBody.charCodeAt(i)
    if (isAsciiWhitespace(c) || c === 0x3e || c === 0x3f) {
      break
    }
    i += 1
  }
  const raw = tagBody.slice(start, i)
  const val = i === length && raw.endsWith('/') ? raw.slice(0, -1) : raw
  return [val, i]
}

function skipWs(text: string, start: number): number {
  let i = start
  const { length } = text
  while (i < length && isAsciiWhitespace(text.charCodeAt(i))) {
    i += 1
  }
  return i
}

function skipWsAndSlashes(text: string, start: number): number {
  let i = start
  const { length } = text
  while (
    i < length &&
    (isAsciiWhitespace(text.charCodeAt(i)) || text.charCodeAt(i) === 0x2f)
  ) {
    i += 1
  }
  return i
}

function isAttrNameStop(c: number): boolean {
  return (
    isAsciiWhitespace(c) || c === 0x3d || c === 0x3e || c === 0x2f || c === 0x3f
  )
}

function readAttrName(
  tagBody: string,
  start: number,
): readonly [string, number] {
  let i = start
  const { length } = tagBody
  while (i < length && !isAttrNameStop(tagBody.charCodeAt(i))) {
    i += 1
  }
  return [tagBody.slice(start, i), i]
}

function parseTagAttributes(tagBody: string): Array<readonly [string, string]> {
  const attrs: Array<readonly [string, string]> = []
  const { length } = tagBody
  let i = 0
  while (i < length) {
    i = skipWsAndSlashes(tagBody, i)
    if (i >= length) {
      break
    }
    const [name, afterName] = readAttrName(tagBody, i)
    i = skipWs(tagBody, afterName)
    if (i >= length || tagBody.charCodeAt(i) !== 0x3d) {
      i = afterName === i && name.length === 0 ? i + 1 : i
      continue
    }
    i = skipWs(tagBody, i + 1)
    if (i >= length) {
      break
    }
    const [val, nextIdx] = readAttrValue(tagBody, i)
    i = nextIdx
    if (name.length > 0) {
      attrs.push([name, val])
    }
  }
  return attrs
}

function hasInlineEventHandler(lower: string): boolean {
  const { length } = lower
  let i = 0
  while (i < length) {
    const abs = lower.indexOf('<', i)
    if (abs === -1) {
      break
    }
    const tagEnd = findTagEnd(lower, abs + 1)
    let cursor = abs + 1
    if (cursor < tagEnd) {
      const first = lower.charCodeAt(cursor)
      if (first >= 0x61 && first <= 0x7a) {
        while (cursor < tagEnd && isTagNameChar(lower.charCodeAt(cursor))) {
          cursor += 1
        }
        for (const [attrName] of parseTagAttributes(
          lower.slice(cursor, tagEnd),
        )) {
          if (EVENT_NAME_RE.test(attrName)) {
            return true
          }
        }
      }
    }
    i = Math.min(tagEnd + 1, length)
  }
  return false
}

function hasExternalReference(text: string): boolean {
  SVG_HREF_SRC_RE.lastIndex = 0
  let match = SVG_HREF_SRC_RE.exec(text)
  while (match !== null) {
    const url = (match[1] ?? '').toLowerCase()
    if (!isSafeXmlNamespaceUrl(url)) {
      return true
    }
    match = SVG_HREF_SRC_RE.exec(text)
  }
  return (
    SVG_CSS_URL_RE.test(text) ||
    SVG_CSS_IMPORT_RE.test(text) ||
    SVG_EXTERNAL_DTD_RE.test(text)
  )
}

function hasXmlStylesheetExternal(lower: string): boolean {
  if (!lower.includes('<?xml-stylesheet')) {
    return false
  }
  XML_STYLESHEET_RE.lastIndex = 0
  let match = XML_STYLESHEET_RE.exec(lower)
  while (match !== null) {
    for (const [name, value] of parseTagAttributes(match[1] ?? '')) {
      if (name === 'href') {
        const trimmed = value.trim()
        if (trimmed.length > 0 && !trimmed.startsWith('#')) {
          return true
        }
      }
    }
    match = XML_STYLESHEET_RE.exec(lower)
  }
  return false
}

function isSmilValueAttr(name: string): boolean {
  return (
    name === 'href' ||
    name.endsWith(':href') ||
    name === 'src' ||
    name === 'from' ||
    name === 'to' ||
    name === 'values'
  )
}

function scanSmilAttrValues(val: string, summary: SvgTableSummary): void {
  for (const part of val.split(';')) {
    const item = part.trim()
    if (SMIL_SCHEME_RE.test(item)) {
      summary.hasJavascriptUri = true
    }
    if (hasExternalUrlPrefix(item) && !isSafeXmlNamespaceUrl(item)) {
      summary.hasExternalRef = true
    }
  }
}

function scanSmilTagBody(body: string, summary: SvgTableSummary): void {
  for (const [name, val] of parseTagAttributes(body)) {
    if (name === 'attributename') {
      if (EVENT_NAME_RE.test(val.trim())) {
        summary.hasEventHandler = true
      }
    } else if (isSmilValueAttr(name)) {
      scanSmilAttrValues(val, summary)
    }
  }
}

function scanSmilTags(lower: string, summary: SvgTableSummary): void {
  if (!lower.includes('<')) {
    return
  }
  const { length } = lower
  let i = 0
  while (i < length) {
    const abs = lower.indexOf('<', i)
    if (abs === -1) {
      break
    }
    const tagEnd = findTagEnd(lower, abs + 1)
    let cursor = abs + 1
    const nameStart = cursor
    while (cursor < tagEnd && isTagNameChar(lower.charCodeAt(cursor))) {
      cursor += 1
    }
    const fullName = lower.slice(nameStart, cursor)
    const colon = fullName.lastIndexOf(':')
    const localName = colon === -1 ? fullName : fullName.slice(colon + 1)
    if (
      (localName === 'animate' || localName === 'set') &&
      (cursor === tagEnd ||
        isAsciiWhitespace(lower.charCodeAt(cursor)) ||
        lower.charCodeAt(cursor) === 0x2f)
    ) {
      scanSmilTagBody(lower.slice(cursor, tagEnd), summary)
    }
    i = Math.min(tagEnd + 1, length)
  }
}

function decompressSvgPayload(
  raw: Uint8Array,
  bombState: { reason: string | null },
): Uint8Array | undefined {
  if (raw.length < 2 || raw[0] !== 0x1f || raw[1] !== 0x8b) {
    return raw
  }
  const maxDoc = Math.min(MAX_SVG_DOC_BYTES, MAX_DECOMPRESSED_TABLE_BYTES)
  try {
    return gunzipSync(raw, { maxOutputLength: maxDoc })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    const exceeded = msg.includes('maxOutputLength') || msg.includes('Buffer')
    bombState.reason ??= exceeded
      ? `gzipped OpenType \`SVG \` document exceeds maximum decompressed size (${maxDoc} bytes)`
      : 'corrupt or unbounded gzipped OpenType `SVG ` document'
    return undefined
  }
}

function anyMatch(variants: readonly string[], re: RegExp): boolean {
  return variants.some(text => re.test(text))
}

function scanSvgDoc(
  raw: Uint8Array,
  summary: SvgTableSummary,
  bombState: { reason: string | null },
): void {
  const payload = decompressSvgPayload(raw, bombState)
  if (!payload) {
    return
  }
  const rawText = decodeSvgText(payload)
  const rawLower = toAsciiLower(rawText)
  const decoded1 = decodeXmlEntities(rawText)
  const decoded2 = decodeXmlEntities(decoded1)
  const decoded1Lower = toAsciiLower(decoded1)
  const decoded2Lower = toAsciiLower(decoded2)
  const compact1 = stripAsciiControlChars(decoded1Lower)
  const compact2 = stripAsciiControlChars(decoded2Lower)
  const cssUnescaped = toAsciiLower(decodeCssEscapes(decoded2Lower))
  const cssCompact = stripAsciiControlChars(cssUnescaped)

  const tagVariants = [rawLower, decoded1Lower, decoded2Lower]
  const uriVariants = [
    rawLower,
    decoded1Lower,
    decoded2Lower,
    compact1,
    compact2,
    cssUnescaped,
    cssCompact,
  ]

  if (anyMatch(tagVariants, SVG_SCRIPT_OR_HANDLER_RE)) {
    summary.hasScript = true
  }
  if (anyMatch(tagVariants, SVG_FOREIGN_OBJECT_RE)) {
    summary.hasForeignObject = true
  }
  if (tagVariants.some(hasInlineEventHandler)) {
    summary.hasEventHandler = true
  }
  if (anyMatch(uriVariants, SVG_DANGEROUS_URI_RE)) {
    summary.hasJavascriptUri = true
  }
  if (
    uriVariants.some(
      v => hasExternalReference(v) || hasXmlStylesheetExternal(v),
    )
  ) {
    summary.hasExternalRef = true
  }
  for (const v of uriVariants) {
    scanSmilTags(v, summary)
  }
}

export function inspectSvgTableWithLimits(
  data: Uint8Array,
): SvgInspectionResult {
  const summary = emptySvgSummary()
  summary.present = true
  summary.byteSize = data.length
  const bombState: { reason: string | null } = { reason: null }
  let scannedAny = false

  if (data.length >= 10) {
    const docListOff = readU32BE(data, 2) ?? 0
    const numEntries = readU16BE(data, docListOff)
    if (numEntries !== undefined) {
      summary.documentCount = numEntries
      if (numEntries > MAX_SVG_DOCS) {
        summary.capOverflow = true
      }
      const count = Math.min(numEntries, MAX_SVG_DOCS)
      for (let i = 0; i < count; i += 1) {
        const rec = docListOff + 2 + i * 12
        const relOff = readU32BE(data, rec + 4)
        const docLen = readU32BE(data, rec + 8)
        if (relOff === undefined || docLen === undefined) {
          break
        }
        const start = docListOff + relOff
        const end = start + docLen
        if (end > data.length) {
          continue
        }
        scannedAny = true
        scanSvgDoc(data.subarray(start, end), summary, bombState)
      }
    }
  }

  if (!scannedAny) {
    scanSvgDoc(data, summary, bombState)
  }
  return { summary, decompressionBomb: bombState.reason }
}

export function inspectSvgTable(data: Uint8Array): SvgTableSummary {
  return inspectSvgTableWithLimits(data).summary
}

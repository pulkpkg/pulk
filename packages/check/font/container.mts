/**
 * @file Bounded zero-execution SFNT, TTC, WOFF 1.0, and WOFF 2.0 container
 *   parser for repository font enforcement.
 */

import { inflateSync } from 'node:zlib'

import { parseWoff2 } from './woff2.mts'

export const MAX_INPUT_BYTES = 32 * 1024 * 1024
export const MAX_DECOMPRESSED_TABLE_BYTES = 16 * 1024 * 1024
export const MAX_TOTAL_DECOMPRESSED_BYTES = 64 * 1024 * 1024
export const MAX_EXPANSION_RATIO = 100
export const EXPANSION_RATIO_MIN_BYTES = 1024 * 1024
export const MAX_TTC_FONTS = 64
export const MAX_TABLES_PER_FACE = 256

export type FontContainerFormat =
  | 'sfnt_true_type'
  | 'sfnt_open_type_cff'
  | 'true_type_collection'
  | 'woff1'
  | 'woff2'

export interface ParsedFace {
  readonly tables: Map<string, Uint8Array[]>
  readonly duplicateTags: readonly string[]
  readonly totalTableBytes: number
}

export function insertFaceTable(
  tables: Map<string, Uint8Array[]>,
  duplicateTags: Set<string>,
  tag: string,
  data: Uint8Array,
): void {
  const list = tables.get(tag)
  if (list) {
    duplicateTags.add(tag)
    list.push(data)
  } else {
    tables.set(tag, [data])
  }
}

export interface ParsedContainer {
  readonly format: FontContainerFormat
  readonly faces: readonly ParsedFace[]
  readonly inputBytes: number
  readonly decompressedBytes: number
  readonly expansionRatio: number
}

export type ContainerParseResult =
  | { readonly ok: true; readonly container: ParsedContainer }
  | {
      readonly ok: false
      readonly kind: 'not_a_font' | 'malformed' | 'decompression_bomb'
      readonly message: string
    }

export function readU16BE(
  bytes: Uint8Array,
  offset: number,
): number | undefined {
  if (offset < 0 || offset + 2 > bytes.length) {
    return undefined
  }
  return ((bytes[offset]! << 8) | bytes[offset + 1]!) >>> 0
}

export function readU32BE(
  bytes: Uint8Array,
  offset: number,
): number | undefined {
  if (offset < 0 || offset + 4 > bytes.length) {
    return undefined
  }
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  )
}

export function readTag(bytes: Uint8Array, offset: number): string | undefined {
  if (offset < 0 || offset + 4 > bytes.length) {
    return undefined
  }
  let out = ''
  for (let i = 0; i < 4; i += 1) {
    const b = bytes[offset + i]!
    out += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '?'
  }
  return out
}

export function isFontMagic(bytes: Uint8Array): boolean {
  if (bytes.length < 4) {
    return false
  }
  if (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0) {
    return true
  }
  const sig = readTag(bytes, 0)
  return (
    sig === 'OTTO' ||
    sig === 'true' ||
    sig === 'typ1' ||
    sig === 'ttcf' ||
    sig === 'wOFF' ||
    sig === 'wOF2'
  )
}

export function checkExpansionRatio(
  inputBytes: number,
  decompressedBytes: number,
):
  | { readonly ok: true; readonly ratio: number }
  | { readonly ok: false; readonly message: string } {
  const ratio = inputBytes === 0 ? 1 : decompressedBytes / inputBytes
  if (decompressedBytes > MAX_TOTAL_DECOMPRESSED_BYTES) {
    return {
      ok: false,
      message: `decompressed font exceeds ${MAX_TOTAL_DECOMPRESSED_BYTES} bytes (${decompressedBytes})`,
    }
  }
  if (
    decompressedBytes >= EXPANSION_RATIO_MIN_BYTES &&
    ratio > MAX_EXPANSION_RATIO
  ) {
    return {
      ok: false,
      message: `decompression expansion ratio ${ratio.toFixed(1)}x exceeds limit ${MAX_EXPANSION_RATIO}x`,
    }
  }
  return { ok: true, ratio }
}

function parseSfntFace(
  bytes: Uint8Array,
  faceOffset: number,
):
  | { readonly ok: true; readonly face: ParsedFace }
  | {
      readonly ok: false
      readonly kind: 'malformed' | 'decompression_bomb'
      readonly message: string
    } {
  const numTables = readU16BE(bytes, faceOffset + 4)
  if (numTables === undefined) {
    return { ok: false, kind: 'malformed', message: 'truncated SFNT header' }
  }
  if (numTables === 0 || numTables > MAX_TABLES_PER_FACE) {
    return {
      ok: false,
      kind: 'malformed',
      message: `invalid SFNT table count: ${numTables}`,
    }
  }
  const tables = new Map<string, Uint8Array[]>()
  const duplicateTags = new Set<string>()
  let totalTableBytes = 0
  const dirStart = faceOffset + 12

  for (let i = 0; i < numTables; i += 1) {
    const entryOff = dirStart + i * 16
    const tag = readTag(bytes, entryOff)
    const offset = readU32BE(bytes, entryOff + 8)
    const length = readU32BE(bytes, entryOff + 12)
    if (tag === undefined || offset === undefined || length === undefined) {
      return {
        ok: false,
        kind: 'malformed',
        message: 'truncated SFNT table directory',
      }
    }
    if (length > MAX_DECOMPRESSED_TABLE_BYTES) {
      return {
        ok: false,
        kind: 'decompression_bomb',
        message: `SFNT table exceeds maximum size (${length} bytes)`,
      }
    }
    if (offset + length > bytes.length) {
      return {
        ok: false,
        kind: 'malformed',
        message: 'SFNT table extends past EOF',
      }
    }
    totalTableBytes += length
    insertFaceTable(
      tables,
      duplicateTags,
      tag,
      bytes.subarray(offset, offset + length),
    )
  }

  return {
    ok: true,
    face: {
      tables,
      duplicateTags: [...duplicateTags].toSorted(),
      totalTableBytes,
    },
  }
}

function parseTtc(bytes: Uint8Array): ContainerParseResult {
  const numFonts = readU32BE(bytes, 8)
  if (numFonts === undefined) {
    return { ok: false, kind: 'malformed', message: 'truncated TTC header' }
  }
  if (numFonts === 0 || numFonts > MAX_TTC_FONTS) {
    return {
      ok: false,
      kind: 'malformed',
      message: `invalid TTC font count: ${numFonts}`,
    }
  }
  const faces: ParsedFace[] = []
  for (let i = 0; i < numFonts; i += 1) {
    const faceOffset = readU32BE(bytes, 12 + i * 4)
    if (faceOffset === undefined) {
      return {
        ok: false,
        kind: 'malformed',
        message: 'truncated TTC offset table',
      }
    }
    const parsed = parseSfntFace(bytes, faceOffset)
    if (!parsed.ok) {
      return parsed
    }
    faces.push(parsed.face)
  }
  return {
    ok: true,
    container: {
      format: 'true_type_collection',
      faces,
      inputBytes: bytes.length,
      decompressedBytes: bytes.length,
      expansionRatio: 1,
    },
  }
}

function decodeWoff1Table(
  bytes: Uint8Array,
  entryOff: number,
):
  | { readonly ok: true; readonly tag: string; readonly data: Uint8Array }
  | {
      readonly ok: false
      readonly kind: 'malformed' | 'decompression_bomb'
      readonly message: string
    } {
  const tag = readTag(bytes, entryOff)
  const offset = readU32BE(bytes, entryOff + 4)
  const compLen = readU32BE(bytes, entryOff + 8)
  const origLen = readU32BE(bytes, entryOff + 12)
  if (
    tag === undefined ||
    offset === undefined ||
    compLen === undefined ||
    origLen === undefined
  ) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'truncated WOFF 1.0 directory',
    }
  }
  if (origLen > MAX_DECOMPRESSED_TABLE_BYTES) {
    return {
      ok: false,
      kind: 'decompression_bomb',
      message: `WOFF 1.0 table exceeds maximum decompressed size (${origLen} bytes)`,
    }
  }
  if (offset + compLen > bytes.length) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'WOFF 1.0 table extends past EOF',
    }
  }
  const raw = bytes.subarray(offset, offset + compLen)
  if (compLen === origLen) {
    return { ok: true, tag, data: raw }
  }
  if (compLen > origLen) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'WOFF 1.0 compLength exceeds origLength',
    }
  }
  try {
    const data = inflateSync(raw, {
      maxOutputLength: Math.min(origLen, MAX_DECOMPRESSED_TABLE_BYTES),
    })
    if (data.length !== origLen) {
      return {
        ok: false,
        kind: 'malformed',
        message: `WOFF 1.0 decompressed length mismatch (got ${data.length}, expected ${origLen})`,
      }
    }
    return { ok: true, tag, data }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    const isBomb = msg.includes('maxOutputLength') || msg.includes('Buffer')
    return {
      ok: false,
      kind: isBomb ? 'decompression_bomb' : 'malformed',
      message: `WOFF 1.0 decompression failed: ${msg}`,
    }
  }
}

function parseWoff1(bytes: Uint8Array): ContainerParseResult {
  if (bytes.length < 44) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'truncated WOFF 1.0 header',
    }
  }
  const numTables = readU16BE(bytes, 12)
  if (
    numTables === undefined ||
    numTables === 0 ||
    numTables > MAX_TABLES_PER_FACE
  ) {
    return {
      ok: false,
      kind: 'malformed',
      message: `invalid WOFF 1.0 table count: ${numTables ?? 0}`,
    }
  }
  const totalSfntSize = readU32BE(bytes, 16) ?? 0
  if (totalSfntSize > MAX_TOTAL_DECOMPRESSED_BYTES) {
    return {
      ok: false,
      kind: 'decompression_bomb',
      message: `WOFF 1.0 declared SFNT size exceeds cap (${totalSfntSize} bytes)`,
    }
  }

  const tables = new Map<string, Uint8Array[]>()
  const duplicateTags = new Set<string>()
  let totalDecompressed = 0
  for (let i = 0; i < numTables; i += 1) {
    const decoded = decodeWoff1Table(bytes, 44 + i * 20)
    if (!decoded.ok) {
      return decoded
    }
    totalDecompressed += decoded.data.length
    const ratioCheck = checkExpansionRatio(bytes.length, totalDecompressed)
    if (!ratioCheck.ok) {
      return {
        ok: false,
        kind: 'decompression_bomb',
        message: ratioCheck.message,
      }
    }
    insertFaceTable(tables, duplicateTags, decoded.tag, decoded.data)
  }

  const finalRatio = checkExpansionRatio(bytes.length, totalDecompressed)
  if (!finalRatio.ok) {
    return {
      ok: false,
      kind: 'decompression_bomb',
      message: finalRatio.message,
    }
  }

  return {
    ok: true,
    container: {
      format: 'woff1',
      faces: [
        {
          tables,
          duplicateTags: [...duplicateTags].toSorted(),
          totalTableBytes: totalDecompressed,
        },
      ],
      inputBytes: bytes.length,
      decompressedBytes: totalDecompressed,
      expansionRatio: finalRatio.ratio,
    },
  }
}

function parseSingleSfnt(
  bytes: Uint8Array,
  format: 'sfnt_true_type' | 'sfnt_open_type_cff',
): ContainerParseResult {
  const face = parseSfntFace(bytes, 0)
  if (!face.ok) {
    return face
  }
  return {
    ok: true,
    container: {
      format,
      faces: [face.face],
      inputBytes: bytes.length,
      decompressedBytes: Math.max(face.face.totalTableBytes, bytes.length),
      expansionRatio: 1,
    },
  }
}

export function parseFontContainer(bytes: Uint8Array): ContainerParseResult {
  if (bytes.length < 12) {
    return {
      ok: false,
      kind: 'not_a_font',
      message: 'input is too short to be a font',
    }
  }
  if (bytes.length > MAX_INPUT_BYTES) {
    return {
      ok: false,
      kind: 'decompression_bomb',
      message: `font input exceeds maximum allowed size (${bytes.length} > ${MAX_INPUT_BYTES} bytes)`,
    }
  }
  const sig = readTag(bytes, 0)
  if (
    (bytes[0] === 0 && bytes[1] === 1 && bytes[2] === 0 && bytes[3] === 0) ||
    sig === 'true' ||
    sig === 'typ1'
  ) {
    return parseSingleSfnt(bytes, 'sfnt_true_type')
  }
  if (sig === 'OTTO') {
    return parseSingleSfnt(bytes, 'sfnt_open_type_cff')
  }
  if (sig === 'ttcf') {
    return parseTtc(bytes)
  }
  if (sig === 'wOFF') {
    return parseWoff1(bytes)
  }
  if (sig === 'wOF2') {
    return parseWoff2(bytes)
  }
  return {
    ok: false,
    kind: 'not_a_font',
    message: 'unrecognized font container signature',
  }
}

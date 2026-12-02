/**
 * @file Bounded WOFF 2.0 container parser (table directory, collection header,
 *   and Brotli decompression with strict output/ratio limits).
 */

import { brotliDecompressSync } from 'node:zlib'

import {
  MAX_DECOMPRESSED_TABLE_BYTES,
  MAX_TABLES_PER_FACE,
  MAX_TOTAL_DECOMPRESSED_BYTES,
  MAX_TTC_FONTS,
  checkExpansionRatio,
  insertFaceTable,
  readTag,
  readU16BE,
  readU32BE,
  type ContainerParseResult,
  type ParsedFace,
} from './container.mts'

const WOFF2_KNOWN_TAGS: readonly string[] = [
  'cmap',
  'head',
  'hhea',
  'hmtx',
  'maxp',
  'name',
  'OS/2',
  'post',
  'cvt ',
  'fpgm',
  'glyf',
  'loca',
  'prep',
  'CFF ',
  'VORG',
  'EBDT',
  'EBLC',
  'gasp',
  'hdmx',
  'kern',
  'LTSH',
  'PCLT',
  'VDMX',
  'vhea',
  'vmtx',
  'BASE',
  'GDEF',
  'GPOS',
  'GSUB',
  'EBSC',
  'JSTF',
  'MATH',
  'CBDT',
  'CBLC',
  'COLR',
  'CPAL',
  'SVG ',
  'sbix',
  'acnt',
  'avar',
  'bdat',
  'bloc',
  'bsln',
  'cvar',
  'fdsc',
  'feat',
  'fmtx',
  'fvar',
  'gvar',
  'hsty',
  'just',
  'lcar',
  'mort',
  'morx',
  'opbd',
  'prop',
  'trak',
  'Zapf',
  'Silf',
  'Glat',
  'Gloc',
  'Feat',
  'Sill',
]

interface Woff2Entry {
  readonly tag: string
  readonly storedLen: number
  readonly origLen: number
}

function readUIntBase128(
  bytes: Uint8Array,
  state: { cursor: number },
): number | undefined {
  let accum = 0
  for (let i = 0; i < 5; i += 1) {
    if (state.cursor >= bytes.length) {
      return undefined
    }
    const byte = bytes[state.cursor]!
    state.cursor += 1
    if (i === 0 && byte === 0x80) {
      return undefined
    }
    if ((accum & 0xfe_00_00_00) !== 0) {
      return undefined
    }
    accum = ((accum << 7) | (byte & 0x7f)) >>> 0
    if ((byte & 0x80) === 0) {
      return accum
    }
  }
  return undefined
}

function read255UInt16(
  bytes: Uint8Array,
  state: { cursor: number },
): number | undefined {
  if (state.cursor >= bytes.length) {
    return undefined
  }
  const code = bytes[state.cursor]!
  state.cursor += 1
  if (code === 253) {
    const val = readU16BE(bytes, state.cursor)
    state.cursor += 2
    return val
  }
  if (code === 254 || code === 255) {
    if (state.cursor >= bytes.length) {
      return undefined
    }
    const val = bytes[state.cursor]!
    state.cursor += 1
    return val + (code === 254 ? 506 : 253)
  }
  return code
}

function parseWoff2Entry(
  bytes: Uint8Array,
  state: { cursor: number },
):
  | { readonly ok: true; readonly entry: Woff2Entry }
  | {
      readonly ok: false
      readonly kind: 'malformed' | 'decompression_bomb'
      readonly message: string
    } {
  if (state.cursor >= bytes.length) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'truncated WOFF2 table flags',
    }
  }
  const flags = bytes[state.cursor]!
  state.cursor += 1
  const tagIdx = flags & 0x3f
  const transformVersion = (flags >> 6) & 0x03

  const tag =
    tagIdx === 63
      ? (() => {
          const t = readTag(bytes, state.cursor)
          state.cursor += 4
          return t
        })()
      : WOFF2_KNOWN_TAGS[tagIdx]
  if (tag === undefined) {
    return {
      ok: false,
      kind: 'malformed',
      message: `invalid WOFF2 table tag index: ${tagIdx}`,
    }
  }

  const origLen = readUIntBase128(bytes, state)
  if (origLen === undefined) {
    return { ok: false, kind: 'malformed', message: 'invalid WOFF2 origLength' }
  }
  const transformed =
    tag === 'glyf' || tag === 'loca'
      ? transformVersion !== 3
      : transformVersion !== 0
  const storedLen = transformed ? readUIntBase128(bytes, state) : origLen
  if (storedLen === undefined) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'invalid WOFF2 transformLength',
    }
  }
  if (
    origLen > MAX_DECOMPRESSED_TABLE_BYTES ||
    storedLen > MAX_DECOMPRESSED_TABLE_BYTES
  ) {
    return {
      ok: false,
      kind: 'decompression_bomb',
      message: `WOFF2 table exceeds maximum size (${origLen} / ${storedLen} bytes)`,
    }
  }
  return { ok: true, entry: { tag, storedLen, origLen } }
}

function parseWoff2Collection(
  bytes: Uint8Array,
  state: { cursor: number },
  entryCount: number,
):
  | { readonly ok: true; readonly faces: number[][] }
  | {
      readonly ok: false
      readonly kind: 'malformed'
      readonly message: string
    } {
  if (state.cursor + 4 > bytes.length) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'truncated WOFF2 collection header',
    }
  }
  state.cursor += 4
  const numFonts = read255UInt16(bytes, state)
  if (numFonts === undefined || numFonts === 0 || numFonts > MAX_TTC_FONTS) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'invalid WOFF2 collection font count',
    }
  }
  const faces: number[][] = []
  for (let f = 0; f < numFonts; f += 1) {
    const faceTables = read255UInt16(bytes, state)
    if (faceTables === undefined || faceTables > MAX_TABLES_PER_FACE) {
      return {
        ok: false,
        kind: 'malformed',
        message: 'invalid WOFF2 collection face table count',
      }
    }
    if (state.cursor + 4 > bytes.length) {
      return {
        ok: false,
        kind: 'malformed',
        message: 'truncated WOFF2 collection face flavor',
      }
    }
    state.cursor += 4
    const idxs: number[] = []
    for (let t = 0; t < faceTables; t += 1) {
      const idx = read255UInt16(bytes, state)
      if (idx === undefined || idx >= entryCount) {
        return {
          ok: false,
          kind: 'malformed',
          message: 'WOFF2 collection table index out of range',
        }
      }
      idxs.push(idx)
    }
    faces.push(idxs)
  }
  return { ok: true, faces }
}

function sliceWoff2Faces(
  entries: readonly Woff2Entry[],
  decompressed: Uint8Array,
  collectionFaces: number[][] | undefined,
): ParsedFace[] | undefined {
  const slices: Array<{ tag: string; data: Uint8Array; origLen: number }> = []
  let streamOff = 0
  for (const entry of entries) {
    if (streamOff + entry.storedLen > decompressed.length) {
      return undefined
    }
    slices.push({
      tag: entry.tag,
      data: decompressed.subarray(streamOff, streamOff + entry.storedLen),
      origLen: entry.origLen,
    })
    streamOff += entry.storedLen
  }
  if (!collectionFaces) {
    const tables = new Map<string, Uint8Array[]>()
    const duplicateTags = new Set<string>()
    let totalTableBytes = 0
    for (const item of slices) {
      totalTableBytes += item.origLen
      insertFaceTable(tables, duplicateTags, item.tag, item.data)
    }
    return [
      {
        tables,
        duplicateTags: [...duplicateTags].toSorted(),
        totalTableBytes,
      },
    ]
  }
  return collectionFaces.map(idxs => {
    const tables = new Map<string, Uint8Array[]>()
    const duplicateTags = new Set<string>()
    let totalTableBytes = 0
    for (const idx of idxs) {
      const item = slices[idx]!
      totalTableBytes += item.origLen
      insertFaceTable(tables, duplicateTags, item.tag, item.data)
    }
    return {
      tables,
      duplicateTags: [...duplicateTags].toSorted(),
      totalTableBytes,
    }
  })
}

function parseWoff2Header(bytes: Uint8Array):
  | {
      readonly ok: true
      readonly flavor: string | undefined
      readonly numTables: number
      readonly totalSfntSize: number
      readonly totalCompressedSize: number
    }
  | {
      readonly ok: false
      readonly kind: 'malformed' | 'decompression_bomb'
      readonly message: string
    } {
  if (bytes.length < 48) {
    return { ok: false, kind: 'malformed', message: 'truncated WOFF2 header' }
  }
  const flavor = readTag(bytes, 4)
  const numTables = readU16BE(bytes, 12)
  if (
    numTables === undefined ||
    numTables === 0 ||
    numTables > MAX_TABLES_PER_FACE
  ) {
    return {
      ok: false,
      kind: 'malformed',
      message: `invalid WOFF2 table count: ${numTables ?? 0}`,
    }
  }
  const totalSfntSize = readU32BE(bytes, 16) ?? 0
  if (totalSfntSize > MAX_TOTAL_DECOMPRESSED_BYTES) {
    return {
      ok: false,
      kind: 'decompression_bomb',
      message: `WOFF2 declared totalSfntSize exceeds cap (${totalSfntSize} bytes)`,
    }
  }
  const totalCompressedSize = readU32BE(bytes, 20)
  if (totalCompressedSize === undefined) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'truncated WOFF2 compressed size',
    }
  }
  return {
    ok: true,
    flavor,
    numTables,
    totalSfntSize,
    totalCompressedSize,
  }
}

function decompressWoff2Stream(
  bytes: Uint8Array,
  start: number,
  length: number,
):
  | {
      readonly ok: true
      readonly decompressed: Uint8Array
      readonly ratio: number
    }
  | {
      readonly ok: false
      readonly kind: 'malformed' | 'decompression_bomb'
      readonly message: string
    } {
  if (start + length > bytes.length) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'WOFF2 compressed stream extends past EOF',
    }
  }
  let decompressed: Uint8Array
  try {
    decompressed = brotliDecompressSync(bytes.subarray(start, start + length), {
      maxOutputLength: MAX_TOTAL_DECOMPRESSED_BYTES,
    })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    const isBomb = msg.includes('maxOutputLength') || msg.includes('Buffer')
    return {
      ok: false,
      kind: isBomb ? 'decompression_bomb' : 'malformed',
      message: `WOFF2 Brotli decompression failed: ${msg}`,
    }
  }
  const ratioCheck = checkExpansionRatio(bytes.length, decompressed.length)
  if (!ratioCheck.ok) {
    return {
      ok: false,
      kind: 'decompression_bomb',
      message: ratioCheck.message,
    }
  }
  return { ok: true, decompressed, ratio: ratioCheck.ratio }
}

export function parseWoff2(bytes: Uint8Array): ContainerParseResult {
  const header = parseWoff2Header(bytes)
  if (!header.ok) {
    return header
  }

  const state = { cursor: 48 }
  const entries: Woff2Entry[] = []
  let expectedStreamLen = 0
  for (let i = 0; i < header.numTables; i += 1) {
    const parsed = parseWoff2Entry(bytes, state)
    if (!parsed.ok) {
      return parsed
    }
    expectedStreamLen += parsed.entry.storedLen
    if (expectedStreamLen > MAX_TOTAL_DECOMPRESSED_BYTES) {
      return {
        ok: false,
        kind: 'decompression_bomb',
        message: `WOFF2 aggregate table size exceeds cap (${expectedStreamLen} bytes)`,
      }
    }
    entries.push(parsed.entry)
  }

  let collectionFaces: number[][] | undefined
  if (header.flavor === 'ttcf') {
    const col = parseWoff2Collection(bytes, state, entries.length)
    if (!col.ok) {
      return col
    }
    collectionFaces = col.faces
  }

  const stream = decompressWoff2Stream(
    bytes,
    state.cursor,
    header.totalCompressedSize,
  )
  if (!stream.ok) {
    return stream
  }

  const faces = sliceWoff2Faces(entries, stream.decompressed, collectionFaces)
  if (!faces) {
    return {
      ok: false,
      kind: 'malformed',
      message: 'WOFF2 decompressed stream shorter than directory',
    }
  }

  return {
    ok: true,
    container: {
      format: 'woff2',
      faces,
      inputBytes: bytes.length,
      decompressedBytes: Math.max(
        stream.decompressed.length,
        Math.min(header.totalSfntSize, MAX_TOTAL_DECOMPRESSED_BYTES),
      ),
      expansionRatio: stream.ratio,
    },
  }
}

/**
 * @file Zero-execution OpenType/AAT/Graphite table analyzers
 *   (`morx`/`mort`/`Silf`, `COLR`/`CPAL`, `fvar`, and `cmap`/`maxp`).
 */

import { readTag, readU16BE, readU32BE } from './container.mts'

const MAX_CMAP_SUBTABLES = 64
const MAX_FVAR_AXES = 256
const REGISTERED_FVAR_AXES = new Set(['wght', 'wdth', 'ital', 'slnt', 'opsz'])

export interface StateMachineTablesSummary {
  hasMorx: boolean
  morxBytes: number
  morxChains: number
  hasMort: boolean
  mortBytes: number
  mortChains: number
  hasSilf: boolean
  silfBytes: number
  silfSubtables: number
}

export interface ColorTablesSummary {
  hasColr: boolean
  colrVersion: number | null
  colrBytes: number
  hasCpal: boolean
  cpalPalettes: number | null
  cpalEntries: number | null
  cpalBytes: number
}

export interface VariationAxesSummary {
  hasFvar: boolean
  axisCount: number
  customAxes: string[]
}

export interface GlyphMappingSummary {
  numGlyphs: number
  mappedGlyphs: number
  unmappedGlyphRatio: number
}

export function emptyStateMachineSummary(): StateMachineTablesSummary {
  return {
    hasMorx: false,
    morxBytes: 0,
    morxChains: 0,
    hasMort: false,
    mortBytes: 0,
    mortChains: 0,
    hasSilf: false,
    silfBytes: 0,
    silfSubtables: 0,
  }
}

export function emptyColorSummary(): ColorTablesSummary {
  return {
    hasColr: false,
    colrVersion: null,
    colrBytes: 0,
    hasCpal: false,
    cpalPalettes: null,
    cpalEntries: null,
    cpalBytes: 0,
  }
}

export function emptyVariationSummary(): VariationAxesSummary {
  return {
    hasFvar: false,
    axisCount: 0,
    customAxes: [],
  }
}

export function inspectStateMachines(
  morx?: Uint8Array,
  mort?: Uint8Array,
  silf?: Uint8Array,
): StateMachineTablesSummary {
  const summary = emptyStateMachineSummary()
  if (morx) {
    summary.hasMorx = true
    summary.morxBytes = morx.length
    summary.morxChains = readU32BE(morx, 4) ?? 0
  }
  if (mort) {
    summary.hasMort = true
    summary.mortBytes = mort.length
    summary.mortChains = readU32BE(mort, 4) ?? 0
  }
  if (silf) {
    summary.hasSilf = true
    summary.silfBytes = silf.length
    const major = readU16BE(silf, 0) ?? 0
    summary.silfSubtables =
      major >= 3 ? (readU16BE(silf, 8) ?? 0) : (readU16BE(silf, 4) ?? 0)
  }
  return summary
}

export function inspectColorTables(
  colr?: Uint8Array,
  cpal?: Uint8Array,
): ColorTablesSummary {
  const summary = emptyColorSummary()
  if (colr) {
    summary.hasColr = true
    summary.colrBytes = colr.length
    summary.colrVersion = readU16BE(colr, 0) ?? null
  }
  if (cpal) {
    summary.hasCpal = true
    summary.cpalBytes = cpal.length
    summary.cpalEntries = readU16BE(cpal, 2) ?? null
    summary.cpalPalettes = readU16BE(cpal, 4) ?? null
  }
  return summary
}

export function inspectFvar(fvar?: Uint8Array): VariationAxesSummary {
  if (!fvar) {
    return emptyVariationSummary()
  }
  const summary: VariationAxesSummary = {
    hasFvar: true,
    axisCount: 0,
    customAxes: [],
  }
  if (fvar.length < 16) {
    return summary
  }
  const axesOff = readU16BE(fvar, 4) ?? 0
  const axisCount = readU16BE(fvar, 8) ?? 0
  const axisSize = readU16BE(fvar, 10) ?? 0
  summary.axisCount = axisCount
  if (axisSize < 4) {
    return summary
  }
  const custom = new Set<string>()
  const capped = Math.min(axisCount, MAX_FVAR_AXES)
  for (let i = 0; i < capped; i += 1) {
    const tag = readTag(fvar, axesOff + i * axisSize)
    if (tag === undefined) {
      break
    }
    if (!REGISTERED_FVAR_AXES.has(tag)) {
      custom.add(tag)
    }
  }
  summary.customAxes = [...custom].toSorted()
  return summary
}

function recordGlyph(
  gid: number,
  numGlyphs: number,
  mapped: Set<number>,
): void {
  if (gid > 0 && (numGlyphs === 0 || gid < numGlyphs) && gid <= 0xff_ff) {
    mapped.add(gid)
  }
}

function parseCmapFormat4(
  data: Uint8Array,
  off: number,
  numGlyphs: number,
  mapped: Set<number>,
): void {
  const segCountX2 = readU16BE(data, off + 6)
  if (segCountX2 === undefined) {
    return
  }
  const segCount = segCountX2 >>> 1
  const endCodesOff = off + 14
  const startCodesOff = endCodesOff + segCount * 2 + 2
  const idDeltasOff = startCodesOff + segCount * 2
  const idRangeOffsetsOff = idDeltasOff + segCount * 2

  for (let seg = 0; seg < segCount; seg += 1) {
    const endCode = readU16BE(data, endCodesOff + seg * 2)
    const startCode = readU16BE(data, startCodesOff + seg * 2)
    const idDelta = readU16BE(data, idDeltasOff + seg * 2)
    const roPos = idRangeOffsetsOff + seg * 2
    const idRangeOffset = readU16BE(data, roPos)
    if (
      endCode === undefined ||
      startCode === undefined ||
      idDelta === undefined ||
      idRangeOffset === undefined ||
      (startCode === 0xff_ff && endCode === 0xff_ff)
    ) {
      break
    }
    for (let code = startCode; code <= endCode; code += 1) {
      const gid =
        idRangeOffset === 0
          ? (code + idDelta) & 0xff_ff
          : (() => {
              const raw =
                readU16BE(
                  data,
                  roPos + idRangeOffset + (code - startCode) * 2,
                ) ?? 0
              return raw === 0 ? 0 : (raw + idDelta) & 0xff_ff
            })()
      recordGlyph(gid, numGlyphs, mapped)
    }
  }
}

function parseCmapFormat12Or13(
  data: Uint8Array,
  off: number,
  format: number,
  numGlyphs: number,
  mapped: Set<number>,
): void {
  const numGroups = Math.min(readU32BE(data, off + 12) ?? 0, 65_536)
  for (let i = 0; i < numGroups; i += 1) {
    const gOff = off + 16 + i * 12
    const startChar = readU32BE(data, gOff)
    const endChar = readU32BE(data, gOff + 4)
    const startGlyph = readU32BE(data, gOff + 8)
    if (
      startChar === undefined ||
      endChar === undefined ||
      startGlyph === undefined
    ) {
      break
    }
    if (startChar > endChar) {
      continue
    }
    if (format === 13) {
      recordGlyph(startGlyph, numGlyphs, mapped)
      continue
    }
    const span = Math.min(endChar - startChar, 65_535)
    for (let delta = 0; delta <= span; delta += 1) {
      const gid = startGlyph + delta
      if (numGlyphs > 0 && gid >= numGlyphs) {
        break
      }
      recordGlyph(gid, numGlyphs, mapped)
    }
  }
}

function parseCmapSubtable(
  data: Uint8Array,
  off: number,
  numGlyphs: number,
  mapped: Set<number>,
): void {
  const format = readU16BE(data, off)
  if (format === 0 && off + 262 <= data.length) {
    for (let i = 0; i < 256; i += 1) {
      recordGlyph(data[off + 6 + i]!, numGlyphs, mapped)
    }
  } else if (format === 4) {
    parseCmapFormat4(data, off, numGlyphs, mapped)
  } else if (format === 6) {
    const entryCount = readU16BE(data, off + 8) ?? 0
    for (let i = 0; i < entryCount; i += 1) {
      const gid = readU16BE(data, off + 10 + i * 2)
      if (gid !== undefined) {
        recordGlyph(gid, numGlyphs, mapped)
      }
    }
  } else if (format === 12 || format === 13) {
    parseCmapFormat12Or13(data, off, format, numGlyphs, mapped)
  }
}

export function inspectGlyphMapping(
  maxp?: Uint8Array,
  cmap?: Uint8Array,
): GlyphMappingSummary {
  const numGlyphs = maxp ? (readU16BE(maxp, 4) ?? 0) : 0
  const mapped = new Set<number>()
  if (cmap && cmap.length >= 4) {
    const numTables = Math.min(readU16BE(cmap, 2) ?? 0, MAX_CMAP_SUBTABLES)
    const seen = new Set<number>()
    for (let i = 0; i < numTables; i += 1) {
      const subOff = readU32BE(cmap, 4 + i * 8 + 4)
      if (subOff === undefined || seen.has(subOff)) {
        continue
      }
      seen.add(subOff)
      parseCmapSubtable(cmap, subOff, numGlyphs, mapped)
    }
  }
  const mappedGlyphs = mapped.size
  const totalNonNotdef = Math.max(0, numGlyphs - 1)
  const unmappedGlyphRatio =
    totalNonNotdef === 0
      ? 0
      : Math.round(
          (1 - Math.min(mappedGlyphs, totalNonNotdef) / totalNonNotdef) *
            10_000,
        ) / 10_000

  return {
    numGlyphs,
    mappedGlyphs,
    unmappedGlyphRatio,
  }
}

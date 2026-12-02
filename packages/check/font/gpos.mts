/**
 * @file OpenType `GPOS` table analyzer for smartfont inspection: LookupType 9
 *   (`ExtensionPos`) unwrapping, v1.1 `FeatureVariations` alternate-feature
 *   attribution, contextual positioning (Types 7 & 8) tracking, required vs
 *   optional feature classification, and cap-overflow detection.
 */

import { GPOS_CORE_REQUIRED_FEATURES } from './constants.generated.mts'
import { readU16BE, readU32BE } from './container.mts'
import {
  MAX_GSUB_INNER_ENTRIES,
  MAX_GSUB_LOOKUPS,
  MAX_GSUB_SUBTABLES_PER_LOOKUP,
  parseFeatureList,
  parseFeatureVariations,
  parseScriptList,
  readFeatureVariationsOffset,
  sumRuleSets,
  type LookupFeatureRef,
} from './gsub.mts'

export interface GposSummary {
  present: boolean
  byteSize: number
  byteRatio: number
  lookupCount: number
  subtableCount: number
  extensionWrapperCount: number
  lookupTypeCounts: Record<string, number>
  estimatedRuleCount: number
  featureVariationCount: number
  hasContextPos: boolean
  hasChainContextPos: boolean
  requiredActiveLookupFeatures: string[]
  optionalActiveLookupFeatures: string[]
  capOverflow: boolean
}

export interface GposInspection {
  readonly summary: GposSummary
  readonly activeRuleCount: number
}

export function emptyGposSummary(): GposSummary {
  return {
    present: false,
    byteSize: 0,
    byteRatio: 0,
    lookupCount: 0,
    subtableCount: 0,
    extensionWrapperCount: 0,
    lookupTypeCounts: {},
    estimatedRuleCount: 0,
    featureVariationCount: 0,
    hasContextPos: false,
    hasChainContextPos: false,
    requiredActiveLookupFeatures: [],
    optionalActiveLookupFeatures: [],
    capOverflow: false,
  }
}

function estimateContextPosRules(
  data: Uint8Array,
  off: number,
  format: number,
  isChain: boolean,
  summary: GposSummary,
  budget: { remaining: number },
): number {
  if (format === 1) {
    return sumRuleSets(data, off, 4, 6, summary, budget)
  }
  if (format === 2) {
    return isChain
      ? sumRuleSets(data, off, 10, 12, summary, budget)
      : sumRuleSets(data, off, 6, 8, summary, budget)
  }
  return format === 3 ? 1 : 0
}

function estimatePairPosRules(
  data: Uint8Array,
  off: number,
  format: number,
  summary: GposSummary,
  budget: { remaining: number },
): number {
  if (format === 1) {
    return sumRuleSets(data, off, 8, 10, summary, budget)
  }
  if (format === 2) {
    const c1 = readU16BE(data, off + 12) ?? 0
    const c2 = readU16BE(data, off + 14) ?? 0
    return c1 * c2
  }
  return 0
}

function estimateMarkPosRules(
  data: Uint8Array,
  off: number,
  format: number,
): number {
  if (format !== 1) {
    return 0
  }
  const markArrayRel = readU16BE(data, off + 8)
  if (markArrayRel === undefined) {
    return 0
  }
  return readU16BE(data, off + markArrayRel) ?? 0
}

function estimateGposSubtableRules(
  data: Uint8Array,
  lookupType: number,
  off: number,
  summary: GposSummary,
  budget: { remaining: number },
): number {
  const format = readU16BE(data, off)
  if (format === undefined) {
    return 0
  }
  switch (lookupType) {
    case 1:
      return format === 1
        ? 1
        : format === 2
          ? (readU16BE(data, off + 6) ?? 0)
          : 0
    case 2:
      return estimatePairPosRules(data, off, format, summary, budget)
    case 3:
      return format === 1 ? (readU16BE(data, off + 4) ?? 0) : 0
    case 4:
    case 5:
    case 6:
      return estimateMarkPosRules(data, off, format)
    case 7:
    case 8:
      return estimateContextPosRules(
        data,
        off,
        format,
        lookupType === 8,
        summary,
        budget,
      )
    default:
      return 0
  }
}

function unwrapGposSubtable(
  data: Uint8Array,
  rawType: number,
  stOff: number,
): { readonly effType: number; readonly effOff: number } | undefined {
  if (rawType !== 9) {
    return rawType === 0 ? undefined : { effType: rawType, effOff: stOff }
  }
  if (readU16BE(data, stOff) !== 1) {
    return undefined
  }
  const effType = readU16BE(data, stOff + 2) ?? 0
  const extRel = readU32BE(data, stOff + 4)
  if (effType === 0 || effType === 9 || extRel === undefined) {
    return undefined
  }
  return { effType, effOff: stOff + extRel }
}

function inspectGposLookup(
  data: Uint8Array,
  lookupOff: number,
  summary: GposSummary,
  budget: { remaining: number },
): { readonly effectiveTypes: Set<number>; readonly activeRules: number } {
  const effectiveTypes = new Set<number>()
  let activeRules = 0
  const rawType = readU16BE(data, lookupOff)
  const subtableCount = readU16BE(data, lookupOff + 4)
  if (rawType === undefined || subtableCount === undefined) {
    return { effectiveTypes, activeRules }
  }
  summary.subtableCount += subtableCount
  if (subtableCount > MAX_GSUB_SUBTABLES_PER_LOOKUP) {
    summary.capOverflow = true
  }
  if (rawType === 9) {
    summary.extensionWrapperCount += 1
  }
  const cappedSubs = Math.min(subtableCount, MAX_GSUB_SUBTABLES_PER_LOOKUP)
  for (let si = 0; si < cappedSubs; si += 1) {
    if (budget.remaining === 0) {
      summary.capOverflow = true
      break
    }
    budget.remaining -= 1
    const stRel = readU16BE(data, lookupOff + 6 + si * 2)
    if (stRel === undefined) {
      break
    }
    const unwrapped = unwrapGposSubtable(data, rawType, lookupOff + stRel)
    if (!unwrapped) {
      continue
    }
    effectiveTypes.add(unwrapped.effType)
    const key = String(unwrapped.effType)
    summary.lookupTypeCounts[key] = (summary.lookupTypeCounts[key] ?? 0) + 1
    const rules = estimateGposSubtableRules(
      data,
      unwrapped.effType,
      unwrapped.effOff,
      summary,
      budget,
    )
    summary.estimatedRuleCount += rules
    if (unwrapped.effType === 7 || unwrapped.effType === 8) {
      activeRules += rules
    }
  }
  return { effectiveTypes, activeRules }
}

function recordActiveGposFeatures(
  feats: readonly LookupFeatureRef[] | undefined,
  reqActive: Set<string>,
  optActive: Set<string>,
): void {
  if (!feats) {
    return
  }
  for (const { tag, scriptRequired } of feats) {
    if (scriptRequired || GPOS_CORE_REQUIRED_FEATURES.has(tag)) {
      reqActive.add(tag)
    } else {
      optActive.add(tag)
    }
  }
}

function inspectGposLookupList(
  data: Uint8Array,
  lookupListOff: number,
  lookupToFeatures: ReadonlyMap<number, readonly LookupFeatureRef[]>,
  summary: GposSummary,
  reqActive: Set<string>,
  optActive: Set<string>,
  budget: { remaining: number },
): number {
  if (lookupListOff === 0 || lookupListOff + 2 > data.length) {
    return 0
  }
  const lookupCount = readU16BE(data, lookupListOff) ?? 0
  summary.lookupCount = lookupCount
  if (lookupCount > MAX_GSUB_LOOKUPS) {
    summary.capOverflow = true
  }
  let activeRuleCount = 0
  const cappedLookups = Math.min(lookupCount, MAX_GSUB_LOOKUPS)
  for (let li = 0; li < cappedLookups; li += 1) {
    const lookupRel = readU16BE(data, lookupListOff + 2 + li * 2)
    if (lookupRel === undefined) {
      break
    }
    const { effectiveTypes, activeRules } = inspectGposLookup(
      data,
      lookupListOff + lookupRel,
      summary,
      budget,
    )
    activeRuleCount += activeRules
    if (effectiveTypes.has(7) || effectiveTypes.has(8)) {
      recordActiveGposFeatures(lookupToFeatures.get(li), reqActive, optActive)
    }
  }
  return activeRuleCount
}

export function inspectGposDetailed(
  data: Uint8Array,
  totalFaceBytes: number,
): GposInspection {
  const summary = emptyGposSummary()
  summary.present = true
  summary.byteSize = data.length
  summary.byteRatio =
    totalFaceBytes > 0
      ? Math.round((data.length / totalFaceBytes) * 10_000) / 10_000
      : 0

  if (data.length < 10) {
    return { summary, activeRuleCount: 0 }
  }
  const scriptListOff = readU16BE(data, 4) ?? 0
  const featureListOff = readU16BE(data, 6) ?? 0
  const lookupListOff = readU16BE(data, 8) ?? 0

  const scriptInfo = parseScriptList(data, scriptListOff)
  summary.capOverflow ||= scriptInfo.capOverflow

  const featureInfo = parseFeatureList(
    data,
    featureListOff,
    scriptInfo.requiredFeatureIndices,
  )
  summary.capOverflow ||= featureInfo.capOverflow

  const budget = { remaining: MAX_GSUB_INNER_ENTRIES }
  const fv = parseFeatureVariations(
    data,
    readFeatureVariationsOffset(data),
    featureInfo,
    budget,
  )
  summary.featureVariationCount = fv.count
  summary.capOverflow ||= fv.capOverflow

  const reqActive = new Set<string>()
  const optActive = new Set<string>()
  const activeRuleCount = inspectGposLookupList(
    data,
    lookupListOff,
    featureInfo.lookupToFeatures,
    summary,
    reqActive,
    optActive,
    budget,
  )

  summary.hasContextPos = (summary.lookupTypeCounts['7'] ?? 0) > 0
  summary.hasChainContextPos = (summary.lookupTypeCounts['8'] ?? 0) > 0
  summary.requiredActiveLookupFeatures = [...reqActive].toSorted()
  summary.optionalActiveLookupFeatures = [...optActive].toSorted()
  return { summary, activeRuleCount }
}

export function inspectGpos(
  data: Uint8Array,
  totalFaceBytes: number,
): GposSummary {
  return inspectGposDetailed(data, totalFaceBytes).summary
}

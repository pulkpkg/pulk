/**
 * @file OpenType `GSUB` table analyzer with LookupType 7 (`ExtensionSubst`)
 *   unwrapping, ScriptList extraction, LookupType 2 expansion tracking,
 *   LookupType 4 word-ligature component parsing, required vs optional feature
 *   classification, and iteration cap-overflow detection.
 */

import { readTag, readU16BE, readU32BE } from './container.mts'

export const MAX_GSUB_LOOKUPS = 4096
export const MAX_GSUB_SUBTABLES_PER_LOOKUP = 4096
export const MAX_GSUB_SETS_PER_SUBTABLE = 65_535
export const MAX_GSUB_FEATURES = 4096
export const MAX_GSUB_SCRIPTS = 1024
export const MAX_GSUB_INNER_ENTRIES = 131_072
export const GSUB_LONG_LIGATURE_THRESHOLD = 6

const CORE_REQUIRED_FEATURES = new Set(['ccmp', 'rlig', 'rclt', 'locl'])
export const COMMON_SHAPING_FEATURES = new Set(['calt', 'liga', 'rlig', 'ccmp'])
export const REVERSE_CHAIN_SUSPICIOUS_FEATURES = new Set([
  'calt',
  'liga',
  'rlig',
  'ccmp',
  'rclt',
  'locl',
])
const ALL_REQUIRED_FEATURES = new Set([
  'ccmp',
  'rlig',
  'rclt',
  'locl',
  'abvs',
  'blws',
  'psts',
  'haln',
  'akhn',
  'rphf',
  'rkrf',
  'pref',
  'blwf',
  'abvf',
  'half',
  'pstf',
  'vatu',
  'cjct',
  'init',
  'medi',
  'fina',
  'isol',
  'mark',
  'mkmk',
  'curs',
])

export interface GsubSummary {
  present: boolean
  byteSize: number
  byteRatio: number
  lookupCount: number
  subtableCount: number
  extensionWrapperCount: number
  lookupTypeCounts: Record<string, number>
  estimatedRuleCount: number
  scripts: string[]
  requiredFeatures: string[]
  optionalFeatures: string[]
  requiredActiveLookupFeatures: string[]
  optionalActiveLookupFeatures: string[]
  hasMultipleSubst: boolean
  hasContextSubst: boolean
  hasChainContextSubst: boolean
  hasReverseChainSubst: boolean
  maxLigatureComponents: number
  longLigatureCount: number
  maxMultipleSubstExpansion: number
  capOverflow: boolean
}

export interface GsubInspection {
  readonly summary: GsubSummary
  readonly multipleSubstCommonFeatureRules: number
  readonly reverseChainFeatures: string[]
  readonly reverseChainScriptRequired: boolean
}

export interface LookupFeatureRef {
  readonly tag: string
  readonly scriptRequired: boolean
}

export interface ParsedScriptList {
  readonly scripts: string[]
  readonly requiredFeatureIndices: Set<number>
  readonly capOverflow: boolean
}

export interface ParsedFeatureList {
  readonly lookupToFeatures: Map<number, LookupFeatureRef[]>
  readonly requiredSet: Set<string>
  readonly optionalSet: Set<string>
  readonly capOverflow: boolean
}

export function emptyGsubSummary(): GsubSummary {
  return {
    present: false,
    byteSize: 0,
    byteRatio: 0,
    lookupCount: 0,
    subtableCount: 0,
    extensionWrapperCount: 0,
    lookupTypeCounts: {},
    estimatedRuleCount: 0,
    scripts: [],
    requiredFeatures: [],
    optionalFeatures: [],
    requiredActiveLookupFeatures: [],
    optionalActiveLookupFeatures: [],
    hasMultipleSubst: false,
    hasContextSubst: false,
    hasChainContextSubst: false,
    hasReverseChainSubst: false,
    maxLigatureComponents: 0,
    longLigatureCount: 0,
    maxMultipleSubstExpansion: 0,
    capOverflow: false,
  }
}

export function sumRuleSets(
  data: Uint8Array,
  off: number,
  countRel: number,
  arrayRel: number,
  capState: { capOverflow: boolean },
  budget: { remaining: number },
): number {
  const setCount = Math.min(
    readU16BE(data, off + countRel) ?? 0,
    MAX_GSUB_SETS_PER_SUBTABLE,
  )
  let total = 0
  for (let i = 0; i < setCount; i += 1) {
    if (budget.remaining === 0) {
      capState.capOverflow = true
      break
    }
    budget.remaining -= 1
    const setRel = readU16BE(data, off + arrayRel + i * 2)
    if (setRel === undefined) {
      break
    }
    if (setRel !== 0) {
      total += readU16BE(data, off + setRel) ?? 0
    }
  }
  return total
}

function inspectMultipleSubst(
  data: Uint8Array,
  off: number,
  summary: GsubSummary,
  budget: { remaining: number },
): number {
  const seqCount = readU16BE(data, off + 4) ?? 0
  const cappedSeqs = Math.min(seqCount, MAX_GSUB_SETS_PER_SUBTABLE)
  for (let i = 0; i < cappedSeqs; i += 1) {
    const seqRel = readU16BE(data, off + 6 + i * 2)
    if (seqRel === undefined) {
      break
    }
    if (budget.remaining === 0) {
      summary.capOverflow = true
      break
    }
    budget.remaining -= 1
    if (seqRel === 0) {
      continue
    }
    const glyphCount = readU16BE(data, off + seqRel)
    if (
      glyphCount !== undefined &&
      glyphCount > summary.maxMultipleSubstExpansion
    ) {
      summary.maxMultipleSubstExpansion = glyphCount
    }
  }
  return seqCount
}

function inspectLigatureSubst(
  data: Uint8Array,
  off: number,
  summary: GsubSummary,
  budget: { remaining: number },
): number {
  const setCount = Math.min(
    readU16BE(data, off + 4) ?? 0,
    MAX_GSUB_SETS_PER_SUBTABLE,
  )
  let total = 0
  for (let i = 0; i < setCount; i += 1) {
    if (budget.remaining === 0) {
      summary.capOverflow = true
      break
    }
    budget.remaining -= 1
    const setRel = readU16BE(data, off + 6 + i * 2)
    if (setRel === undefined) {
      break
    }
    if (setRel === 0) {
      continue
    }
    const setOff = off + setRel
    const ligCount = readU16BE(data, setOff)
    if (ligCount === undefined) {
      continue
    }
    total += ligCount
    const cappedLigs = Math.min(ligCount, MAX_GSUB_SETS_PER_SUBTABLE)
    for (let li = 0; li < cappedLigs; li += 1) {
      const ligRel = readU16BE(data, setOff + 2 + li * 2)
      if (ligRel === undefined) {
        break
      }
      if (budget.remaining === 0) {
        summary.capOverflow = true
        break
      }
      budget.remaining -= 1
      if (ligRel === 0) {
        continue
      }
      const compCount = readU16BE(data, setOff + ligRel + 2)
      if (compCount !== undefined) {
        if (compCount > summary.maxLigatureComponents) {
          summary.maxLigatureComponents = compCount
        }
        if (compCount >= GSUB_LONG_LIGATURE_THRESHOLD) {
          summary.longLigatureCount += 1
        }
      }
    }
  }
  return total
}

function estimateContextRules(
  data: Uint8Array,
  off: number,
  format: number,
  isChain: boolean,
  summary: GsubSummary,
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

function estimateReverseChainRules(data: Uint8Array, off: number): number {
  const backCount = readU16BE(data, off + 4) ?? 0
  const lookOff = off + 6 + backCount * 2
  const lookCount = readU16BE(data, lookOff) ?? 0
  return Math.max(1, readU16BE(data, lookOff + 2 + lookCount * 2) ?? 1)
}

function estimateSingleSubstRules(
  data: Uint8Array,
  format: number,
  off: number,
): number {
  if (format === 1) {
    return 1
  }
  return format === 2 ? (readU16BE(data, off + 4) ?? 0) : 0
}

function inspectSubtable(
  data: Uint8Array,
  lookupType: number,
  off: number,
  summary: GsubSummary,
  budget: { remaining: number },
): number {
  const format = readU16BE(data, off)
  if (format === undefined) {
    return 0
  }
  switch (lookupType) {
    case 1:
      return estimateSingleSubstRules(data, format, off)
    case 2:
      return format === 1 ? inspectMultipleSubst(data, off, summary, budget) : 0
    case 3:
      return format === 1 ? (readU16BE(data, off + 4) ?? 0) : 0
    case 4:
      return format === 1 ? inspectLigatureSubst(data, off, summary, budget) : 0
    case 5:
    case 6:
      return estimateContextRules(
        data,
        off,
        format,
        lookupType === 6,
        summary,
        budget,
      )
    case 8:
      return format === 1 ? estimateReverseChainRules(data, off) : 0
    default:
      return 0
  }
}

function parseScriptRecordLangs(
  data: Uint8Array,
  scriptOff: number,
  required: Set<number>,
): boolean {
  const defaultLangRel = readU16BE(data, scriptOff)
  if (defaultLangRel === undefined) {
    return false
  }
  if (defaultLangRel !== 0) {
    const reqIdx = readU16BE(data, scriptOff + defaultLangRel + 2)
    if (reqIdx !== undefined && reqIdx !== 0xff_ff) {
      required.add(reqIdx)
    }
  }
  const rawLangCount = readU16BE(data, scriptOff + 2) ?? 0
  const capOverflow = rawLangCount > MAX_GSUB_SCRIPTS
  const langCount = Math.min(rawLangCount, MAX_GSUB_SCRIPTS)
  for (let li = 0; li < langCount; li += 1) {
    const langRel = readU16BE(data, scriptOff + 4 + li * 6 + 4)
    if (langRel === undefined) {
      break
    }
    const reqIdx = readU16BE(data, scriptOff + langRel + 2)
    if (reqIdx !== undefined && reqIdx !== 0xff_ff) {
      required.add(reqIdx)
    }
  }
  return capOverflow
}

export function parseScriptList(
  data: Uint8Array,
  scriptListOff: number,
): ParsedScriptList {
  const scripts = new Set<string>()
  const required = new Set<number>()
  let capOverflow = false
  if (scriptListOff === 0 || scriptListOff + 2 > data.length) {
    return { scripts: [], requiredFeatureIndices: required, capOverflow }
  }
  const rawScriptCount = readU16BE(data, scriptListOff) ?? 0
  if (rawScriptCount > MAX_GSUB_SCRIPTS) {
    capOverflow = true
  }
  const scriptCount = Math.min(rawScriptCount, MAX_GSUB_SCRIPTS)
  for (let si = 0; si < scriptCount; si += 1) {
    const recOff = scriptListOff + 2 + si * 6
    const scriptTag = readTag(data, recOff)
    const scriptRel = readU16BE(data, recOff + 4)
    if (scriptTag === undefined || scriptRel === undefined) {
      break
    }
    scripts.add(scriptTag)
    if (parseScriptRecordLangs(data, scriptListOff + scriptRel, required)) {
      capOverflow = true
    }
  }
  return {
    scripts: [...scripts].toSorted(),
    requiredFeatureIndices: required,
    capOverflow,
  }
}

export function parseFeatureList(
  data: Uint8Array,
  featureListOff: number,
  scriptRequiredIndices: ReadonlySet<number>,
): ParsedFeatureList {
  const lookupToFeatures = new Map<number, LookupFeatureRef[]>()
  const requiredSet = new Set<string>()
  const optionalSet = new Set<string>()
  let capOverflow = false
  if (featureListOff === 0 || featureListOff + 2 > data.length) {
    return { lookupToFeatures, requiredSet, optionalSet, capOverflow }
  }
  const rawFeatureCount = readU16BE(data, featureListOff) ?? 0
  if (rawFeatureCount > MAX_GSUB_FEATURES) {
    capOverflow = true
  }
  const featureCount = Math.min(rawFeatureCount, MAX_GSUB_FEATURES)
  for (let i = 0; i < featureCount; i += 1) {
    const recOff = featureListOff + 2 + i * 6
    const tag = readTag(data, recOff)
    const featRel = readU16BE(data, recOff + 4)
    if (tag === undefined || featRel === undefined) {
      break
    }
    const scriptRequired = scriptRequiredIndices.has(i)
    if (scriptRequired || ALL_REQUIRED_FEATURES.has(tag)) {
      requiredSet.add(tag)
    } else {
      optionalSet.add(tag)
    }
    const featOff = featureListOff + featRel
    const lookupIdxCount = readU16BE(data, featOff + 2) ?? 0
    if (lookupIdxCount > MAX_GSUB_LOOKUPS) {
      capOverflow = true
    }
    const capped = Math.min(lookupIdxCount, MAX_GSUB_LOOKUPS)
    for (let li = 0; li < capped; li += 1) {
      const lookupIdx = readU16BE(data, featOff + 4 + li * 2)
      if (lookupIdx === undefined) {
        break
      }
      let list = lookupToFeatures.get(lookupIdx)
      if (!list) {
        list = []
        lookupToFeatures.set(lookupIdx, list)
      }
      list.push({ tag, scriptRequired })
    }
  }
  return { lookupToFeatures, requiredSet, optionalSet, capOverflow }
}

function unwrapSubtable(
  data: Uint8Array,
  rawType: number,
  stOff: number,
): { readonly effType: number; readonly effOff: number } | undefined {
  if (rawType !== 7) {
    return rawType === 0 ? undefined : { effType: rawType, effOff: stOff }
  }
  if (readU16BE(data, stOff) !== 1) {
    return undefined
  }
  const effType = readU16BE(data, stOff + 2) ?? 0
  const extRel = readU32BE(data, stOff + 4)
  if (effType === 0 || effType === 7 || extRel === undefined) {
    return undefined
  }
  return { effType, effOff: stOff + extRel }
}

function inspectLookup(
  data: Uint8Array,
  lookupOff: number,
  summary: GsubSummary,
  budget: { remaining: number },
): { readonly effectiveTypes: Set<number>; readonly type2Rules: number } {
  const effectiveTypes = new Set<number>()
  let type2Rules = 0
  const rawType = readU16BE(data, lookupOff)
  const subtableCount = readU16BE(data, lookupOff + 4)
  if (rawType === undefined || subtableCount === undefined) {
    return { effectiveTypes, type2Rules }
  }
  summary.subtableCount += subtableCount
  if (subtableCount > MAX_GSUB_SUBTABLES_PER_LOOKUP) {
    summary.capOverflow = true
  }
  if (rawType === 7) {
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
    const unwrapped = unwrapSubtable(data, rawType, lookupOff + stRel)
    if (!unwrapped) {
      continue
    }
    effectiveTypes.add(unwrapped.effType)
    const key = String(unwrapped.effType)
    summary.lookupTypeCounts[key] = (summary.lookupTypeCounts[key] ?? 0) + 1
    const rules = inspectSubtable(
      data,
      unwrapped.effType,
      unwrapped.effOff,
      summary,
      budget,
    )
    summary.estimatedRuleCount += rules
    if (unwrapped.effType === 2) {
      type2Rules += rules
    }
  }
  return { effectiveTypes, type2Rules }
}

function recordActiveLookupFeatures(
  feats: readonly LookupFeatureRef[],
  reqActive: Set<string>,
  optActive: Set<string>,
): void {
  for (const { tag, scriptRequired } of feats) {
    if (scriptRequired || CORE_REQUIRED_FEATURES.has(tag)) {
      reqActive.add(tag)
    } else if (!ALL_REQUIRED_FEATURES.has(tag)) {
      optActive.add(tag)
    }
  }
}

function recordGsubLookupFeatures(
  feats: readonly LookupFeatureRef[] | undefined,
  effectiveTypes: ReadonlySet<number>,
  type2Rules: number,
  reqActive: Set<string>,
  optActive: Set<string>,
  reverseChainFeatures: Set<string>,
  reverseChainState: { scriptRequired: boolean },
): number {
  if (!feats) {
    return 0
  }
  if (
    effectiveTypes.has(2) ||
    effectiveTypes.has(5) ||
    effectiveTypes.has(6) ||
    effectiveTypes.has(8)
  ) {
    recordActiveLookupFeatures(feats, reqActive, optActive)
  }
  if (effectiveTypes.has(8)) {
    for (const f of feats) {
      reverseChainFeatures.add(f.tag)
      if (f.scriptRequired) {
        reverseChainState.scriptRequired = true
      }
    }
  }
  return type2Rules > 0 && feats.some(f => COMMON_SHAPING_FEATURES.has(f.tag))
    ? type2Rules
    : 0
}

function inspectGsubLookupList(
  data: Uint8Array,
  lookupListOff: number,
  lookupToFeatures: ReadonlyMap<number, readonly LookupFeatureRef[]>,
  summary: GsubSummary,
  reqActive: Set<string>,
  optActive: Set<string>,
  reverseChainFeatures: Set<string>,
  reverseChainState: { scriptRequired: boolean },
): number {
  if (lookupListOff === 0 || lookupListOff + 2 > data.length) {
    return 0
  }
  const lookupCount = readU16BE(data, lookupListOff) ?? 0
  summary.lookupCount = lookupCount
  if (lookupCount > MAX_GSUB_LOOKUPS) {
    summary.capOverflow = true
  }
  let multipleSubstCommonFeatureRules = 0
  const budget = { remaining: MAX_GSUB_INNER_ENTRIES }
  const cappedLookups = Math.min(lookupCount, MAX_GSUB_LOOKUPS)
  for (let li = 0; li < cappedLookups; li += 1) {
    const lookupRel = readU16BE(data, lookupListOff + 2 + li * 2)
    if (lookupRel === undefined) {
      break
    }
    const { effectiveTypes, type2Rules } = inspectLookup(
      data,
      lookupListOff + lookupRel,
      summary,
      budget,
    )
    multipleSubstCommonFeatureRules += recordGsubLookupFeatures(
      lookupToFeatures.get(li),
      effectiveTypes,
      type2Rules,
      reqActive,
      optActive,
      reverseChainFeatures,
      reverseChainState,
    )
  }
  return multipleSubstCommonFeatureRules
}

export function inspectGsubDetailed(
  data: Uint8Array,
  totalFaceBytes: number,
): GsubInspection {
  const summary = emptyGsubSummary()
  summary.present = true
  summary.byteSize = data.length
  summary.byteRatio =
    totalFaceBytes > 0
      ? Math.round((data.length / totalFaceBytes) * 10_000) / 10_000
      : 0

  if (data.length < 10) {
    return {
      summary,
      multipleSubstCommonFeatureRules: 0,
      reverseChainFeatures: [],
      reverseChainScriptRequired: false,
    }
  }
  const scriptListOff = readU16BE(data, 4) ?? 0
  const featureListOff = readU16BE(data, 6) ?? 0
  const lookupListOff = readU16BE(data, 8) ?? 0
  const scriptInfo = parseScriptList(data, scriptListOff)
  summary.scripts = scriptInfo.scripts
  summary.capOverflow ||= scriptInfo.capOverflow

  const featureInfo = parseFeatureList(
    data,
    featureListOff,
    scriptInfo.requiredFeatureIndices,
  )
  summary.capOverflow ||= featureInfo.capOverflow

  const reqActive = new Set<string>()
  const optActive = new Set<string>()
  const reverseChainFeatures = new Set<string>()
  const reverseChainState = { scriptRequired: false }
  const multipleSubstCommonFeatureRules = inspectGsubLookupList(
    data,
    lookupListOff,
    featureInfo.lookupToFeatures,
    summary,
    reqActive,
    optActive,
    reverseChainFeatures,
    reverseChainState,
  )

  summary.hasMultipleSubst = (summary.lookupTypeCounts['2'] ?? 0) > 0
  summary.hasContextSubst = (summary.lookupTypeCounts['5'] ?? 0) > 0
  summary.hasChainContextSubst = (summary.lookupTypeCounts['6'] ?? 0) > 0
  summary.hasReverseChainSubst = (summary.lookupTypeCounts['8'] ?? 0) > 0
  summary.requiredFeatures = [...featureInfo.requiredSet].toSorted()
  summary.optionalFeatures = [...featureInfo.optionalSet].toSorted()
  summary.requiredActiveLookupFeatures = [...reqActive].toSorted()
  summary.optionalActiveLookupFeatures = [...optActive].toSorted()
  return {
    summary,
    multipleSubstCommonFeatureRules,
    reverseChainFeatures: [...reverseChainFeatures].toSorted(),
    reverseChainScriptRequired: reverseChainState.scriptRequired,
  }
}

export function inspectGsub(
  data: Uint8Array,
  totalFaceBytes: number,
): GsubSummary {
  return inspectGsubDetailed(data, totalFaceBytes).summary
}

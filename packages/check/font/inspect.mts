/**
 * @file Zero-execution static font and smartfont inspector producing
 *   deterministic telemetry matching `pulk-guard inspect-font --json`.
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'

import {
  MAX_INPUT_BYTES,
  parseFontContainer,
  readTag,
  readU16BE,
  type FontContainerFormat,
  type ParsedFace,
} from './container.mts'
import {
  emptyGposSummary,
  inspectGposDetailed,
  type GposSummary,
} from './gpos.mts'
import {
  GSUB_LONG_LIGATURE_THRESHOLD,
  REVERSE_CHAIN_SUSPICIOUS_FEATURES,
  emptyGsubSummary,
  inspectGsubDetailed,
  type GsubSummary,
} from './gsub.mts'
import {
  MAX_SVG_DOCS,
  emptySvgSummary,
  inspectSvgTableWithLimits,
  type SvgTableSummary,
} from './svg.mts'
import {
  emptyColorSummary,
  emptyStateMachineSummary,
  emptyVariationSummary,
  inspectColorTables,
  inspectFvar,
  inspectGlyphMapping,
  inspectStateMachines,
  type ColorTablesSummary,
  type GlyphMappingSummary,
  type StateMachineTablesSummary,
  type VariationAxesSummary,
} from './tables.mts'

import {
  GPOS_MASSIVE_RULE_THRESHOLD,
  GPOS_REQUIRED_ACTIVE_BYTES_THRESHOLD,
  GPOS_REQUIRED_ACTIVE_MIN_RULES_FOR_BYTES,
  GPOS_REQUIRED_ACTIVE_RULE_THRESHOLD,
  GPOS_REVIEW_BYTE_THRESHOLD,
  GPOS_REVIEW_RATIO_THRESHOLD,
  GSUB_MASSIVE_RULE_THRESHOLD,
  GSUB_MULTIPLE_SUBST_EXPANSION_THRESHOLD,
  GSUB_MULTIPLE_SUBST_VOLUME_THRESHOLD,
  GSUB_REQUIRED_ACTIVE_BYTES_THRESHOLD,
  GSUB_REQUIRED_ACTIVE_RULE_THRESHOLD,
  GSUB_REVIEW_BYTE_THRESHOLD,
  GSUB_REVIEW_RATIO_THRESHOLD,
  GSUB_SMARTFONT_LOOKUP_CHAIN_THRESHOLD,
  GSUB_WIDE_CONTEXT_THRESHOLD,
  GSUB_WORD_SWAP_MIN_SPAN,
  STATE_MACHINE_REVIEW_BYTES_THRESHOLD,
  UNMAPPED_RATIO_HIGH_THRESHOLD,
} from './constants.generated.mts'

export type FontVerdict = 'allow' | 'review' | 'block'
export type FindingSeverity = 'info' | 'warn' | 'block'

export interface FontFinding {
  readonly code: string
  readonly severity: FindingSeverity
  readonly table: string | null
  readonly message: string
}

export interface FontInspectionReport {
  readonly container: FontContainerFormat
  readonly sha256: string
  readonly inputBytes: number
  readonly decompressedBytes: number
  readonly expansionRatio: number
  readonly faceCount: number
  readonly tables: readonly string[]
  readonly duplicateTables: readonly string[]
  readonly hasWasmTable: boolean
  readonly wasmBytes: number
  readonly svg: SvgTableSummary
  readonly stateMachines: StateMachineTablesSummary
  readonly gsub: GsubSummary
  readonly gpos: GposSummary
  readonly color: ColorTablesSummary
  readonly variation: VariationAxesSummary
  readonly glyphMapping: GlyphMappingSummary
  readonly isSmartfont: boolean
  readonly verdict: FontVerdict
  readonly findings: readonly FontFinding[]
}

export type InspectFontResult =
  | { readonly ok: true; readonly report: FontInspectionReport }
  | { readonly ok: false; readonly error: string }

interface MergeState {
  allTables: Set<string>
  duplicateTables: Set<string>
  hasWasmTable: boolean
  wasmBytes: number
  svg: SvgTableSummary
  svgBomb: string | null
  stateMachines: StateMachineTablesSummary
  gsub: GsubSummary
  gsubMultipleSubstCommonRules: number
  gsubReverseChainFeatures: Set<string>
  gsubReverseChainScriptRequired: boolean
  gpos: GposSummary
  gposActiveRuleCount: number
  color: ColorTablesSummary
  variation: VariationAxesSummary
  glyphMapping: GlyphMappingSummary
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function inferContainerFormat(bytes: Uint8Array): FontContainerFormat {
  const sig = readTag(bytes, 0)
  if (sig === 'wOFF') {
    return 'woff1'
  }
  if (sig === 'wOF2') {
    return 'woff2'
  }
  if (sig === 'ttcf') {
    return 'true_type_collection'
  }
  if (sig === 'OTTO') {
    return 'sfnt_open_type_cff'
  }
  return 'sfnt_true_type'
}

function buildBombReport(
  rawBytes: Uint8Array,
  reason: string,
  inputBytes: number,
): FontInspectionReport {
  return {
    container: inferContainerFormat(rawBytes),
    sha256: sha256Hex(rawBytes),
    inputBytes,
    decompressedBytes: 0,
    expansionRatio: 0,
    faceCount: 0,
    tables: [],
    duplicateTables: [],
    hasWasmTable: false,
    wasmBytes: 0,
    svg: emptySvgSummary(),
    stateMachines: emptyStateMachineSummary(),
    gsub: emptyGsubSummary(),
    gpos: emptyGposSummary(),
    color: emptyColorSummary(),
    variation: emptyVariationSummary(),
    glyphMapping: { numGlyphs: 0, mappedGlyphs: 0, unmappedGlyphRatio: 0 },
    isSmartfont: false,
    verdict: 'block',
    findings: [
      {
        code: 'decompression_bomb',
        severity: 'block',
        table: null,
        message: reason,
      },
    ],
  }
}

function mergeSortedUnique(
  target: string[],
  incoming: readonly string[],
): void {
  const set = new Set([...target, ...incoming])
  target.length = 0
  target.push(...[...set].toSorted())
}

function maxNullable(a: number | null, b: number | null): number | null {
  if (b === null) {
    return a
  }
  return a === null || b > a ? b : a
}

function mergeSvg(face: ParsedFace, state: MergeState): void {
  const svgList = face.tables.get('SVG ')
  if (!svgList) {
    return
  }
  for (const svgData of svgList) {
    const { summary: faceSvg, decompressionBomb } =
      inspectSvgTableWithLimits(svgData)
    state.svgBomb ??= decompressionBomb
    state.svg.present = true
    state.svg.byteSize += faceSvg.byteSize
    state.svg.documentCount += faceSvg.documentCount
    state.svg.hasScript ||= faceSvg.hasScript
    state.svg.hasEventHandler ||= faceSvg.hasEventHandler
    state.svg.hasForeignObject ||= faceSvg.hasForeignObject
    state.svg.hasJavascriptUri ||= faceSvg.hasJavascriptUri
    state.svg.hasExternalRef ||= faceSvg.hasExternalRef
    state.svg.capOverflow ||= faceSvg.capOverflow
  }
}

function mergeStateMachines(face: ParsedFace, state: MergeState): void {
  for (const data of face.tables.get('morx') ?? []) {
    const faceSm = inspectStateMachines(data, undefined, undefined)
    state.stateMachines.hasMorx ||= faceSm.hasMorx
    state.stateMachines.morxBytes += faceSm.morxBytes
    state.stateMachines.morxChains += faceSm.morxChains
  }
  for (const data of face.tables.get('mort') ?? []) {
    const faceSm = inspectStateMachines(undefined, data, undefined)
    state.stateMachines.hasMort ||= faceSm.hasMort
    state.stateMachines.mortBytes += faceSm.mortBytes
    state.stateMachines.mortChains += faceSm.mortChains
  }
  for (const data of face.tables.get('Silf') ?? []) {
    const faceSm = inspectStateMachines(undefined, undefined, data)
    state.stateMachines.hasSilf ||= faceSm.hasSilf
    state.stateMachines.silfBytes += faceSm.silfBytes
    state.stateMachines.silfSubtables += faceSm.silfSubtables
  }
}

function mergeGsub(face: ParsedFace, state: MergeState): void {
  const gsubList = face.tables.get('GSUB')
  if (!gsubList) {
    return
  }
  for (const gsubData of gsubList) {
    const detailed = inspectGsubDetailed(gsubData, face.totalTableBytes)
    const faceGsub = detailed.summary
    state.gsubMultipleSubstCommonRules +=
      detailed.multipleSubstCommonFeatureRules
    for (const feat of detailed.reverseChainFeatures) {
      state.gsubReverseChainFeatures.add(feat)
    }
    state.gsubReverseChainScriptRequired ||= detailed.reverseChainScriptRequired

    state.gsub.present = true
    state.gsub.byteSize += faceGsub.byteSize
    state.gsub.byteRatio = Math.max(state.gsub.byteRatio, faceGsub.byteRatio)
    state.gsub.lookupCount += faceGsub.lookupCount
    state.gsub.subtableCount += faceGsub.subtableCount
    state.gsub.extensionWrapperCount += faceGsub.extensionWrapperCount
    state.gsub.estimatedRuleCount += faceGsub.estimatedRuleCount
    state.gsub.chainedContextLookupCount += faceGsub.chainedContextLookupCount
    state.gsub.featureVariationCount += faceGsub.featureVariationCount
    for (const [k, count] of Object.entries(faceGsub.lookupTypeCounts)) {
      state.gsub.lookupTypeCounts[k] =
        (state.gsub.lookupTypeCounts[k] ?? 0) + count
    }
    state.gsub.hasMultipleSubst ||= faceGsub.hasMultipleSubst
    state.gsub.hasContextSubst ||= faceGsub.hasContextSubst
    state.gsub.hasChainContextSubst ||= faceGsub.hasChainContextSubst
    state.gsub.hasReverseChainSubst ||= faceGsub.hasReverseChainSubst
    state.gsub.maxLigatureComponents = Math.max(
      state.gsub.maxLigatureComponents,
      faceGsub.maxLigatureComponents,
    )
    state.gsub.longLigatureCount += faceGsub.longLigatureCount
    state.gsub.maxContextSpan = Math.max(
      state.gsub.maxContextSpan,
      faceGsub.maxContextSpan,
    )
    state.gsub.wideContextRuleCount += faceGsub.wideContextRuleCount
    state.gsub.maxMultipleSubstExpansion = Math.max(
      state.gsub.maxMultipleSubstExpansion,
      faceGsub.maxMultipleSubstExpansion,
    )
    state.gsub.capOverflow ||= faceGsub.capOverflow
    mergeSortedUnique(state.gsub.scripts, faceGsub.scripts)
    mergeSortedUnique(state.gsub.requiredFeatures, faceGsub.requiredFeatures)
    mergeSortedUnique(state.gsub.optionalFeatures, faceGsub.optionalFeatures)
    mergeSortedUnique(
      state.gsub.requiredActiveLookupFeatures,
      faceGsub.requiredActiveLookupFeatures,
    )
    mergeSortedUnique(
      state.gsub.optionalActiveLookupFeatures,
      faceGsub.optionalActiveLookupFeatures,
    )
  }
}

function mergeGpos(face: ParsedFace, state: MergeState): void {
  const gposList = face.tables.get('GPOS')
  if (!gposList) {
    return
  }
  for (const gposData of gposList) {
    const detailed = inspectGposDetailed(gposData, face.totalTableBytes)
    const faceGpos = detailed.summary
    state.gposActiveRuleCount += detailed.activeRuleCount

    state.gpos.present = true
    state.gpos.byteSize += faceGpos.byteSize
    state.gpos.byteRatio = Math.max(state.gpos.byteRatio, faceGpos.byteRatio)
    state.gpos.lookupCount += faceGpos.lookupCount
    state.gpos.subtableCount += faceGpos.subtableCount
    state.gpos.extensionWrapperCount += faceGpos.extensionWrapperCount
    state.gpos.estimatedRuleCount += faceGpos.estimatedRuleCount
    state.gpos.featureVariationCount += faceGpos.featureVariationCount
    for (const [k, count] of Object.entries(faceGpos.lookupTypeCounts)) {
      state.gpos.lookupTypeCounts[k] =
        (state.gpos.lookupTypeCounts[k] ?? 0) + count
    }
    state.gpos.hasContextPos ||= faceGpos.hasContextPos
    state.gpos.hasChainContextPos ||= faceGpos.hasChainContextPos
    state.gpos.capOverflow ||= faceGpos.capOverflow
    mergeSortedUnique(
      state.gpos.requiredActiveLookupFeatures,
      faceGpos.requiredActiveLookupFeatures,
    )
    mergeSortedUnique(
      state.gpos.optionalActiveLookupFeatures,
      faceGpos.optionalActiveLookupFeatures,
    )
  }
}

function mergeColorAndVariation(face: ParsedFace, state: MergeState): void {
  for (const data of face.tables.get('COLR') ?? []) {
    const faceColor = inspectColorTables(data, undefined)
    if (faceColor.hasColr) {
      state.color.hasColr = true
      state.color.colrBytes += faceColor.colrBytes
      state.color.colrVersion = maxNullable(
        state.color.colrVersion,
        faceColor.colrVersion,
      )
    }
  }
  for (const data of face.tables.get('CPAL') ?? []) {
    const faceColor = inspectColorTables(undefined, data)
    if (faceColor.hasCpal) {
      state.color.hasCpal = true
      state.color.cpalBytes += faceColor.cpalBytes
      state.color.cpalPalettes = maxNullable(
        state.color.cpalPalettes,
        faceColor.cpalPalettes,
      )
      state.color.cpalEntries = maxNullable(
        state.color.cpalEntries,
        faceColor.cpalEntries,
      )
    }
  }
  for (const data of face.tables.get('fvar') ?? []) {
    const faceVar = inspectFvar(data)
    if (faceVar.hasFvar) {
      state.variation.hasFvar = true
      state.variation.axisCount = Math.max(
        state.variation.axisCount,
        faceVar.axisCount,
      )
      mergeSortedUnique(state.variation.customAxes, faceVar.customAxes)
    }
  }
}

function mergeGlyphMapping(face: ParsedFace, state: MergeState): void {
  const maxpList = face.tables.get('maxp')
  let bestMaxp: Uint8Array | undefined
  let bestGlyphs = -1
  if (maxpList) {
    for (const data of maxpList) {
      const n = readU16BE(data, 4) ?? 0
      if (n >= bestGlyphs) {
        bestGlyphs = n
        bestMaxp = data
      }
    }
  }
  const cmapList = face.tables.get('cmap')
  const cmaps: Array<Uint8Array | undefined> =
    cmapList && cmapList.length > 0 ? cmapList : [undefined]
  for (const cmapData of cmaps) {
    const faceGlyph = inspectGlyphMapping(bestMaxp, cmapData)
    if (
      faceGlyph.unmappedGlyphRatio > state.glyphMapping.unmappedGlyphRatio ||
      state.glyphMapping.numGlyphs === 0
    ) {
      state.glyphMapping = faceGlyph
    }
  }
}

function mergeFace(face: ParsedFace, state: MergeState): void {
  for (const tag of face.tables.keys()) {
    state.allTables.add(tag)
  }
  for (const tag of face.duplicateTags) {
    state.duplicateTables.add(tag)
  }
  for (const wasm of face.tables.get('Wasm') ?? []) {
    state.hasWasmTable = true
    state.wasmBytes += wasm.length
  }
  mergeSvg(face, state)
  mergeStateMachines(face, state)
  mergeGsub(face, state)
  mergeGpos(face, state)
  mergeColorAndVariation(face, state)
  mergeGlyphMapping(face, state)
}

function isNonArabicScript(scripts: readonly string[]): boolean {
  if (scripts.length === 0) {
    return true
  }
  if (!scripts.includes('arab')) {
    return true
  }
  return scripts.some(s => s !== 'arab' && s !== 'DFLT')
}

function pushSvgFindings(svg: SvgTableSummary, findings: FontFinding[]): void {
  if (!svg.present) {
    return
  }
  const checks: ReadonlyArray<readonly [boolean, string, string]> = [
    [
      svg.hasScript,
      'svg_script',
      'OpenType `SVG ` table contains a `<script>` or `<handler>` element',
    ],
    [
      svg.hasEventHandler,
      'svg_event_handler',
      'OpenType `SVG ` table contains an inline `on*=` event handler or SMIL event target',
    ],
    [
      svg.hasForeignObject,
      'svg_foreign_object',
      'OpenType `SVG ` table contains `<foreignObject>`',
    ],
    [
      svg.hasJavascriptUri,
      'svg_javascript_uri',
      'OpenType `SVG ` table contains an active script/data URI',
    ],
    [
      svg.hasExternalRef,
      'svg_external_ref',
      'OpenType `SVG ` table contains an external URL reference',
    ],
  ]
  for (const [triggered, code, message] of checks) {
    if (triggered) {
      findings.push({ code, severity: 'block', table: 'SVG ', message })
    }
  }
  if (svg.capOverflow) {
    findings.push({
      code: 'table_cap_overflow',
      severity: 'block',
      table: 'SVG ',
      message: `OpenType \`SVG \` table document count exceeds inspection cap (${svg.documentCount} > ${MAX_SVG_DOCS})`,
    })
  }
}

function pushStateMachineFindings(
  stateMachines: StateMachineTablesSummary,
  glyphMapping: GlyphMappingSummary,
  findings: FontFinding[],
): void {
  if (
    !stateMachines.hasMorx &&
    !stateMachines.hasMort &&
    !stateMachines.hasSilf
  ) {
    return
  }
  const smBytes =
    stateMachines.morxBytes + stateMachines.mortBytes + stateMachines.silfBytes
  const severity: FindingSeverity =
    smBytes >= STATE_MACHINE_REVIEW_BYTES_THRESHOLD ||
    glyphMapping.unmappedGlyphRatio >= UNMAPPED_RATIO_HIGH_THRESHOLD
      ? 'warn'
      : 'info'
  const names: string[] = []
  if (stateMachines.hasMorx) {
    names.push('morx')
  }
  if (stateMachines.hasMort) {
    names.push('mort')
  }
  if (stateMachines.hasSilf) {
    names.push('Silf')
  }
  findings.push({
    code: 'state_machine_table',
    severity,
    table: names.join(','),
    message: `font contains state-machine shaping table(s) (${names.join(', ')}, ${smBytes} bytes)`,
  })
}

function pushUnmappedGlyphFindings(
  hasActiveLookup: boolean,
  color: ColorTablesSummary,
  glyphMapping: GlyphMappingSummary,
  findings: FontFinding[],
): void {
  if (
    !hasActiveLookup ||
    glyphMapping.unmappedGlyphRatio < UNMAPPED_RATIO_HIGH_THRESHOLD
  ) {
    return
  }
  if (color.hasColr || color.hasCpal) {
    findings.push({
      code: 'colr_active_shaping_unmapped_glyphs',
      severity: 'warn',
      table: 'COLR',
      message: `COLR/CPAL paired with active GSUB lookups and ${(glyphMapping.unmappedGlyphRatio * 100).toFixed(1)}% unmapped glyphs (${glyphMapping.mappedGlyphs}/${glyphMapping.numGlyphs} mapped)`,
    })
  } else if (glyphMapping.numGlyphs >= 64) {
    findings.push({
      code: 'high_unmapped_glyph_ratio',
      severity: 'warn',
      table: 'cmap',
      message: `${(glyphMapping.unmappedGlyphRatio * 100).toFixed(1)}% of glyphs are unmapped in cmap (${glyphMapping.mappedGlyphs}/${glyphMapping.numGlyphs} mapped) alongside active GSUB substitutions`,
    })
  }
}

function pushGsubSmartfontStructureFindings(
  gsub: GsubSummary,
  hasActiveLookup: boolean,
  findings: FontFinding[],
): void {
  if (gsub.chainedContextLookupCount >= GSUB_SMARTFONT_LOOKUP_CHAIN_THRESHOLD) {
    findings.push({
      code: 'gsub_smartfont_state_machine',
      severity: 'warn',
      table: 'GSUB',
      message: `GSUB chains ${gsub.chainedContextLookupCount} contextual substitution lookups across active shaping features (threshold >= ${GSUB_SMARTFONT_LOOKUP_CHAIN_THRESHOLD})`,
    })
  }
  if (
    gsub.featureVariationCount > 0 &&
    (hasActiveLookup ||
      gsub.maxLigatureComponents >= GSUB_LONG_LIGATURE_THRESHOLD)
  ) {
    findings.push({
      code: 'gsub_feature_variations_active_shaping',
      severity: 'warn',
      table: 'GSUB',
      message: `GSUB v1.1 declares ${gsub.featureVariationCount} FeatureVariation record(s) paired with active substitution lookups`,
    })
  }
}

function pushGsubPatternFindings(
  state: MergeState,
  hasActiveLookup: boolean,
  findings: FontFinding[],
): void {
  const { gsub } = state
  pushGsubSmartfontStructureFindings(gsub, hasActiveLookup, findings)
  if (gsub.maxLigatureComponents >= GSUB_LONG_LIGATURE_THRESHOLD) {
    findings.push({
      code: 'gsub_long_word_ligature',
      severity: 'warn',
      table: 'GSUB',
      message: `GSUB LookupType 4 contains ${gsub.longLigatureCount} long word-length ligature rule(s) (max ${gsub.maxLigatureComponents} components, threshold >= ${GSUB_LONG_LIGATURE_THRESHOLD})`,
    })
  }
  if (gsub.maxContextSpan >= GSUB_WIDE_CONTEXT_THRESHOLD) {
    findings.push({
      code: 'gsub_wide_context_rule',
      severity: 'warn',
      table: 'GSUB',
      message: `GSUB contextual substitution matches ${gsub.wideContextRuleCount} wide glyph sequence rule(s) (max span ${gsub.maxContextSpan} glyphs, threshold >= ${GSUB_WIDE_CONTEXT_THRESHOLD})`,
    })
  }
  if (
    gsub.maxLigatureComponents >= GSUB_WORD_SWAP_MIN_SPAN &&
    gsub.maxMultipleSubstExpansion >= GSUB_WORD_SWAP_MIN_SPAN
  ) {
    findings.push({
      code: 'gsub_word_swap_pipeline',
      severity: 'warn',
      table: 'GSUB',
      message: `GSUB combines multi-glyph ligature collapse (max ${gsub.maxLigatureComponents} components) with LookupType 2 glyph expansion (max ${gsub.maxMultipleSubstExpansion} glyphs)`,
    })
  }
  if (
    gsub.maxMultipleSubstExpansion >= GSUB_MULTIPLE_SUBST_EXPANSION_THRESHOLD ||
    state.gsubMultipleSubstCommonRules >= GSUB_MULTIPLE_SUBST_VOLUME_THRESHOLD
  ) {
    findings.push({
      code: 'gsub_multiple_subst_expansion',
      severity: 'warn',
      table: 'GSUB',
      message: `GSUB LookupType 2 performs 1-to-many glyph expansion (max expansion ${gsub.maxMultipleSubstExpansion}, ${state.gsubMultipleSubstCommonRules} rule(s) on common shaping features)`,
    })
  }
  if (!gsub.hasReverseChainSubst) {
    return
  }
  const revFeats = [...state.gsubReverseChainFeatures].toSorted()
  const onSuspiciousFeature =
    state.gsubReverseChainScriptRequired ||
    revFeats.some(f => REVERSE_CHAIN_SUSPICIOUS_FEATURES.has(f))
  if (onSuspiciousFeature || isNonArabicScript(gsub.scripts)) {
    const scriptsLabel =
      gsub.scripts.length === 0 ? 'none' : gsub.scripts.join(', ')
    const featuresLabel = revFeats.length === 0 ? 'none' : revFeats.join(', ')
    findings.push({
      code: 'gsub_reverse_chain_subst',
      severity: 'warn',
      table: 'GSUB',
      message: `GSUB LookupType 8 (ReverseChainSingleSubst) detected on non-Arabic script or common shaping feature (scripts: [${scriptsLabel}], features: [${featuresLabel}])`,
    })
  }
}

function pushGsubFindings(state: MergeState, findings: FontFinding[]): void {
  const { gsub } = state
  if (!gsub.present) {
    return
  }
  if (gsub.capOverflow) {
    findings.push({
      code: 'table_cap_overflow',
      severity: 'warn',
      table: 'GSUB',
      message:
        'GSUB table exceeded inspection iteration cap (possible padding/evasion)',
    })
  }

  const hasActiveLookup =
    gsub.hasMultipleSubst ||
    gsub.hasContextSubst ||
    gsub.hasChainContextSubst ||
    gsub.hasReverseChainSubst

  const isHeavyRequired =
    gsub.requiredActiveLookupFeatures.length > 0 &&
    (gsub.estimatedRuleCount >= GSUB_REQUIRED_ACTIVE_RULE_THRESHOLD ||
      gsub.byteSize >= GSUB_REQUIRED_ACTIVE_BYTES_THRESHOLD ||
      gsub.byteRatio >= GSUB_REVIEW_RATIO_THRESHOLD)
  if (isHeavyRequired) {
    findings.push({
      code: 'gsub_required_active_shaping',
      severity: 'warn',
      table: 'GSUB',
      message: `always-on GSUB feature(s) [${gsub.requiredActiveLookupFeatures.join(', ')}] drive active substitution lookups (${gsub.estimatedRuleCount} estimated rules, ${gsub.byteSize} bytes, ${(gsub.byteRatio * 100).toFixed(1)}% of font)`,
    })
  }

  const isHeavyProgram =
    gsub.byteSize >= GSUB_REVIEW_BYTE_THRESHOLD ||
    gsub.byteRatio >= GSUB_REVIEW_RATIO_THRESHOLD ||
    (hasActiveLookup && gsub.estimatedRuleCount >= GSUB_MASSIVE_RULE_THRESHOLD)
  if (isHeavyProgram) {
    findings.push({
      code: 'gsub_heavy_program',
      severity: 'warn',
      table: 'GSUB',
      message: `large GSUB shaping table (${gsub.byteSize} bytes, ${(gsub.byteRatio * 100).toFixed(1)}% of font, ${gsub.lookupCount} lookups, ${gsub.estimatedRuleCount} estimated rules)`,
    })
  }

  pushGsubPatternFindings(state, hasActiveLookup, findings)
  pushUnmappedGlyphFindings(
    hasActiveLookup,
    state.color,
    state.glyphMapping,
    findings,
  )
}

function pushGposFindings(state: MergeState, findings: FontFinding[]): void {
  const { gpos } = state
  if (!gpos.present) {
    return
  }
  if (gpos.capOverflow) {
    findings.push({
      code: 'table_cap_overflow',
      severity: 'warn',
      table: 'GPOS',
      message:
        'GPOS table exceeded inspection iteration cap (possible padding/evasion)',
    })
  }

  const hasActivePos = gpos.hasContextPos || gpos.hasChainContextPos
  const isHeavyRequired =
    gpos.requiredActiveLookupFeatures.length > 0 &&
    (state.gposActiveRuleCount >= GPOS_REQUIRED_ACTIVE_RULE_THRESHOLD ||
      (gpos.byteSize >= GPOS_REQUIRED_ACTIVE_BYTES_THRESHOLD &&
        state.gposActiveRuleCount >=
          GPOS_REQUIRED_ACTIVE_MIN_RULES_FOR_BYTES) ||
      gpos.byteRatio >= GPOS_REVIEW_RATIO_THRESHOLD)
  if (isHeavyRequired) {
    findings.push({
      code: 'gpos_required_active_positioning',
      severity: 'warn',
      table: 'GPOS',
      message: `always-on GPOS feature(s) [${gpos.requiredActiveLookupFeatures.join(', ')}] drive active contextual positioning (${state.gposActiveRuleCount} active rules, ${gpos.byteSize} bytes, ${(gpos.byteRatio * 100).toFixed(1)}% of font)`,
    })
  }

  const isHeavyProgram =
    (hasActivePos &&
      (gpos.byteSize >= GPOS_REVIEW_BYTE_THRESHOLD ||
        gpos.byteRatio >= GPOS_REVIEW_RATIO_THRESHOLD ||
        state.gposActiveRuleCount >= GPOS_MASSIVE_RULE_THRESHOLD)) ||
    (gpos.byteSize >= GPOS_REVIEW_BYTE_THRESHOLD &&
      gpos.byteRatio >= GPOS_REVIEW_RATIO_THRESHOLD)
  if (isHeavyProgram) {
    findings.push({
      code: 'gpos_heavy_program',
      severity: 'warn',
      table: 'GPOS',
      message: `large GPOS positioning table (${gpos.byteSize} bytes, ${(gpos.byteRatio * 100).toFixed(1)}% of font, ${gpos.lookupCount} lookups, ${gpos.estimatedRuleCount} estimated rules)`,
    })
  }
}

function pushVariationFindings(
  state: MergeState,
  findings: FontFinding[],
): void {
  if (!state.variation.hasFvar || state.variation.customAxes.length === 0) {
    return
  }
  const hasActiveShaping =
    (state.gsub.present &&
      (state.gsub.hasMultipleSubst ||
        state.gsub.hasContextSubst ||
        state.gsub.hasChainContextSubst ||
        state.gsub.hasReverseChainSubst ||
        state.gsub.maxLigatureComponents >= GSUB_LONG_LIGATURE_THRESHOLD)) ||
    state.gpos.hasContextPos ||
    state.gpos.hasChainContextPos ||
    state.color.hasColr ||
    state.color.hasCpal
  if (hasActiveShaping) {
    findings.push({
      code: 'fvar_custom_axes_active_shaping',
      severity: 'warn',
      table: 'fvar',
      message: `variable font declares custom fvar axis/axes [${state.variation.customAxes.join(', ')}] paired with active shaping or COLR tables`,
    })
  }
}

function evaluateFindings(
  state: MergeState,
  duplicateTables: readonly string[],
): FontFinding[] {
  const findings: FontFinding[] = []
  if (state.svgBomb !== null) {
    findings.push({
      code: 'decompression_bomb',
      severity: 'block',
      table: 'SVG ',
      message: state.svgBomb,
    })
  }
  if (duplicateTables.length > 0) {
    findings.push({
      code: 'duplicate_table_tag',
      severity: 'block',
      table: duplicateTables.join(','),
      message: `font container declares duplicate table tag(s) [${duplicateTables.join(', ')}] (polyglot directory bypass)`,
    })
  }
  if (state.hasWasmTable) {
    findings.push({
      code: 'wasm_table',
      severity: 'block',
      table: 'Wasm',
      message: `font contains executable WebAssembly shaper table (\`Wasm\`, ${state.wasmBytes} bytes)`,
    })
  }
  pushSvgFindings(state.svg, findings)
  pushStateMachineFindings(state.stateMachines, state.glyphMapping, findings)
  pushGsubFindings(state, findings)
  pushGposFindings(state, findings)
  pushVariationFindings(state, findings)
  return findings
}

function verdictFromFindings(findings: readonly FontFinding[]): FontVerdict {
  let verdict: FontVerdict = 'allow'
  for (const finding of findings) {
    if (finding.severity === 'block') {
      return 'block'
    }
    if (finding.severity === 'warn') {
      verdict = 'review'
    }
  }
  return verdict
}

export function inspectFontBytes(bytes: Uint8Array): InspectFontResult {
  const parsed = parseFontContainer(bytes)
  if (!parsed.ok) {
    if (parsed.kind === 'decompression_bomb') {
      return {
        ok: true,
        report: buildBombReport(bytes, parsed.message, bytes.length),
      }
    }
    return { ok: false, error: parsed.message }
  }

  const state: MergeState = {
    allTables: new Set<string>(),
    duplicateTables: new Set<string>(),
    hasWasmTable: false,
    wasmBytes: 0,
    svg: emptySvgSummary(),
    svgBomb: null,
    stateMachines: emptyStateMachineSummary(),
    gsub: emptyGsubSummary(),
    gsubMultipleSubstCommonRules: 0,
    gsubReverseChainFeatures: new Set<string>(),
    gsubReverseChainScriptRequired: false,
    gpos: emptyGposSummary(),
    gposActiveRuleCount: 0,
    color: emptyColorSummary(),
    variation: emptyVariationSummary(),
    glyphMapping: { numGlyphs: 0, mappedGlyphs: 0, unmappedGlyphRatio: 0 },
  }
  for (const face of parsed.container.faces) {
    mergeFace(face, state)
  }

  const duplicateTables = [...state.duplicateTables].toSorted()
  const findings = evaluateFindings(state, duplicateTables)
  return {
    ok: true,
    report: {
      container: parsed.container.format,
      sha256: sha256Hex(bytes),
      inputBytes: parsed.container.inputBytes,
      decompressedBytes: parsed.container.decompressedBytes,
      expansionRatio: Math.round(parsed.container.expansionRatio * 100) / 100,
      faceCount: parsed.container.faces.length,
      tables: [...state.allTables].toSorted(),
      duplicateTables,
      hasWasmTable: state.hasWasmTable,
      wasmBytes: state.wasmBytes,
      svg: state.svg,
      stateMachines: state.stateMachines,
      gsub: state.gsub,
      gpos: state.gpos,
      color: state.color,
      variation: state.variation,
      glyphMapping: state.glyphMapping,
      isSmartfont: findings.some(f => f.severity === 'warn'),
      verdict: verdictFromFindings(findings),
      findings,
    },
  }
}

export function inspectFontFile(absPath: string): InspectFontResult {
  try {
    const st = statSync(absPath)
    if (st.size > MAX_INPUT_BYTES) {
      return {
        ok: true,
        report: buildBombReport(
          new Uint8Array(),
          `font file exceeds maximum size (${st.size} > ${MAX_INPUT_BYTES} bytes)`,
          st.size,
        ),
      }
    }
    return inspectFontBytes(readFileSync(absPath))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, error: `failed to read font file: ${message}` }
  }
}

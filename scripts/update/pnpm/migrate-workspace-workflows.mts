/**
 * @file Workflow pnpm pin detection and auto-fix helpers for
 *   `scripts/update/pnpm/migrate-workspace.mts`: catches and rewrites stale
 *   `pnpm@x.y.z`, `PNPM_VERSION`, and `pnpm/action-setup` `with.version`
 *   pins regardless of key ordering (`uses:` before `with:` or `with:` before
 *   `uses:`, block or single/multi-line flow).
 */

import { compare as compareSemver } from '../../../.pulk/scripts/versions/compare.mts'
import { scanQuotedEnd } from '../../../packages/check/codify/pnpm-workspace-yaml-scan.mts'

export const MIN_PNPM_13_ALIGNED_VERSION = '12.30.1'

export interface StaleWorkflowPin {
  readonly file: string
  readonly line: number
  readonly version: string
  readonly match: string
}

interface PinSpan {
  readonly lineIdx: number
  readonly start: number
  readonly end: number
  readonly version: string
  readonly match: string
}

interface DetectedWorkflowPin extends StaleWorkflowPin, PinSpan {
  readonly replacement: string
}

interface LineCtx {
  readonly code: string
  readonly trimmed: string
  readonly indent: number
  readonly lineIdx: number
}

interface ActiveStep {
  readonly dashIndent: number
  contentIndent: number
  isPnpmAction: boolean
  blockWith: { readonly indent: number; childIndent: number } | undefined
  flowWith: { braceDepth: number; bracketDepth: number } | undefined
  readonly pendingWithPins: PinSpan[]
}

const SCAN_MODE = Object.freeze({
  IDLE: 'idle',
  STEP: 'step',
  BLOCK_WITH: 'block_with',
  FLOW_WITH: 'flow_with',
  BLOCK_SCALAR: 'block_scalar',
})

type ScanMode = (typeof SCAN_MODE)[keyof typeof SCAN_MODE]
type ScalarReturnMode =
  | typeof SCAN_MODE.IDLE
  | typeof SCAN_MODE.STEP
  | typeof SCAN_MODE.BLOCK_WITH

interface WorkflowScanState {
  readonly rel: string
  readonly minVersion: string
  readonly found: DetectedWorkflowPin[]
  mode: ScanMode
  returnMode: ScalarReturnMode
  step: ActiveStep | undefined
  scalarMinIndent: number
}

const INLINE_PNPM_AT_RE =
  /(?<![A-Za-z0-9_./@-])pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+[0-9A-Za-z._-]+)?(?![0-9A-Za-z_.-])/gu
const PNPM_VERSION_ENV_RE =
  /(?<![A-Za-z0-9_-])((?:'PNPM_VERSION'|"PNPM_VERSION"|PNPM_VERSION)\s*:\s*)(?:(')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)'|(")(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)"|(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?))(?![0-9A-Za-z_.-])/gu
const USES_PNPM_ACTION_RE =
  /^(?:'uses'|"uses"|uses)\s*:\s*['"]?pnpm\/action-setup@/u
const WITH_BLOCK_HEADER_RE = /^(?:'with'|"with"|with)\s*:\s*$/u
const WITH_FLOW_START_RE = /^(?:'with'|"with"|with)\s*:\s*\{/u
const VERSION_ENTRY_RE =
  /^((?:'version'|"version"|version)\s*:\s*)(?:(')(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)'|(")(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)"|(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?))$/u
const BLOCK_SCALAR_START_RE = /:\s*[|>][+-]?\d*\s*$/u

function isBelowMinVersion(version: string, minVersion: string): boolean {
  const cmp = compareSemver(version, minVersion)
  return cmp !== undefined && cmp < 0
}

function stripTrailingYamlComment(raw: string): string {
  for (let i = 0, { length } = raw; i < length; i += 1) {
    const ch = raw[i]!
    if (ch === "'" || ch === '"') {
      const end = scanQuotedEnd(raw, i, ch)
      if (end === -1) {
        return raw
      }
      i = end
    } else if (
      ch === '#' &&
      (i === 0 || raw[i - 1] === ' ' || raw[i - 1] === '\t')
    ) {
      return raw.slice(0, i)
    }
  }
  return raw
}

function recordVersionSpan(
  step: ActiveStep,
  code: string,
  spanStart: number,
  spanEnd: number,
  lineIdx: number,
): void {
  const slice = code.slice(spanStart, spanEnd).trim()
  const m = slice ? VERSION_ENTRY_RE.exec(slice) : null
  const version = m ? (m[3] ?? m[5] ?? m[6]) : undefined
  if (!m || !version) {
    return
  }
  const valueStart =
    code.indexOf(slice, spanStart) + m[1]!.length + (m[2] || m[4] ? 1 : 0)
  step.pendingWithPins.push({
    lineIdx,
    start: valueStart,
    end: valueStart + version.length,
    version,
    match: slice,
  })
}

function pushDetectedPin(
  state: WorkflowScanState,
  pin: PinSpan,
  replacement: string,
): void {
  state.found.push({
    ...pin,
    file: state.rel,
    line: pin.lineIdx + 1,
    replacement,
  })
}

function flushActiveStep(state: WorkflowScanState): void {
  const { step } = state
  state.step = undefined
  state.mode = SCAN_MODE.IDLE
  if (!step || !step.isPnpmAction) {
    return
  }
  for (const pin of step.pendingWithPins) {
    if (isBelowMinVersion(pin.version, state.minVersion)) {
      pushDetectedPin(state, pin, state.minVersion)
    }
  }
}

function checkLineGenericPins(state: WorkflowScanState, ctx: LineCtx): void {
  const { code, lineIdx } = ctx
  for (const m of code.matchAll(INLINE_PNPM_AT_RE)) {
    const version = m[1]
    if (version && isBelowMinVersion(version, state.minVersion)) {
      pushDetectedPin(
        state,
        {
          lineIdx,
          start: m.index,
          end: m.index + m[0].length,
          version,
          match: m[0],
        },
        `pnpm@${state.minVersion}`,
      )
    }
  }
  for (const m of code.matchAll(PNPM_VERSION_ENV_RE)) {
    const version = m[3] ?? m[5] ?? m[6]
    if (version && isBelowMinVersion(version, state.minVersion)) {
      const start = m.index + m[1]!.length + (m[2] || m[4] ? 1 : 0)
      pushDetectedPin(
        state,
        { lineIdx, start, end: start + version.length, version, match: m[0] },
        state.minVersion,
      )
    }
  }
}

function stepFlowDelimiter(
  state: WorkflowScanState,
  step: ActiveStep,
  ctx: LineCtx,
  idx: number,
  entryStart: number,
): number {
  const flow = step.flowWith!
  const ch = ctx.code[idx]!
  const topLevel = flow.braceDepth === 1 && flow.bracketDepth === 0
  if (ch === '{') {
    flow.braceDepth += 1
    return flow.braceDepth === 1 && flow.bracketDepth === 0
      ? idx + 1
      : entryStart
  }
  if (ch === '}') {
    if (topLevel) {
      recordVersionSpan(step, ctx.code, entryStart, idx, ctx.lineIdx)
    }
    flow.braceDepth -= 1
    if (flow.braceDepth <= 0) {
      step.flowWith = undefined
      state.mode = SCAN_MODE.STEP
      return -1
    }
    return entryStart
  }
  if (ch === '[') {
    flow.bracketDepth += 1
  } else if (ch === ']') {
    flow.bracketDepth = Math.max(0, flow.bracketDepth - 1)
  } else if (ch === ',' && topLevel) {
    recordVersionSpan(step, ctx.code, entryStart, idx, ctx.lineIdx)
    return idx + 1
  }
  return entryStart
}

function scanFlowWithLine(
  state: WorkflowScanState,
  step: ActiveStep,
  ctx: LineCtx,
  startIdx: number,
): void {
  const flow = step.flowWith
  if (!flow) {
    return
  }
  let entryStart = startIdx
  for (let i = startIdx, { length } = ctx.code; i < length; i += 1) {
    const ch = ctx.code[i]!
    if (ch === "'" || ch === '"') {
      const end = scanQuotedEnd(ctx.code, i, ch)
      if (end === -1) {
        return
      }
      i = end
      continue
    }
    entryStart = stepFlowDelimiter(state, step, ctx, i, entryStart)
    if (entryStart === -1) {
      return
    }
  }
  if (flow.braceDepth === 1 && flow.bracketDepth === 0) {
    recordVersionSpan(step, ctx.code, entryStart, ctx.code.length, ctx.lineIdx)
  }
}

function processStepField(
  state: WorkflowScanState,
  step: ActiveStep,
  ctx: LineCtx,
  effectiveCol: number,
  effectiveTrimmed: string,
): void {
  if (USES_PNPM_ACTION_RE.test(effectiveTrimmed)) {
    step.isPnpmAction = true
  } else if (WITH_BLOCK_HEADER_RE.test(effectiveTrimmed)) {
    step.blockWith = { indent: effectiveCol, childIndent: -1 }
    state.mode = SCAN_MODE.BLOCK_WITH
  } else if (WITH_FLOW_START_RE.test(effectiveTrimmed)) {
    const braceIdx = ctx.code.indexOf('{', effectiveCol)
    if (braceIdx !== -1) {
      step.flowWith = { braceDepth: 0, bracketDepth: 0 }
      state.mode = SCAN_MODE.FLOW_WITH
      scanFlowWithLine(state, step, ctx, braceIdx)
    }
  } else if (BLOCK_SCALAR_START_RE.test(effectiveTrimmed)) {
    state.returnMode = SCAN_MODE.STEP
    state.scalarMinIndent = effectiveCol
    state.mode = SCAN_MODE.BLOCK_SCALAR
  }
}

function startNewStep(
  state: WorkflowScanState,
  ctx: LineCtx,
): { readonly trimmed: string; readonly col: number } | undefined {
  const dashMatch = /^-(?:\s+|$)/u.exec(ctx.trimmed)
  if (!dashMatch) {
    if (BLOCK_SCALAR_START_RE.test(ctx.trimmed)) {
      state.returnMode = SCAN_MODE.IDLE
      state.scalarMinIndent = ctx.indent
      state.mode = SCAN_MODE.BLOCK_SCALAR
    }
    return undefined
  }
  const rest = ctx.trimmed.slice(dashMatch[0].length)
  const contentCol = rest ? ctx.indent + dashMatch[0].length : -1
  state.step = {
    dashIndent: ctx.indent,
    contentIndent: contentCol,
    isPnpmAction: false,
    blockWith: undefined,
    flowWith: undefined,
    pendingWithPins: [],
  }
  state.mode = SCAN_MODE.STEP
  return rest ? { trimmed: rest, col: contentCol } : undefined
}

function processBlockWithLine(
  state: WorkflowScanState,
  step: ActiveStep,
  ctx: LineCtx,
): void {
  const { blockWith } = step
  if (!blockWith || ctx.indent <= blockWith.indent) {
    return
  }
  if (blockWith.childIndent === -1) {
    blockWith.childIndent = ctx.indent
  }
  if (ctx.indent !== blockWith.childIndent) {
    return
  }
  const before = step.pendingWithPins.length
  recordVersionSpan(step, ctx.code, ctx.indent, ctx.code.length, ctx.lineIdx)
  if (
    step.pendingWithPins.length === before &&
    BLOCK_SCALAR_START_RE.test(ctx.trimmed)
  ) {
    state.returnMode = SCAN_MODE.BLOCK_WITH
    state.scalarMinIndent = ctx.indent
    state.mode = SCAN_MODE.BLOCK_SCALAR
  }
}

function exitCompletedScopes(state: WorkflowScanState, ctx: LineCtx): void {
  const { step } = state
  if (
    state.mode === SCAN_MODE.BLOCK_WITH &&
    step?.blockWith &&
    ctx.indent <= step.blockWith.indent
  ) {
    step.blockWith = undefined
    state.mode = SCAN_MODE.STEP
  }
  if (!step) {
    return
  }
  const pastStep =
    step.contentIndent === -1
      ? ctx.indent <= step.dashIndent
      : ctx.indent < step.contentIndent ||
        (ctx.indent === step.contentIndent && /^-(?:\s|$)/u.test(ctx.trimmed))
  if (pastStep) {
    flushActiveStep(state)
  }
}

function advanceStepState(state: WorkflowScanState, ctx: LineCtx): void {
  if (state.mode === SCAN_MODE.BLOCK_SCALAR) {
    if (ctx.indent > state.scalarMinIndent) {
      return
    }
    state.mode = state.returnMode
  }
  if (state.mode === SCAN_MODE.FLOW_WITH && state.step) {
    scanFlowWithLine(state, state.step, ctx, 0)
    return
  }
  exitCompletedScopes(state, ctx)

  let effectiveTrimmed = ctx.trimmed
  let effectiveCol = ctx.indent
  if (!state.step) {
    const started = startNewStep(state, ctx)
    if (!started) {
      return
    }
    effectiveTrimmed = started.trimmed
    effectiveCol = started.col
  } else if (state.step.contentIndent === -1) {
    state.step.contentIndent = ctx.indent
  }

  const { step } = state
  if (state.mode === SCAN_MODE.BLOCK_WITH) {
    processBlockWithLine(state, step, ctx)
  } else if (effectiveCol === step.contentIndent) {
    processStepField(state, step, ctx, effectiveCol, effectiveTrimmed)
  }
}

function scanWorkflowPins(
  rel: string,
  text: string,
  minVersion: string,
): DetectedWorkflowPin[] {
  const lines = text.split(/\r?\n/u)
  const state: WorkflowScanState = {
    rel,
    minVersion,
    found: [],
    mode: SCAN_MODE.IDLE,
    returnMode: SCAN_MODE.IDLE,
    step: undefined,
    scalarMinIndent: -1,
  }
  for (let lineIdx = 0, { length } = lines; lineIdx < length; lineIdx += 1) {
    const code = stripTrailingYamlComment(lines[lineIdx]!)
    const trimmed = code.trim()
    if (!trimmed) {
      continue
    }
    const ctx: LineCtx = {
      code,
      trimmed,
      indent: code.length - code.trimStart().length,
      lineIdx,
    }
    checkLineGenericPins(state, ctx)
    advanceStepState(state, ctx)
  }
  flushActiveStep(state)
  return state.found.toSorted((a, b) => a.line - b.line || a.start - b.start)
}

function applyLineRewrites(
  line: string,
  pins: readonly DetectedWorkflowPin[],
): string {
  let next = line
  let lastStart = Number.POSITIVE_INFINITY
  for (const pin of pins.toSorted((a, b) => b.start - a.start)) {
    if (pin.end <= lastStart) {
      next = `${next.slice(0, pin.start)}${pin.replacement}${next.slice(pin.end)}`
      lastStart = pin.start
    }
  }
  return next
}

export function rewriteWorkflowPnpmPinsText(
  text: string,
  options?: {
    readonly rel?: string | undefined
    readonly minVersion?: string | undefined
  },
): {
  readonly updated: string
  readonly changed: boolean
  readonly stalePins: readonly StaleWorkflowPin[]
} {
  const detected = scanWorkflowPins(
    options?.rel ?? '.github/workflows/workflow.yml',
    text,
    options?.minVersion ?? MIN_PNPM_13_ALIGNED_VERSION,
  )
  const stalePins = detected.map(({ file, line, version, match }) => ({
    file,
    line,
    version,
    match,
  }))
  if (detected.length === 0) {
    return { updated: text, changed: false, stalePins }
  }
  const pinsByLine = new Map<number, DetectedWorkflowPin[]>()
  for (const pin of detected) {
    const list = pinsByLine.get(pin.lineIdx) ?? []
    list.push(pin)
    pinsByLine.set(pin.lineIdx, list)
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const updated = text
    .split(/\r?\n/u)
    .map((line, idx) => {
      const pins = pinsByLine.get(idx)
      return pins ? applyLineRewrites(line, pins) : line
    })
    .join(eol)
  return { updated, changed: updated !== text, stalePins }
}

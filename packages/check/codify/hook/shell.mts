#!/usr/bin/env node
// max-file-lines: hook-adapter: cohesive PreToolUse chokepoint and agent wire adapters.
/**
 * @file Agent-agnostic PreToolUse chokepoint for codify enforcement across
 *   AI coding agents (`.agents/hooks.json`, generic JSON, and harness-specific
 *   wire adapters). Blocks ad-hoc inline eval scripts, heredoc scripts,
 *   in-place mutation pipelines, unsafe tool/git invocations, direct writes to
 *   script outputs or `*.generated.*` files, and non-timeless doc writes.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import process from 'node:process'
import { domainToASCII } from 'node:url'

import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import {
  DEFAULT_ACTIONS_REGISTRY,
  buildActionsRegistry,
  routeIntent,
} from '../route/run.mts'
import type { ActionsRegistry } from '../route/run.mts'
import type { ScriptMeta } from '../runtime.mts'
import {
  DEFAULT_CATALOG_PATH,
  buildScriptCatalog,
  findCatalogMatches,
} from '../catalog/run.mts'
import type { ScriptCatalog } from '../catalog/run.mts'
import {
  DEFAULT_OUTPUTS_MANIFEST,
  loadOutputsManifest,
} from '../outputs-manifest.mts'
import type { OutputDirRule } from '../outputs-manifest.mts'
import { parseHookPayload, resolveOutputProtocol } from './adapters.mts'
import type {
  HookConfigTarget,
  HookEditHunk,
  HookProtocol,
  ParsedHookRequest,
} from './adapters.mts'
import {
  formatBlockReason,
  formatHarnessResponse,
  renderAgentHooksConfig,
} from './wire.mts'
import {
  compileRegistryRedirectRules,
  evaluateShellPolicyRules,
  findCommandRedirects,
} from './rules.mts'
import type {
  CommandRedirectRule,
  HookViolation,
  HookViolationRule,
  PortlessConfig,
} from './rules.mts'
import {
  checkTimelessDocsText,
  isTimelessDocPath,
} from '../../../ai/catalog/hooks/pulk/shared/timeless-docs.mts'
import {
  isAgentsIndexPath,
  scanAgentsBulletIndexLines,
} from '../agents-index-rules.mts'
import { checkForkBombText } from '../checks/fork-bomb.mts'
import { checkRolldownConfigText } from '../checks/rolldown-config.mts'
import {
  extractLastAssistantTextFromTranscript,
  scanDocUnlinkedPrRefs,
  scanReplyUnlinkedPrRefs,
} from '../pr-ref-links.mts'
import { isGeneratedFilename, readFlagValue, toPosix } from '../shared.mts'
import type * as SourceInvariantsNamespace from '../invariants/run.mts'
type SourceInvariantsMod = typeof SourceInvariantsNamespace
let cachedSourceInvariants: SourceInvariantsMod | undefined

function loadSourceInvariants(): SourceInvariantsMod | undefined {
  if (cachedSourceInvariants) {
    return cachedSourceInvariants
  }
  const req = createRequire(import.meta.url)
  for (const candidate of ['../invariants/run.mts', './invariants/run.mts']) {
    try {
      cachedSourceInvariants = req(candidate) as SourceInvariantsMod
      return cachedSourceInvariants
    } catch {
      // Try next candidate.
    }
  }
  return undefined
}

export {
  formatBlockReason,
  formatHarnessResponse,
  parseHookPayload,
  renderAgentHooksConfig,
  resolveOutputProtocol,
}
export type {
  HookConfigTarget,
  HookProtocol,
  HookViolation,
  HookViolationRule,
  ParsedHookRequest,
  PortlessConfig,
}

export interface HookEvaluation {
  decision: 'allow' | 'block' | 'warn'
  command: string
  targetPath?: string
  violations: HookViolation[]
  suggestions: string[]
}

export interface HookOptions {
  maxInlineChars?: number
  maxInlineLines?: number
  warnOnly?: boolean
  skipCodeChecks?: boolean
  content?: string
  edits?: readonly HookEditHunk[]
  scriptOutputs?: readonly string[]
  outputDirs?: readonly OutputDirRule[]
  protectedDataFiles?: Readonly<Record<string, string>>
  loadManifest?: () => {
    scriptOutputs: readonly string[]
    outputDirs: readonly OutputDirRule[]
  }
  catalog?: ScriptCatalog
  loadCatalog?: () => ScriptCatalog
  portlessConfig?: PortlessConfig
  rootDir?: string
}

function normalizeTargetPath(rawTarget: string, rootDir: string): string {
  const trimmed = rawTarget.trim().replace(/^['"]|['"]$/gu, '')
  if (!trimmed) {
    return ''
  }
  if (path.isAbsolute(trimmed)) {
    return toPosix(path.relative(rootDir, trimmed))
  }
  return toPosix(trimmed).replace(/^\.\//u, '')
}

function matchesOutputDir(
  relPath: string,
  rules: readonly OutputDirRule[],
): boolean {
  for (const rule of rules) {
    const prefix = `${rule.dir.replace(/\/+$/u, '')}/`
    if (!relPath.startsWith(prefix) || !relPath.endsWith(rule.ext)) {
      continue
    }
    const rest = relPath.slice(prefix.length)
    if (rule.recursive || !rest.includes('/')) {
      return true
    }
  }
  return false
}

function resolveManifestRules(options: HookOptions): {
  scriptOutputs: readonly string[]
  outputDirs: readonly OutputDirRule[]
} {
  const loaded =
    options.scriptOutputs === undefined && options.outputDirs === undefined
      ? options.loadManifest?.()
      : undefined
  return {
    scriptOutputs: options.scriptOutputs ?? loaded?.scriptOutputs ?? [],
    outputDirs: options.outputDirs ?? loaded?.outputDirs ?? [],
  }
}

const MONITORED_SOURCE_EXT_RE = /\.[cm]?[jt]s$/u
const SKIP_SOURCE_HOOK_RE =
  /(?:\/vendor\/|\.(?:generated|validator|test|spec|d)\.[cm]?[jt]s$|(?:^|\/)(?:source-invariants(?:-rules(?:-extra|-extended|-pass\d+)?|-fix(?:-helpers|-extra|-pass\d+)?)?|check-code-hygiene)\.mts$|packages\/check\/codify\/(?:invariants\/(?:run|rules(?:\/.*)?|fix(?:\/.*)?)|checks\/code-hygiene)\.mts$)/u
const ROLLDOWN_HOOK_TARGET_RE =
  /(?:^|\/)(?:(?:rolldown|rollup)(?:\.[^.]+)*\.config\.(?:mts|ts|mjs|js)|\.config\/rolldown\/.+|packages\/pasta\/rolldown\/(?:plugins|reference)\/.+|packages\/pasta\/rolldown\/config\.mts|scripts\/build\/(?:dist|pg\/action)\.mts)$/u

function isMonitoredSourcePath(relPath: string): boolean {
  if (
    !MONITORED_SOURCE_EXT_RE.test(relPath) ||
    SKIP_SOURCE_HOOK_RE.test(relPath)
  ) {
    return false
  }
  return (
    relPath.startsWith('src/') ||
    relPath.startsWith('scripts/') ||
    relPath.startsWith('packages/check/')
  )
}

function applyHunksToDiskFile(
  absPath: string,
  edits: readonly HookEditHunk[] | undefined,
): { before: string; after: string } | undefined {
  if (!edits || edits.length === 0 || !existsSync(absPath)) {
    return undefined
  }
  let before: string
  try {
    before = readFileSync(absPath, 'utf8')
  } catch {
    return undefined
  }
  let after = before
  for (const hunk of edits) {
    if (!after.includes(hunk.oldText)) {
      return undefined
    }
    after = after.replace(hunk.oldText, () => hunk.newText)
  }
  return { before, after }
}

function collectIntroducedAgentsViolations(
  before: string | undefined,
  after: string,
) {
  const afterHits = scanAgentsBulletIndexLines(after)
  if (afterHits.length === 0 || before === undefined) {
    return afterHits
  }
  const beforeLines = before.split(/\r?\n/u)
  const afterLines = after.split(/\r?\n/u)
  const priorCounts = new Map<string, number>()
  for (const hit of scanAgentsBulletIndexLines(before)) {
    const key = `${hit.rule}:${(beforeLines[hit.line - 1] ?? '').trim()}`
    priorCounts.set(key, (priorCounts.get(key) ?? 0) + 1)
  }
  return afterHits.filter(hit => {
    const key = `${hit.rule}:${(afterLines[hit.line - 1] ?? '').trim()}`
    const remaining = priorCounts.get(key) ?? 0
    if (remaining > 0) {
      priorCounts.set(key, remaining - 1)
      return false
    }
    return true
  })
}

function appendAgentsWriteViolations(
  relPath: string,
  content: string,
  edits: readonly HookEditHunk[] | undefined,
  materialized: { before: string; after: string } | undefined,
  violations: HookViolation[],
): void {
  if (!isAgentsIndexPath(relPath)) {
    return
  }
  const agentsHits = materialized
    ? collectIntroducedAgentsViolations(materialized.before, materialized.after)
    : edits && edits.length > 0
      ? scanAgentsBulletIndexLines(content, {
          checkProseParagraphs: false,
        }).filter(hit => hit.rule !== 'unlinked-agent-bullet')
      : scanAgentsBulletIndexLines(content)
  if (agentsHits.length === 0) {
    return
  }
  const sample = agentsHits
    .slice(0, 3)
    .map(h => `${h.rule}@L${h.line}`)
    .join(', ')
  violations.push({
    rule: 'agents-index-bloat',
    message: `Write to "${relPath}" violates thin bullet-index discipline (${sample}): ${agentsHits[0]!.message}`,
    guidance:
      'Keep AGENTS.md strictly as a short bullet index pointing out to topic docs (agents/*.md or docs/{pulk,repo}/agents.md/*.md); move inline rule prose, examples, and details into the linked topic doc.',
  })
}

function appendWriteContentViolations(
  rootDir: string,
  relPath: string,
  content: string,
  edits: readonly HookEditHunk[] | undefined,
  skipCodeChecks: boolean,
  violations: HookViolation[],
): void {
  const materialized = applyHunksToDiskFile(
    path.resolve(rootDir, relPath),
    edits,
  )
  const effectiveDoc = materialized ? materialized.after : content
  appendAgentsWriteViolations(relPath, content, edits, materialized, violations)
  if (isTimelessDocPath(relPath)) {
    const docHits = checkTimelessDocsText(relPath, effectiveDoc)
    if (docHits.length > 0) {
      const sample = docHits
        .slice(0, 3)
        .map(h => `${h.rule} "${h.match}"`)
        .join('; ')
      violations.push({
        rule: 'timeless-docs',
        message: `Doc write to "${relPath}" violates timeless-docs policy (${sample}).`,
        guidance:
          'Remove dates, implementation-stage phase/wave/tier labels, rollout vN tags, and "shipped" phrasing before writing docs.',
      })
    }
    const prHits = scanDocUnlinkedPrRefs(relPath, effectiveDoc)
    if (prHits.length > 0) {
      const sample = prHits
        .slice(0, 3)
        .map(h => `"${h.ref}"@L${h.line}`)
        .join(', ')
      violations.push({
        rule: 'unlinked-pr-ref',
        message: `Doc write to "${relPath}" contains unlinked bare PR/issue reference(s) (${sample}).`,
        guidance: `Always link pull requests instead of writing bare PR numbers (for example ${prHits[0]!.suggestion}), or backtick literal tokens.`,
      })
    }
  }
  if (skipCodeChecks) {
    return
  }
  const forkHits = checkForkBombText(relPath, content)
  if (forkHits.length > 0) {
    const sample = forkHits
      .slice(0, 3)
      .map(h => `${h.rule}@L${h.line}`)
      .join(', ')
    violations.push({
      rule: 'fork-bomb-hazard',
      message: `Write to "${relPath}" introduces a fork-bomb or runaway worker-pool hazard (${sample}).`,
      guidance: forkHits[0]!.message,
    })
  }
  if (isMonitoredSourcePath(relPath)) {
    const sourceInvariants = loadSourceInvariants()
    const invHits = sourceInvariants
      ? sourceInvariants.checkSourceInvariantsText(relPath, content)
      : []
    if (invHits.length > 0) {
      const sample = invHits
        .slice(0, 3)
        .map(h => `${h.rule}@L${h.line}`)
        .join(', ')
      const fixRes = sourceInvariants!.fixSourceInvariantsText(relPath, content)
      violations.push({
        rule: 'source-invariants',
        message: `Source write to "${relPath}" violates ${invHits.length} invariant(s) (${sample}).`,
        guidance: fixRes.changed
          ? `Run \`node packages/check/codify/invariants/run.mts --fix\` or apply the mechanical fix (${fixRes.fixes.length} auto-fixable).`
          : invHits[0]!.message,
      })
    }
  }
  if (ROLLDOWN_HOOK_TARGET_RE.test(relPath)) {
    const rdHits = checkRolldownConfigText(relPath, content)
    if (rdHits.length > 0) {
      const sample = rdHits
        .slice(0, 3)
        .map(h => `${h.rule}@L${h.line}`)
        .join(', ')
      violations.push({
        rule: 'rolldown-config',
        message: `Rolldown config write to "${relPath}" violates ${rdHits.length} rule(s) (${sample}).`,
        guidance: rdHits[0]!.message,
      })
    }
  }
}

export const DEFAULT_PROTECTED_DATA_FILES: Readonly<Record<string, string>> = {
  'data/upstream/budget.json':
    'Ratchet upstream untried-perf ceilings downward via `node .pulk/scripts/repository/commands.mts upstream:check --ratchet` instead of hand-editing "data/upstream/budget.json".',
  'data/upstream/backlog.json':
    'Update or curate upstream backlog entries via `node .pulk/scripts/repository/commands.mts upstream:watch` instead of hand-editing "data/upstream/backlog.json".',
  'data/codify-floor.json':
    'Ratchet Codify floor baseline via `node packages/check/codify/checks/codify-floor.mts --write-baseline` instead of hand-editing "data/codify-floor.json".',
}

export function evaluateFileWrite(
  targetPath: string,
  options: HookOptions = {},
): HookEvaluation {
  const rootDir = options.rootDir ?? REPO_ROOT
  const relPath = normalizeTargetPath(targetPath, rootDir)
  const { scriptOutputs, outputDirs } = resolveManifestRules(options)
  const protectedData = {
    ...DEFAULT_PROTECTED_DATA_FILES,
    ...options.protectedDataFiles,
  }
  const violations: HookViolation[] = []

  if (scriptOutputs.includes(relPath)) {
    violations.push({
      rule: 'script-output-write',
      message: `Direct file write to script output "${relPath}" is blocked.`,
      guidance: `Update its owning .mts generator in ${DEFAULT_OUTPUTS_MANIFEST} and re-run \`pnpm run gen\` instead of hand-editing "${relPath}".`,
    })
  } else if (
    isGeneratedFilename(relPath) ||
    matchesOutputDir(relPath, outputDirs)
  ) {
    violations.push({
      rule: 'script-output-write',
      message: `Direct write to generated output path "${relPath}" is blocked.`,
      guidance: `Create or extend a committed .mts generator under scripts/gen/, register "${relPath}" in ${DEFAULT_OUTPUTS_MANIFEST}, and generate it via \`pnpm run gen\`.`,
    })
  } else if (relPath && Object.hasOwn(protectedData, relPath)) {
    violations.push({
      rule: 'protected-data-write',
      message: `Direct file write to protected data file "${relPath}" is blocked.`,
      guidance: protectedData[relPath]!,
    })
  }

  if (options.content) {
    appendWriteContentViolations(
      rootDir,
      relPath,
      options.content,
      options.edits,
      Boolean(options.skipCodeChecks),
      violations,
    )
  }

  const decision =
    violations.length === 0 ? 'allow' : options.warnOnly ? 'warn' : 'block'
  return {
    decision,
    command: '',
    targetPath: relPath,
    violations,
    suggestions: [],
  }
}

function detectOutputWrite(
  command: string,
  options: HookOptions,
): HookViolation | undefined {
  const writePattern =
    /(?:>>?|\|\s*tee(?:\s+-a)?|\b(?:cp|mv)\s+\S+)\s+['"]?([^\s'"|;&]+)/gu
  let match = writePattern.exec(command)
  if (match === null) {
    return undefined
  }
  const { scriptOutputs, outputDirs } = resolveManifestRules(options)
  const protectedData = options.protectedDataFiles ?? {}
  const rootDir = options.rootDir ?? REPO_ROOT
  while (match !== null) {
    const target = normalizeTargetPath(match[1] ?? '', rootDir)
    if (
      scriptOutputs.includes(target) ||
      isGeneratedFilename(target) ||
      matchesOutputDir(target, outputDirs)
    ) {
      return {
        rule: 'script-output-write',
        message: `Direct shell write to script output "${target}" is blocked.`,
        guidance: `Update its owning .mts generator listed in ${DEFAULT_OUTPUTS_MANIFEST} and run \`pnpm run gen\` instead of overwriting "${target}" directly.`,
      }
    }
    if (target && Object.hasOwn(protectedData, target)) {
      return {
        rule: 'protected-data-write',
        message: `Direct shell write to protected data file "${target}" is blocked.`,
        guidance: protectedData[target]!,
      }
    }
    match = writePattern.exec(command)
  }
  return undefined
}

const registryRedirectCache = new Map<
  string,
  { mtimeMs: number; rules: CommandRedirectRule[] }
>()

export function loadRegistryRedirectRules(
  rootDir: string,
): CommandRedirectRule[] {
  const regPath = path.resolve(rootDir, DEFAULT_ACTIONS_REGISTRY)
  if (!existsSync(regPath)) {
    return []
  }
  try {
    const mtimeMs = statSync(regPath).mtimeMs
    const cached = registryRedirectCache.get(regPath)
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.rules
    }
    const reg = JSON.parse(
      readFileSync(regPath, 'utf8'),
    ) as Partial<ActionsRegistry>
    const rules = compileRegistryRedirectRules(reg.redirects ?? [])
    registryRedirectCache.set(regPath, { mtimeMs, rules })
    return rules
  } catch {
    return []
  }
}

const portlessConfigCache = new Map<
  string,
  { mtimeMs: number; config: PortlessConfig }
>()

export function defaultPortlessApp(rootDir: string): string {
  const base = path.basename(path.resolve(rootDir)).toLowerCase()
  const ascii = domainToASCII(base)
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
  return (
    ascii ||
    base.replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '') ||
    'pulk'
  )
}

export function loadPortlessConfig(rootDir: string): PortlessConfig {
  const fallbackApp = defaultPortlessApp(rootDir)
  const configPath = path.resolve(rootDir, '.pulk/config.json')
  if (!existsSync(configPath)) {
    return { app: fallbackApp }
  }
  try {
    const mtimeMs = statSync(configPath).mtimeMs
    const cached = portlessConfigCache.get(configPath)
    if (cached && cached.mtimeMs === mtimeMs) {
      return cached.config
    }
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
      portless?: { app?: unknown; serveCommand?: unknown }
    }
    const raw = parsed?.portless
    const configuredApp =
      raw && typeof raw === 'object' && typeof raw.app === 'string' && raw.app.trim()
        ? raw.app.trim()
        : undefined
    const config: PortlessConfig = {
      app: configuredApp || fallbackApp,
      ...(raw &&
      typeof raw === 'object' &&
      typeof raw.serveCommand === 'string' &&
      raw.serveCommand.trim()
        ? { serveCommand: raw.serveCommand.trim() }
        : {}),
    }
    portlessConfigCache.set(configPath, { mtimeMs, config })
    return config
  } catch {
    return { app: fallbackApp }
  }
}

export function evaluateShellCommand(
  command: string,
  options: HookOptions = {},
): HookEvaluation {
  const trimmed = command.trim()
  if (!trimmed) {
    return {
      decision: 'allow',
      command: trimmed,
      violations: [],
      suggestions: [],
    }
  }

  const maxChars = options.maxInlineChars ?? 140
  const maxLines = options.maxInlineLines ?? 2
  const violations: HookViolation[] = []

  const outputHit = detectOutputWrite(trimmed, options)
  if (outputHit) {
    violations.push(outputHit)
  }

  const rootDir = options.rootDir ?? REPO_ROOT
  const registryRedirects = loadRegistryRedirectRules(rootDir)
  for (const redirectHit of findCommandRedirects(trimmed, registryRedirects)) {
    violations.push({
      rule: 'canonical-script-redirect',
      message: redirectHit.reason,
      guidance: `Run \`${redirectHit.canonicalCommand}\` instead.`,
    })
  }
  const portlessConfig = options.portlessConfig ?? loadPortlessConfig(rootDir)
  violations.push(
    ...evaluateShellPolicyRules(trimmed, maxChars, maxLines, portlessConfig),
  )

  const catalog =
    violations.length > 0
      ? (options.catalog ?? options.loadCatalog?.())
      : undefined
  const suggestions = catalog
    ? findCatalogMatches(catalog, trimmed)
        .slice(0, 5)
        .map(entry => `node ${entry.path}`)
    : []

  const decision =
    violations.length === 0 ? 'allow' : options.warnOnly ? 'warn' : 'block'

  return { decision, command: trimmed, violations, suggestions }
}

export function extractCommandFromHookPayload(rawInput: string): string {
  return parseHookPayload(rawInput).command ?? ''
}

function loadManifestRules(rootDir: string): {
  scriptOutputs: string[]
  outputDirs: OutputDirRule[]
} {
  if (!existsSync(path.resolve(rootDir, DEFAULT_OUTPUTS_MANIFEST))) {
    return { scriptOutputs: [], outputDirs: [] }
  }
  try {
    const manifest = loadOutputsManifest(rootDir)
    return {
      scriptOutputs: manifest.outputs.map(entry => entry.output),
      outputDirs: manifest.outputDirs ?? [],
    }
  } catch {
    return { scriptOutputs: [], outputDirs: [] }
  }
}

function resolveHookRequest(
  args: readonly string[],
  stdinText?: string,
): ParsedHookRequest {
  const directCommand = readFlagValue(args, '--command')
  if (directCommand) {
    return { protocol: 'raw', kind: 'shell', command: directCommand }
  }
  const directPath = readFlagValue(args, '--path')
  if (directPath) {
    return { protocol: 'raw', kind: 'write', targetPath: directPath }
  }
  const rawInput =
    stdinText ?? (!process.stdin.isTTY ? readFileSync(0, 'utf8') : '')
  return parseHookPayload(rawInput)
}

export function evaluateAssistantReply(
  replyText: string,
  options: HookOptions = {},
): HookEvaluation {
  const hits = scanReplyUnlinkedPrRefs(replyText)
  if (hits.length === 0) {
    return {
      decision: 'allow',
      command: '',
      violations: [],
      suggestions: [],
    }
  }
  const sample = hits
    .slice(0, 4)
    .map(h => `"${h.ref}" -> ${h.suggestion}`)
    .join('; ')
  const violations: HookViolation[] = [
    {
      rule: 'unlinked-pr-ref',
      message: `Reply references pull request(s) by bare number without a clickable link (${hits.map(h => h.ref).join(', ')}).`,
      guidance: `Always link pull requests with a clickable Markdown link or URL (${sample}), or backtick literal tokens.`,
    },
  ]
  return {
    decision: options.warnOnly ? 'warn' : 'block',
    command: '',
    violations,
    suggestions: [],
  }
}

export function evaluateHookRequest(
  request: ParsedHookRequest,
  evalOptions: HookOptions,
): HookEvaluation {
  if (request.kind === 'stop') {
    const reply =
      request.replyText ??
      extractLastAssistantTextFromTranscript(request.transcriptPath)
    return evaluateAssistantReply(reply, evalOptions)
  }
  if (request.kind === 'write') {
    return evaluateFileWrite(request.targetPath ?? '', {
      ...evalOptions,
      ...(request.content !== undefined ? { content: request.content } : {}),
      ...(request.edits !== undefined ? { edits: request.edits } : {}),
    })
  }
  if (request.kind === 'shell') {
    return evaluateShellCommand(request.command ?? '', evalOptions)
  }
  return { decision: 'allow', command: '', violations: [], suggestions: [] }
}

function emitHookResult(
  evaluation: HookEvaluation,
  args: readonly string[],
  protocol: HookProtocol,
  eventKind: 'PreToolUse' | 'Stop' = 'PreToolUse',
): number {
  const formatted = formatHarnessResponse(protocol, evaluation, eventKind)
  if (formatted !== undefined) {
    if (formatted.stdout !== undefined) {
      console.log(formatted.stdout)
    }
    return formatted.exitCode
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(evaluation, null, 2))
  } else if (evaluation.violations.length > 0) {
    for (const violation of evaluation.violations) {
      console.error(`[codify:${violation.rule}] ${violation.message}`)
      console.error(`  -> ${violation.guidance}`)
    }
    if (evaluation.suggestions.length > 0) {
      console.error(
        `  Existing scripts to consider: ${evaluation.suggestions.join(', ')}`,
      )
    }
  }
  return evaluation.decision === 'block' ? 2 : 0
}

export function loadCachedCatalog(rootDir: string): ScriptCatalog {
  const cachedPath = path.resolve(rootDir, DEFAULT_CATALOG_PATH)
  if (existsSync(cachedPath)) {
    try {
      const parsed = JSON.parse(
        readFileSync(cachedPath, 'utf8'),
      ) as ScriptCatalog
      if (parsed && Array.isArray(parsed.scripts)) {
        return parsed
      }
    } catch {
      // Fall back to live catalog build when cache is unreadable.
    }
  }
  return buildScriptCatalog(rootDir)
}

function handleUserPromptSubmitCli(
  rootDir: string,
  stdinText?: string,
): number {
  const raw = stdinText ?? (process.stdin.isTTY ? '' : readFileSync(0, 'utf8'))
  let prompt = raw.trim()
  try {
    const parsed = JSON.parse(raw) as {
      prompt?: string
      user_prompt?: string
    }
    prompt = (parsed.prompt ?? parsed.user_prompt ?? '').trim()
  } catch {
    // plain text prompt
  }
  const matches = prompt
    ? routeIntent(
        buildActionsRegistry(rootDir, loadCachedCatalog(rootDir)),
        prompt,
        5,
      )
    : []
  const out: Record<string, unknown> = { decision: 'allow' }
  if (matches.length > 0) {
    out.additionalContext = `Canonical scripts matching prompt:\n${matches.map(m => `- ${m.command} — ${m.describe}`).join('\n')}`
  }
  console.log(JSON.stringify(out))
  return 0
}

export function runHookCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
  stdinText?: string,
  extraOptions: Pick<HookOptions, 'protectedDataFiles'> = {},
): number {
  const event = readFlagValue(args, '--event')
  if (event === 'UserPromptSubmit') {
    return handleUserPromptSubmitCli(rootDir, stdinText)
  }
  const rawRequest = resolveHookRequest(args, stdinText)
  const isStopEvent = event?.toLowerCase() === 'stop'
  const request: ParsedHookRequest =
    isStopEvent && rawRequest.kind !== 'stop'
      ? {
          protocol: rawRequest.protocol,
          kind: 'stop',
          ...(rawRequest.replyText !== undefined
            ? { replyText: rawRequest.replyText }
            : rawRequest.command
              ? { replyText: rawRequest.command }
              : {}),
          ...(rawRequest.transcriptPath !== undefined
            ? { transcriptPath: rawRequest.transcriptPath }
            : {}),
        }
      : rawRequest
  const evaluation = evaluateHookRequest(request, {
    warnOnly: args.includes('--warn-only'),
    loadManifest: () => loadManifestRules(rootDir),
    loadCatalog: () => loadCachedCatalog(rootDir),
    rootDir,
    ...extraOptions,
  })
  const protocol = resolveOutputProtocol(
    readFlagValue(args, '--format'),
    request.protocol,
  )
  const eventKind =
    request.kind === 'stop' || isStopEvent ? 'Stop' : 'PreToolUse'
  return emitHookResult(evaluation, args, protocol, eventKind)
}

const meta: ScriptMeta = {
  describe:
    'Agent-agnostic PreToolUse hook enforcing codify on shell commands, script outputs, and timeless docs',
  help: 'Usage: node check-shell-hook.mts [--command "<cmd>"|--path "<file>"] [--format auto|agents|claude|codex|cursor] [--warn-only] [--json]',
  json: 'native',
  intents: ['check shell hook'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runHookCli, meta)
}

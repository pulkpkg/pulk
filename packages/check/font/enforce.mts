#!/usr/bin/env node
/**
 * @file Repository font security enforcer. Scans committed binary fonts
 *   (`.ttf`, `.otf`, `.ttc`, `.woff`, `.woff2`) and inline CSS `@font-face`
 *   `data:font/...;base64,...` URIs, hard-blocking executable font tables
 *   (`Wasm`, active `SVG `) and requiring explicit SHA-256 allowlist pins for
 *   active-shaping fonts (such as `assets/fonts/pulk-mono-masked/*.ttf`).
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import {
  REPO_ROOT,
  isMainModule,
  runMain,
  type ScriptMeta,
} from '../codify/runtime.mts'
import { collectFiles, readTextCached, toPosix } from '../codify/shared.mts'
import { MAX_INPUT_BYTES, isFontMagic } from './container.mts'
import {
  inspectFontBytes,
  inspectFontFile,
  type FontInspectionReport,
} from './inspect.mts'

export const DEFAULT_FONT_ALLOWLIST_REL = '.config/font-allowlist.json'

const FONT_FILE_EXT_RE = /\.(?:ttf|otf|ttc|woff2?)$/iu
const INLINE_TEXT_EXT_RE =
  /\.(?:css|scss|sass|less|html?|svg|jsx?|tsx?|mjs|cjs|mts|cts|mdx?)$/iu

const DATA_FONT_QUOTED_RE =
  /(['"])data:(?:font\/[a-z0-9.+-]+|application\/(?:x-)?font-[a-z0-9.+-]+|application\/vnd\.ms-fontobject)(?:;[a-z0-9.=+-]+)*;base64,([^'"]+)\1/giu
const DATA_FONT_UNQUOTED_RE =
  /data:(?:font\/[a-z0-9.+-]+|application\/(?:x-)?font-[a-z0-9.+-]+|application\/vnd\.ms-fontobject)(?:;[a-z0-9.=+-]+)*;base64,([A-Za-z0-9+/=_-]+)/giu
const FONT_FACE_BLOCK_RE = /@font-face\s*\{[^}]*\}/giu
const GENERIC_DATA_URI_RE =
  /data:(?:(?:application|binary)\/octet-stream|text\/plain)?(?:;[a-z0-9.=+-]+)*;base64,([A-Za-z0-9+/=_-]+|['"][^'"]+['"])/giu
const GENERIC_DATA_QUOTED_RE =
  /(['"])data:(?:(?:application|binary)\/octet-stream|text\/plain)?(?:;[a-z0-9.=+-]+)*;base64,([^'"]+)\1/giu

const MAX_INLINE_BASE64_CHARS = Math.ceil((MAX_INPUT_BYTES * 4) / 3)

export type FontViolationRule =
  | 'font-executable-table'
  | 'font-allowlist-hash-mismatch'
  | 'font-unapproved-active-shaping'
  | 'font-inline-data-uri-blocked'
  | 'font-inline-data-uri-unapproved'
  | 'font-parse-error'
  | 'font-allowlist-invalid'

export interface FontAllowlistEntry {
  readonly path: string
  readonly sha256: string
  readonly reason: string
}

export interface FontAllowlistDocument {
  readonly schemaVersion?: 1
  readonly allowlist: readonly FontAllowlistEntry[]
}

export interface FontViolation {
  readonly file: string
  readonly line?: number
  readonly rule: FontViolationRule
  readonly sha256?: string
  readonly message: string
}

export interface FontAuditRecord {
  readonly file: string
  readonly source: 'binary' | 'inline-data-uri'
  readonly line?: number
  readonly sha256: string
  readonly verdict: 'allow' | 'review' | 'block'
  readonly allowlisted: boolean
  readonly report: FontInspectionReport
}

export interface FontEnforceSummary {
  readonly ok: boolean
  readonly scannedFontFiles: number
  readonly scannedInlineFonts: number
  readonly scannedTextFiles: number
  readonly audited: readonly FontAuditRecord[]
  readonly violations: readonly FontViolation[]
}

export interface FontEnforceOptions {
  readonly rootDir?: string
  readonly allowlistPath?: string
  readonly allowlistEntries?: readonly FontAllowlistEntry[]
}

const SHA256_RE = /^[a-f0-9]{64}$/u

function normalizeAllowlistPath(relPath: string): string {
  return toPosix(relPath).replace(/^\.\//u, '')
}

function validateAllowlistEntry(
  item: unknown,
  normAllowlistFile: string,
  entries: Map<string, FontAllowlistEntry>,
  violations: FontViolation[],
): void {
  const candidate = item as Partial<FontAllowlistEntry> | null
  const validShape =
    candidate !== null &&
    typeof candidate === 'object' &&
    typeof candidate.path === 'string' &&
    typeof candidate.sha256 === 'string' &&
    typeof candidate.reason === 'string' &&
    candidate.reason.trim().length > 0
  if (!validShape) {
    violations.push({
      file: normAllowlistFile,
      rule: 'font-allowlist-invalid',
      message:
        'Every font allowlist entry must specify string `path`, `sha256`, and non-empty `reason`.',
    })
    return
  }
  const sha = candidate.sha256!.toLowerCase()
  if (!SHA256_RE.test(sha)) {
    violations.push({
      file: normAllowlistFile,
      rule: 'font-allowlist-invalid',
      message: `Invalid SHA-256 digest for allowlisted font "${candidate.path}".`,
    })
    return
  }
  const normPath = normalizeAllowlistPath(candidate.path!)
  if (entries.has(normPath)) {
    violations.push({
      file: normAllowlistFile,
      rule: 'font-allowlist-invalid',
      message: `Duplicate font allowlist entry for "${normPath}".`,
    })
    return
  }
  entries.set(normPath, {
    path: normPath,
    sha256: sha,
    reason: candidate.reason!,
  })
}

export function loadFontAllowlist(
  rootDir: string,
  allowlistRel = DEFAULT_FONT_ALLOWLIST_REL,
  required = false,
): {
  readonly entries: Map<string, FontAllowlistEntry>
  readonly violations: FontViolation[]
} {
  const entries = new Map<string, FontAllowlistEntry>()
  const violations: FontViolation[] = []
  const normAllowlistFile = normalizeAllowlistPath(allowlistRel)
  const absPath = path.resolve(rootDir, allowlistRel)
  if (!existsSync(absPath)) {
    if (required) {
      violations.push({
        file: normAllowlistFile,
        rule: 'font-allowlist-invalid',
        message: `Specified font allowlist file does not exist: ${allowlistRel}`,
      })
    }
    return { entries, violations }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(absPath, 'utf8'))
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    violations.push({
      file: normAllowlistFile,
      rule: 'font-allowlist-invalid',
      message: `Failed to parse font allowlist JSON: ${msg}`,
    })
    return { entries, violations }
  }
  const doc = parsed as Partial<FontAllowlistDocument>
  if (!doc || !Array.isArray(doc.allowlist)) {
    violations.push({
      file: normAllowlistFile,
      rule: 'font-allowlist-invalid',
      message: 'Font allowlist must contain an `allowlist` array.',
    })
    return { entries, violations }
  }
  for (const item of doc.allowlist) {
    validateAllowlistEntry(item, normAllowlistFile, entries, violations)
  }
  return { entries, violations }
}

function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
    }
  }
  return line
}

export interface InlineFontCandidate {
  readonly line: number
  readonly base64: string
}

function cleanBase64Payload(raw: string): string {
  const stripped = raw.replace(/\s+/gu, '')
  return stripped.replaceAll('-', '+').replaceAll('_', '/')
}

function collectGenericFontFaceDataUris(
  text: string,
  seenRanges: Array<readonly [number, number]>,
  results: InlineFontCandidate[],
): void {
  FONT_FACE_BLOCK_RE.lastIndex = 0
  let block = FONT_FACE_BLOCK_RE.exec(text)
  while (block !== null) {
    const blockStart = block.index
    const blockText = block[0]
    for (const re of [GENERIC_DATA_QUOTED_RE, GENERIC_DATA_URI_RE]) {
      re.lastIndex = 0
      let match = re.exec(blockText)
      while (match !== null) {
        const absStart = blockStart + match.index
        const overlaps = seenRanges.some(
          ([s, e]) => absStart >= s && absStart < e,
        )
        const rawPayload = re === GENERIC_DATA_QUOTED_RE ? match[2] : match[1]
        if (
          !overlaps &&
          rawPayload &&
          !rawPayload.startsWith('"') &&
          !rawPayload.startsWith("'")
        ) {
          const cleaned = cleanBase64Payload(rawPayload)
          const prefixBytes = Buffer.from(cleaned.slice(0, 16), 'base64')
          if (cleaned.length > 0 && isFontMagic(prefixBytes)) {
            seenRanges.push([absStart, absStart + match[0].length])
            results.push({
              line: lineNumberAt(text, absStart),
              base64: cleaned,
            })
          }
        }
        match = re.exec(blockText)
      }
    }
    block = FONT_FACE_BLOCK_RE.exec(text)
  }
}

export function extractInlineDataFonts(text: string): InlineFontCandidate[] {
  if (!text.includes('data:')) {
    return []
  }
  const lower = text.toLowerCase()
  if (!lower.includes('base64,')) {
    return []
  }
  const hasFontMime = lower.includes('font')
  const hasFontFace = lower.includes('@font-face')
  if (!hasFontMime && !hasFontFace) {
    return []
  }
  const results: InlineFontCandidate[] = []
  const seenRanges: Array<readonly [number, number]> = []

  if (hasFontMime) {
    DATA_FONT_QUOTED_RE.lastIndex = 0
    let match = DATA_FONT_QUOTED_RE.exec(text)
    while (match !== null) {
      const payload = cleanBase64Payload(match[2] ?? '')
      if (payload.length > 0) {
        seenRanges.push([match.index, match.index + match[0].length])
        results.push({
          line: lineNumberAt(text, match.index),
          base64: payload,
        })
      }
      match = DATA_FONT_QUOTED_RE.exec(text)
    }

    DATA_FONT_UNQUOTED_RE.lastIndex = 0
    match = DATA_FONT_UNQUOTED_RE.exec(text)
    while (match !== null) {
      const start = match.index
      const overlaps = seenRanges.some(([s, e]) => start >= s && start < e)
      if (!overlaps) {
        const payload = cleanBase64Payload(match[1] ?? '')
        if (payload.length > 0) {
          seenRanges.push([start, start + match[0].length])
          results.push({
            line: lineNumberAt(text, start),
            base64: payload,
          })
        }
      }
      match = DATA_FONT_UNQUOTED_RE.exec(text)
    }
  }

  if (hasFontFace) {
    collectGenericFontFaceDataUris(text, seenRanges, results)
  }

  return results
}

function evaluateFontReport(
  relPath: string,
  report: FontInspectionReport,
  allowlistMap: ReadonlyMap<string, FontAllowlistEntry>,
  source: 'binary' | 'inline-data-uri',
  line?: number,
): { readonly allowlisted: boolean; readonly violations: FontViolation[] } {
  const violations: FontViolation[] = []
  const normPath = normalizeAllowlistPath(relPath)
  const pinned = source === 'binary' ? allowlistMap.get(normPath) : undefined

  if (pinned && pinned.sha256 !== report.sha256) {
    violations.push({
      file: normPath,
      ...(line !== undefined ? { line } : {}),
      rule: 'font-allowlist-hash-mismatch',
      sha256: report.sha256,
      message: `Pinned font "${normPath}" SHA-256 mismatch (expected ${pinned.sha256}, got ${report.sha256}); refusing tampered or unreviewed font.`,
    })
  }

  if (report.verdict === 'block') {
    const details = report.findings
      .filter(f => f.severity === 'block')
      .map(f => `${f.code}: ${f.message}`)
      .join('; ')
    violations.push({
      file: normPath,
      ...(line !== undefined ? { line } : {}),
      rule:
        source === 'inline-data-uri'
          ? 'font-inline-data-uri-blocked'
          : 'font-executable-table',
      sha256: report.sha256,
      message: `Blocked malicious font in "${normPath}": ${details}`,
    })
    return { allowlisted: false, violations }
  }

  const hashMatched = pinned !== undefined && pinned.sha256 === report.sha256
  if (report.verdict === 'review' && !hashMatched) {
    const details = report.findings
      .filter(f => f.severity === 'warn')
      .map(f => `${f.code}: ${f.message}`)
      .join('; ')
    violations.push({
      file: normPath,
      ...(line !== undefined ? { line } : {}),
      rule:
        source === 'inline-data-uri'
          ? 'font-inline-data-uri-unapproved'
          : 'font-unapproved-active-shaping',
      sha256: report.sha256,
      message:
        source === 'inline-data-uri'
          ? `Inline @font-face data URI in "${normPath}" triggers active shaping review (${details}); commit audited static font files instead.`
          : `Unapproved active-shaping font "${normPath}" (${details}). Pin its SHA-256 (${report.sha256}) in ${DEFAULT_FONT_ALLOWLIST_REL} with justification if intentional.`,
    })
  }

  return { allowlisted: hashMatched, violations }
}

export function enforceFonts(
  options: FontEnforceOptions = {},
): FontEnforceSummary {
  const rootDir = path.resolve(options.rootDir ?? REPO_ROOT)
  const allowlistRel = options.allowlistPath ?? DEFAULT_FONT_ALLOWLIST_REL

  const allowlistMap = new Map<string, FontAllowlistEntry>()
  const violations: FontViolation[] = []

  if (options.allowlistEntries) {
    for (const entry of options.allowlistEntries) {
      const norm = normalizeAllowlistPath(entry.path)
      allowlistMap.set(norm, {
        path: norm,
        sha256: entry.sha256.toLowerCase(),
        reason: entry.reason,
      })
    }
  } else {
    const loaded = loadFontAllowlist(
      rootDir,
      allowlistRel,
      options.allowlistPath !== undefined,
    )
    for (const [k, v] of loaded.entries) {
      allowlistMap.set(k, v)
    }
    violations.push(...loaded.violations)
  }

  const fontFiles: string[] = []
  const textFiles: string[] = []
  collectFiles(
    rootDir,
    rootDir,
    fileName => FONT_FILE_EXT_RE.test(fileName),
    fontFiles,
    true,
  )
  collectFiles(
    rootDir,
    rootDir,
    fileName =>
      INLINE_TEXT_EXT_RE.test(fileName) && !fileName.endsWith('.test.mts'),
    textFiles,
    true,
  )

  const uniqueFonts = [...new Set(fontFiles.map(toPosix))].toSorted()
  const uniqueTexts = [...new Set(textFiles.map(toPosix))].toSorted()
  const audited: FontAuditRecord[] = []

  for (const relFile of uniqueFonts) {
    const absFile = path.resolve(rootDir, relFile)
    if (!existsSync(absFile)) {
      continue
    }
    const result = inspectFontFile(absFile)
    if (!result.ok) {
      violations.push({
        file: relFile,
        rule: 'font-parse-error',
        message: `Failed to parse font "${relFile}": ${result.error}`,
      })
      continue
    }
    const evaluated = evaluateFontReport(
      relFile,
      result.report,
      allowlistMap,
      'binary',
    )
    audited.push({
      file: relFile,
      source: 'binary',
      sha256: result.report.sha256,
      verdict: result.report.verdict,
      allowlisted: evaluated.allowlisted,
      report: result.report,
    })
    violations.push(...evaluated.violations)
  }

  let scannedInlineFonts = 0
  for (const relFile of uniqueTexts) {
    const absFile = path.resolve(rootDir, relFile)
    if (!existsSync(absFile)) {
      continue
    }
    const text = readTextCached(rootDir, relFile)
    const candidates = extractInlineDataFonts(text)
    for (const candidate of candidates) {
      scannedInlineFonts += 1
      if (candidate.base64.length > MAX_INLINE_BASE64_CHARS) {
        violations.push({
          file: relFile,
          line: candidate.line,
          rule: 'font-inline-data-uri-blocked',
          message: `Inline @font-face data URI in "${relFile}:${candidate.line}" exceeds maximum allowed font size.`,
        })
        continue
      }
      const bytes = Buffer.from(candidate.base64, 'base64')
      const result = inspectFontBytes(bytes)
      if (!result.ok) {
        violations.push({
          file: relFile,
          line: candidate.line,
          rule: 'font-parse-error',
          message: `Malformed inline @font-face data URI in "${relFile}:${candidate.line}": ${result.error}`,
        })
        continue
      }
      const evaluated = evaluateFontReport(
        relFile,
        result.report,
        allowlistMap,
        'inline-data-uri',
        candidate.line,
      )
      audited.push({
        file: relFile,
        source: 'inline-data-uri',
        line: candidate.line,
        sha256: result.report.sha256,
        verdict: result.report.verdict,
        allowlisted: evaluated.allowlisted,
        report: result.report,
      })
      violations.push(...evaluated.violations)
    }
  }

  return {
    ok: violations.length === 0,
    scannedFontFiles: uniqueFonts.length,
    scannedInlineFonts,
    scannedTextFiles: uniqueTexts.length,
    audited,
    violations,
  }
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Scan committed font binaries and inline CSS @font-face data URIs for executable tables (Wasm, active SVG) and unapproved active GSUB shaping.',
  help: [
    'Usage: node packages/check/font/enforce.mts [--root <dir>] [--allowlist <path>] [--json]',
    '',
    'Options:',
    '  --root <dir>        Repository root override (default: detected repo root)',
    `  --allowlist <path>  SHA-256 allowlist JSON path (default: ${DEFAULT_FONT_ALLOWLIST_REL})`,
    '  --json              Emit machine-readable JSON audit report',
  ].join('\n'),
  json: 'native',
  mutates: false,
  intents: [
    'check font security',
    'audit committed fonts',
    'verify font sha256 allowlist',
    'scan inline font-face data uris',
  ],
  recipes: [
    {
      intent: 'Run repository font security audit',
      args: ['--json'],
      mutates: false,
    },
  ],
}

function parseCliOptions(
  args: readonly string[],
  defaultRoot: string,
):
  | {
      readonly ok: true
      readonly rootDir: string
      readonly allowlistPath?: string
      readonly json: boolean
    }
  | { readonly ok: false; readonly error: string } {
  let rootDir = defaultRoot
  let allowlistPath: string | undefined
  let json = false
  for (let i = 0, { length } = args; i < length; i += 1) {
    const arg = args[i]!
    if (arg === '--json') {
      json = true
    } else if (arg === '--root' || arg === '--allowlist') {
      const value = args[i + 1]
      if (!value || value.startsWith('-')) {
        return { ok: false, error: `Missing value for ${arg} option.` }
      }
      if (arg === '--root') {
        rootDir = path.resolve(value)
      } else {
        allowlistPath = value
      }
      i += 1
    } else {
      return { ok: false, error: `Unknown option: ${arg}` }
    }
  }
  return {
    ok: true,
    rootDir,
    ...(allowlistPath ? { allowlistPath } : {}),
    json,
  }
}

export function runFontEnforceCli(
  args: readonly string[],
  defaultRoot = REPO_ROOT,
): number {
  const parsed = parseCliOptions(args, defaultRoot)
  if (!parsed.ok) {
    console.error(`✗ ${parsed.error}`)
    return 1
  }

  const summary = enforceFonts({
    rootDir: parsed.rootDir,
    ...(parsed.allowlistPath ? { allowlistPath: parsed.allowlistPath } : {}),
  })
  if (parsed.json) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `✓ Font security audit passed (${summary.scannedFontFiles} font file(s), ${summary.scannedInlineFonts} inline data URI font(s)).`,
    )
  } else {
    for (const v of summary.violations) {
      const loc = v.line !== undefined ? `${v.file}:${v.line}` : v.file
      console.error(`✗ [${v.rule}] ${loc}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

if (isMainModule(import.meta.url)) {
  runMain(args => runFontEnforceCli(args), SCRIPT_META)
}

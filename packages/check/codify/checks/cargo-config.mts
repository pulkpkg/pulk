#!/usr/bin/env node
/**
 * @file Enforce Cargo manifest supply-chain and Rust 1.101+ `trim-paths`
 *   hygiene across all `Cargo.toml` manifests:
 *
 *   - Block wildcard `"*"` crate versions.
 *   - Block plaintext `http://` git or registry URLs.
 *   - Require `git = "..."` dependencies to pin `rev =` or `tag =`.
 *   - Require `[profile.release]` (in non-fuzz manifests) to set `trim-paths =
 *     "object"`, keep `[profile.dev]` at `"none"`, and forbid `trim-paths =
 *     "all"` (which scrubs compiler diagnostics and breaks editor jump-to-line
 *     links).
 */

import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import {
  buildRepoFileIndex,
  getActiveRepoFileIndex,
  hasRepoFile,
  readTextCached,
} from '../shared.mts'

export interface CargoConfigViolation {
  file: string
  line: number
  rule:
    | 'cargo-wildcard-version'
    | 'cargo-plaintext-url'
    | 'cargo-unpinned-git-dep'
    | 'cargo-trim-paths-all'
    | 'cargo-invalid-trim-paths'
    | 'cargo-missing-release-trim-paths'
  message: string
}

export interface CargoConfigSummary {
  ok: boolean
  checkedFiles: number
  violations: CargoConfigViolation[]
}

const WILDCARD_DEP_RE =
  /^[A-Za-z0-9_-]+\s*=\s*(?:"\*"|\{[^}]*version\s*=\s*"\*"[^}]*\})/u
const PLAINTEXT_CARGO_URL_RE =
  /\b(?:git|registry|index)\s*=\s*"http:\/\/(?!(?:localhost|127\.0\.0\.1))/iu
const UNPINNED_GIT_DEP_RE =
  /^[A-Za-z0-9_-]+\s*=\s*\{[^}]*\bgit\s*=\s*"[^"]+"[^}]*\}/u
const DEPS_HEADER_RE = /^\[(?:[\w.-]+\.)?(?:dev-|build-)?dependencies(?:\.|\])/u
const PROFILE_HEADER_RE = /^\[profile\.([A-Za-z0-9_-]+)\]$/u
const TRIM_PATHS_ASSIGN_RE = /^trim-paths\s*=\s*(.+)$/u

function isFuzzCargoManifest(relPath: string, text: string): boolean {
  return (
    /(?:^|\/)fuzz\/Cargo\.toml$/u.test(relPath) ||
    /\bcargo-fuzz\s*=\s*true\b/u.test(text)
  )
}

function stripInlineTomlComment(raw: string): string {
  let inDouble = false
  let inSingle = false
  for (let i = 0, { length } = raw; i < length; i += 1) {
    const ch = raw[i]!
    if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '#' && !inDouble && !inSingle) {
      return raw.slice(0, i).trim()
    }
  }
  return raw.trim()
}

function checkDepLine(
  relPath: string,
  lineNo: number,
  trimmed: string,
  violations: CargoConfigViolation[],
): void {
  if (WILDCARD_DEP_RE.test(trimmed)) {
    violations.push({
      file: relPath,
      line: lineNo,
      rule: 'cargo-wildcard-version',
      message:
        'Wildcard "*" Cargo dependency version is forbidden; pin a semver range.',
    })
  }
  if (
    UNPINNED_GIT_DEP_RE.test(trimmed) &&
    !/\b(?:rev|tag)\s*=/u.test(trimmed)
  ) {
    violations.push({
      file: relPath,
      line: lineNo,
      rule: 'cargo-unpinned-git-dep',
      message:
        'Cargo git dependency must pin an immutable `rev` or `tag` rather than tracking a floating branch.',
    })
  }
}

const RFC3127_SAFE_ARRAY_SCOPES = new Set([
  'macro',
  'object',
  'debuginfo',
  'unsplit-debuginfo',
  'split-debuginfo',
  'split-debuginfo-path',
])

function evaluateTrimPathsArray(
  relPath: string,
  lineNo: number,
  profileName: string,
  val: string,
): {
  violation: CargoConfigViolation | null
  isObject: boolean
} {
  const inner = val.slice(1, -1).trim()
  if (!inner) {
    return { violation: null, isObject: false }
  }
  const items = inner
    .split(',')
    .map(part => part.trim().replace(/^['"]|['"]$/gu, ''))
    .filter(Boolean)
  if (items.includes('all') || items.includes('diagnostics')) {
    return {
      violation: {
        file: relPath,
        line: lineNo,
        rule: 'cargo-trim-paths-all',
        message:
          'RFC 3127 `trim-paths` with `"all"` or `"diagnostics"` scrubs compiler diagnostics and breaks editor jump-to-line links; use `"object"` (or non-diagnostic scopes).',
      },
      isObject: false,
    }
  }
  if (
    profileName === 'dev' ||
    items.some(item => !RFC3127_SAFE_ARRAY_SCOPES.has(item))
  ) {
    return {
      violation: {
        file: relPath,
        line: lineNo,
        rule: 'cargo-invalid-trim-paths',
        message:
          'Invalid RFC 3127 `trim-paths` scope list; use `"none"` in `[profile.dev]` and `"object"` in `[profile.release]`.',
      },
      isObject: false,
    }
  }
  const coversBinary = items.includes('object') || items.includes('macro')
  return { violation: null, isObject: coversBinary }
}

function evaluateTrimPathsValue(
  relPath: string,
  lineNo: number,
  profileName: string,
  rawRight: string,
): {
  violation: CargoConfigViolation | null
  isObject: boolean
} {
  const val = stripInlineTomlComment(rawRight)
  if (val.startsWith('[') && val.endsWith(']')) {
    return evaluateTrimPathsArray(relPath, lineNo, profileName, val)
  }
  if (val === '"all"' || val === "'all'" || val === 'true') {
    return {
      violation: {
        file: relPath,
        line: lineNo,
        rule: 'cargo-trim-paths-all',
        message:
          '`trim-paths = "all"` scrubs compiler diagnostics and breaks editor jump-to-line links; use `trim-paths = "object"` (RFC 3127) in release profiles (`"none"` in dev).',
      },
      isObject: false,
    }
  }
  if (val === '"object"' || val === "'object'") {
    if (profileName === 'dev') {
      return {
        violation: {
          file: relPath,
          line: lineNo,
          rule: 'cargo-invalid-trim-paths',
          message:
            '`[profile.dev]` must keep `trim-paths = "none"` so local debug builds leave paths untouched.',
        },
        isObject: false,
      }
    }
    return { violation: null, isObject: true }
  }
  if (val === '"none"' || val === "'none'" || val === 'false') {
    return { violation: null, isObject: false }
  }
  return {
    violation: {
      file: relPath,
      line: lineNo,
      rule: 'cargo-invalid-trim-paths',
      message:
        'Invalid `trim-paths` value; Rust 1.101+ expects `"none"` (`[profile.dev]`) or `"object"` (`[profile.release]`).',
    },
    isObject: false,
  }
}

interface ReleaseTrimState {
  releaseHeaderLine: number | null
  releaseHasObjectTrim: boolean
  releaseHadTrimViolation: boolean
}

function checkProfileLine(
  relPath: string,
  lineNo: number,
  activeProfile: string,
  trimmed: string,
  state: ReleaseTrimState,
  violations: CargoConfigViolation[],
): void {
  const trimMatch = TRIM_PATHS_ASSIGN_RE.exec(trimmed)
  if (!trimMatch) {
    return
  }
  const res = evaluateTrimPathsValue(
    relPath,
    lineNo,
    activeProfile,
    trimMatch[1]!,
  )
  if (res.violation) {
    violations.push(res.violation)
    if (activeProfile === 'release') {
      state.releaseHadTrimViolation = true
    }
  } else if (res.isObject && activeProfile === 'release') {
    state.releaseHasObjectTrim = true
  }
}

function finalizeReleaseTrimState(
  relPath: string,
  isFuzz: boolean,
  state: ReleaseTrimState,
  violations: CargoConfigViolation[],
): void {
  if (
    !isFuzz &&
    state.releaseHeaderLine !== null &&
    !state.releaseHasObjectTrim &&
    !state.releaseHadTrimViolation
  ) {
    violations.push({
      file: relPath,
      line: state.releaseHeaderLine,
      rule: 'cargo-missing-release-trim-paths',
      message:
        '`[profile.release]` must set `trim-paths = "object"` (Rust 1.101+) to scrub absolute host paths from compiled binaries and debug info while keeping compiler diagnostic jump links intact.',
    })
  }
}

export function checkCargoTomlText(
  relPath: string,
  text: string,
): CargoConfigViolation[] {
  const violations: CargoConfigViolation[] = []
  const lines = text.split('\n')
  const isFuzz = isFuzzCargoManifest(relPath, text)
  let inDeps = false
  let activeProfile: string | null = null
  const state: ReleaseTrimState = {
    releaseHeaderLine: null,
    releaseHasObjectTrim: false,
    releaseHadTrimViolation: false,
  }

  for (let index = 0, { length } = lines; index < length; index += 1) {
    const lineNo = index + 1
    const trimmed = lines[index]!.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      continue
    }
    if (trimmed.startsWith('[')) {
      inDeps = DEPS_HEADER_RE.test(trimmed)
      activeProfile = PROFILE_HEADER_RE.exec(trimmed)?.[1] ?? null
      if (activeProfile === 'release' && state.releaseHeaderLine === null) {
        state.releaseHeaderLine = lineNo
      }
      continue
    }
    if (PLAINTEXT_CARGO_URL_RE.test(trimmed)) {
      violations.push({
        file: relPath,
        line: lineNo,
        rule: 'cargo-plaintext-url',
        message:
          'Plaintext http:// URL in Cargo.toml is forbidden; use https://.',
      })
    }
    if (inDeps) {
      checkDepLine(relPath, lineNo, trimmed, violations)
    } else if (activeProfile !== null) {
      checkProfileLine(
        relPath,
        lineNo,
        activeProfile,
        trimmed,
        state,
        violations,
      )
    }
  }

  finalizeReleaseTrimState(relPath, isFuzz, state, violations)
  return violations
}

function discoverRepoCargoManifests(rootDir: string): readonly string[] {
  const index = getActiveRepoFileIndex(rootDir) ?? buildRepoFileIndex(rootDir)
  const candidates = index.byBase.get('Cargo.toml')
  if (!candidates || candidates.length === 0) {
    return []
  }
  return candidates
    .filter(
      rel =>
        !rel.startsWith('test/') &&
        !rel.startsWith('template/') &&
        !rel.includes('/fixtures/'),
    )
    .toSorted()
}

export function checkCargoConfig(
  rootDir = REPO_ROOT,
  relFiles?: readonly string[],
): CargoConfigSummary {
  const targets = relFiles ?? discoverRepoCargoManifests(rootDir)
  const violations: CargoConfigViolation[] = []
  let checkedFiles = 0
  for (const relFile of targets) {
    if (!hasRepoFile(rootDir, relFile)) {
      continue
    }
    checkedFiles += 1
    violations.push(
      ...checkCargoTomlText(relFile, readTextCached(rootDir, relFile)),
    )
  }
  return {
    ok: violations.length === 0,
    checkedFiles,
    violations,
  }
}

export function runCheckCargoConfigCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkCargoConfig(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Cargo config check passed (${summary.checkedFiles} manifest(s) verified).`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`FAIL [${v.rule}] ${v.file}:${v.line}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Validate Cargo.toml supply-chain and Rust 1.101+ trim-paths profile rules',
  help: 'Usage: node check-cargo-config.mts [--json]',
  json: 'native',
  intents: [
    'check cargo config',
    'validate cargo.toml supply-chain rules',
    'check cargo trim-paths',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckCargoConfigCli, meta)
}

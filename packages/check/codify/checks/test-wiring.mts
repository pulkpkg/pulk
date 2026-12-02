#!/usr/bin/env node
// max-file-lines: cli-script: test target inference, wiring checks, and ViolationFix metadata
/**
 * @file Ensure no test file under `test/` or `.pulk/scripts/` is silently
 *   orphaned from declared `package.json` test/cover scripts and no declared
 *   test glob is barren.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { readJsonCached } from '../cache/json.mts'
import { GLOB_META_RE } from '../patterns.mts'
import type { ViolationFix } from '../rules/engine.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'

export interface TestWiringViolation {
  rule: 'orphaned-test-file' | 'barren-test-glob' | 'vitest-cli-glob'
  path: string
  script?: string
  message: string
  fixCommand?: string
  fix?: ViolationFix
}

export interface TestWiringSummary {
  ok: boolean
  checkedTests: number
  checkedGlobs: number
  violations: TestWiringViolation[]
}

const TEST_FILE_RE = /\.test\.[cm]?[jt]s$/u
const OPT_IN_LANE_MARKER = 'runner-collection: opt-in lane'

function escapeRegExpChar(ch: string): string {
  return /[.+^$|()\\\]}]/u.test(ch) ? `\\${ch}` : ch
}

function findMatchingBrace(pattern: string, openIdx: number): number {
  let depth = 0
  for (let i = openIdx, { length } = pattern; i < length; i += 1) {
    const ch = pattern[i]!
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return i
      }
    }
  }
  return -1
}

function splitTopLevelBraceAlts(inner: string): string[] {
  const alts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0, { length } = inner; i < length; i += 1) {
    const ch = inner[i]!
    if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
    } else if (ch === ',' && depth === 0) {
      alts.push(inner.slice(start, i))
      start = i + 1
    }
  }
  alts.push(inner.slice(start))
  return alts
}

function globBodyToRegExpSource(normalized: string): string {
  let regex = ''
  for (let i = 0, { length } = normalized; i < length; i += 1) {
    const ch = normalized[i]!
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 2
        } else {
          regex += '.*'
          i += 1
        }
      } else {
        regex += '[^/]*'
      }
    } else if (ch === '?') {
      regex += '[^/]'
    } else if (ch === '[') {
      const close = normalized.indexOf(']', i + 1)
      if (close === -1) {
        regex += '\\['
      } else {
        const body = normalized.slice(i + 1, close).replace(/^!/u, '^')
        regex += `[${body}]`
        i = close
      }
    } else if (ch === '{') {
      const close = findMatchingBrace(normalized, i)
      if (close === -1) {
        regex += '\\{'
      } else {
        const alts = splitTopLevelBraceAlts(normalized.slice(i + 1, close)).map(
          alt => globBodyToRegExpSource(alt),
        )
        regex += `(?:${alts.join('|')})`
        i = close
      }
    } else {
      regex += escapeRegExpChar(ch)
    }
  }
  return regex
}

export function testGlobToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//u, '')
  return new RegExp(`^${globBodyToRegExpSource(normalized)}$`, 'u')
}

function tokenizeShellCommand(command: string): string[] {
  const tokens: string[] = []
  let i = 0
  const { length } = command
  while (i < length) {
    while (i < length && /\s/u.test(command[i]!)) {
      i += 1
    }
    if (i >= length) {
      break
    }
    let token = ''
    let quote: "'" | '"' | undefined
    while (i < length) {
      const ch = command[i]!
      if (quote) {
        if (ch === '\\' && quote === '"' && i + 1 < length) {
          token += command[i + 1]!
          i += 2
          continue
        }
        if (ch === quote) {
          quote = undefined
        } else {
          token += ch
        }
        i += 1
        continue
      }
      if (/\s/u.test(ch)) {
        break
      }
      if (ch === "'" || ch === '"') {
        quote = ch
        i += 1
        continue
      }
      token += ch
      i += 1
    }
    if (token) {
      tokens.push(token)
    }
  }
  return tokens
}

const TEST_ROOT_DIRS = ['test', '.pulk/scripts'] as const

function listTestFiles(rootDir: string): string[] {
  const files: string[] = []
  const stack: Array<{ abs: string; rel: string }> = []
  for (const relRoot of TEST_ROOT_DIRS) {
    const absRoot = path.resolve(rootDir, relRoot)
    if (existsSync(absRoot)) {
      stack.push({ abs: absRoot, rel: relRoot })
    }
  }
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = readdirSync(current.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name === '.venv'
      ) {
        continue
      }
      const nextRel = `${current.rel}/${entry.name}`
      const nextAbs = path.join(current.abs, entry.name)
      if (entry.isDirectory()) {
        stack.push({ abs: nextAbs, rel: nextRel })
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        files.push(nextRel)
      }
    }
  }
  return files.toSorted()
}

function isTrackedTestPattern(candidate: string): boolean {
  return candidate.startsWith('test/') || candidate.startsWith('.pulk/scripts/')
}

function dotPulkMirrorTestPath(relFile: string): string | undefined {
  if (!relFile.startsWith('.pulk/scripts/')) {
    return undefined
  }
  return `test/${relFile.replace(/(\.test\.[cm]?[jt]s)$/u, '.test$1')}`
}

function inferScriptRunnerPatterns(command: string): string[] {
  const patterns: string[] = []
  if (command.includes('scripts/quality/pasta/run.mts')) {
    patterns.push('test/pasta/unit/**/*.test.mts')
  }
  if (command.includes('scripts/quality/pasta/contracts.mts')) {
    patterns.push('test/pasta/contracts/**/*.test.mts')
  }
  if (command.includes('scripts/cover/hooks.mts')) {
    patterns.push(
      'test/.claude/hooks/pulk/**/*.test.mts',
      'test/packages/check/repo/git/hooks/**/*.test.mts',
      'test/template/base/**/*.test.mts',
    )
  }
  if (
    command.includes('scripts/cover/focused-native.mts --scope dotpulk') ||
    command.includes('scripts/cover/native.mts')
  ) {
    patterns.push('test/.pulk/scripts/**/*.test.mts')
  }
  if (command.includes('scripts/cover/bin.mts')) {
    patterns.push('test/bin/*.test.mts')
  }
  if (command.includes('scripts/cover/domains.mts')) {
    patterns.push('test/pulk/domains/*.test.mts')
  }
  if (command.includes('scripts/cover/inlinables.mts')) {
    patterns.push('test/packages/pasta/src/top-level-coverage.test.mts')
  }
  if (command.includes('scripts/cover/oxlint-plugins.mts')) {
    patterns.push(
      'test/pulk/unit/oxlint-plugin/lib/**/*.test.mts',
      'test/pulk/unit/oxlint-plugin/pulk/*/index.test.mts',
    )
  }
  if (command.includes('scripts/cover/prim.mts')) {
    patterns.push('test/pulk/prim/**/*.test.mts')
  }
  if (command.includes('scripts/cover/rolldown-plugins.mts')) {
    patterns.push(
      'test/pulk/rolldown.test.mts',
      'test/pulk/rolldown-direct-cjs-calls.test.mts',
    )
  }
  if (command.includes('scripts/cover/scanners.mts')) {
    patterns.push('test/pulk/security/*.test.mts')
  }
  if (command.includes('scripts/testing/oxlint-rules.mts')) {
    patterns.push('test/pulk/unit/oxlint-plugin/pulk/*/index.test.mts')
  }
  if (command.includes('scripts/testing/vitest-catalog.mts')) {
    patterns.push(
      'test/packages/ai/catalog/skills/**/*.test.{ts,mts,js,mjs}',
      'test/packages/ai/catalog/hooks/pulk/no-non-pulk-push-guard/test/index.test.mts',
      'test/packages/ai/catalog/hooks/pulk/prefer-async-spawn-guard/test/index.test.mts',
      'test/packages/ai/catalog/hooks/pulk/shared/test/child-process.test.mts',
      'test/packages/ai/catalog/hooks/pulk/shared/test/package-url.test.mts',
      'test/packages/ai/catalog/hooks/pulk/shared/test/positional-args.test.mts',
      'test/packages/ai/catalog/hooks/pulk/shared/test/runtime-util.test.mts',
      'test/packages/ai/catalog/hooks/pulk/shared/test/safe-read-file.test.mts',
      'test/repo/unit/**/*.test.{ts,mts,js,mjs}',
    )
  }
  if (command.includes('scripts/testing/wizard.mts')) {
    patterns.push(
      'test/src/pulk/wizard/*.test.mts',
      'test/src/pulk/wizard/e2e/*.test.mts',
      'test/scripts/testing/terminal/capture.test.mts',
    )
  }
  return patterns
}

function extractExplicitTestPatterns(command: string): {
  readonly includes: string[]
  readonly excludes: string[]
} {
  const tokens = tokenizeShellCommand(command)
  const includes: string[] = []
  const excludes: string[] = []
  for (const token of tokens) {
    if (token.startsWith('!')) {
      const cleanedExclude = token.slice(1).replace(/^\.\//u, '')
      if (isTrackedTestPattern(cleanedExclude)) {
        excludes.push(cleanedExclude)
      }
      continue
    }
    const cleaned = token.replace(/^\.\//u, '')
    if (isTrackedTestPattern(cleaned)) {
      includes.push(cleaned)
    }
  }
  return { includes, excludes }
}

function hasOptInLaneMarker(rootDir: string, relFile: string): boolean {
  try {
    const content = readFileSync(path.resolve(rootDir, relFile), 'utf8')
    return content.includes(OPT_IN_LANE_MARKER)
  } catch {
    return false
  }
}

function isVitestCommand(command: string): boolean {
  return /(?:^|[\s;&|])vitest(?:\s|$)/u.test(command)
}

function matchExplicitPattern(
  pattern: string,
  allTests: readonly string[],
): string[] {
  if (GLOB_META_RE.test(pattern)) {
    const matcher = testGlobToRegExp(pattern)
    return allTests.filter(rel => matcher.test(rel))
  }
  const normalized = pattern.replaceAll('\\', '/').replace(/\/+$/u, '')
  const dirPrefix = `${normalized}/`
  return allTests.filter(rel => rel === normalized || rel.startsWith(dirPrefix))
}

export function checkTestWiring(rootDir = REPO_ROOT): TestWiringSummary {
  const pkgPath = path.resolve(rootDir, 'package.json')
  if (!existsSync(pkgPath)) {
    return { ok: true, checkedTests: 0, checkedGlobs: 0, violations: [] }
  }
  const allTests = listTestFiles(rootDir)
  if (allTests.length === 0) {
    return { ok: true, checkedTests: 0, checkedGlobs: 0, violations: [] }
  }

  const manifest = readJsonCached(rootDir, 'package.json') as {
    scripts?: Record<string, unknown>
  }
  const scripts = manifest.scripts
  if (!scripts || typeof scripts !== 'object') {
    return { ok: true, checkedTests: 0, checkedGlobs: 0, violations: [] }
  }

  const testScriptEntries = Object.entries(scripts).filter(
    ([name, value]) =>
      typeof value === 'string' &&
      (name === 'test' ||
        name.startsWith('test:') ||
        name.startsWith('cover:')),
  ) as Array<[string, string]>

  let hasExplicitPatterns = false
  let checkedGlobs = 0
  const covered = new Set<string>()
  const violations: TestWiringViolation[] = []

  for (const [scriptName, command] of testScriptEntries) {
    const { includes, excludes } = extractExplicitTestPatterns(command)
    const inferred = inferScriptRunnerPatterns(command)
    if (includes.length > 0) {
      hasExplicitPatterns = true
    }
    const vitestCmd = isVitestCommand(command)
    const excludeMatchers = excludes.map(p => testGlobToRegExp(p))
    const scriptMatches = new Set<string>()

    for (const pattern of includes) {
      checkedGlobs += 1
      const isGlob = GLOB_META_RE.test(pattern)
      if (vitestCmd && isGlob) {
        violations.push({
          rule: 'vitest-cli-glob',
          path: pattern,
          script: scriptName,
          message: `Vitest script "${scriptName}" passes glob "${pattern}" as a CLI filter; Vitest treats CLI args as path substrings/regexes, not globs (pass a directory path instead).`,
        })
        continue
      }
      const hits = matchExplicitPattern(pattern, allTests)
      for (const rel of hits) {
        scriptMatches.add(rel)
      }
      if (hits.length === 0) {
        violations.push({
          rule: 'barren-test-glob',
          path: pattern,
          script: scriptName,
          message: `Test target "${pattern}" in package.json#scripts.${scriptName} matched no test files on disk.`,
        })
      }
    }

    for (const pattern of inferred) {
      const matcher = testGlobToRegExp(pattern)
      for (const rel of allTests) {
        if (matcher.test(rel)) {
          scriptMatches.add(rel)
        }
      }
    }

    for (const rel of scriptMatches) {
      if (!excludeMatchers.some(re => re.test(rel))) {
        covered.add(rel)
      }
    }
  }

  // Only enforce explicit test-file wiring on repositories whose package.json
  // explicitly enumerates `test/...` paths/globs (repos delegating discovery to
  // bare `vitest run`, `node --test`, or a repository command runner do not).
  if (!hasExplicitPatterns) {
    return { ok: true, checkedTests: 0, checkedGlobs: 0, violations: [] }
  }

  for (const rel of allTests) {
    const mirror = dotPulkMirrorTestPath(rel)
    if (
      covered.has(rel) ||
      (mirror !== undefined && covered.has(mirror)) ||
      hasOptInLaneMarker(rootDir, rel)
    ) {
      continue
    }
    violations.push({
      rule: 'orphaned-test-file',
      path: rel,
      message: `Orphaned test file "${rel}" is not collected by any declared test/cover script in package.json.`,
    })
  }

  return {
    ok: violations.length === 0,
    checkedTests: allTests.length,
    checkedGlobs,
    violations: violations.map(v => ({
      fixCommand: 'node packages/check/codify/checks/test-wiring.mts --json',
      fix: {
        command: [
          'node',
          'packages/check/codify/checks/test-wiring.mts',
          '--json',
        ],
        safe: false,
      },
      ...v,
    })),
  }
}

export function runCheckTestWiringCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const summary = checkTestWiring(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    console.log(
      `Test wiring check passed (${summary.checkedTests} test file(s), ${summary.checkedGlobs} declared target(s) verified).`,
    )
  } else {
    for (const v of summary.violations) {
      const where = v.script ? ` (${v.script})` : ''
      console.error(`FAIL [${v.rule}] ${v.path}${where}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Verify every test file under test/ and .pulk/scripts/ is collected by a declared package.json test/cover script and no test glob is barren',
  help: 'Usage: node packages/check/codify/checks/test-wiring.mts [--json]',
  json: 'native',
  intents: [
    'check orphaned tests',
    'verify test wiring',
    'audit test glob coverage',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckTestWiringCli, SCRIPT_META)
}

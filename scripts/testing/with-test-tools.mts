import {
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import { GLOB_META_RE } from '../../packages/check/codify/patterns.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const sourceFallbackHook = pathToFileURL(
  path.join(root, 'scripts/testing/node-modules-source-fallback.mts'),
).href

const MISE_COMMAND_WRAPPERS_RE = /(?:^|\/)mise\/command-wrappers\/bin\/?$/iu
const PG_SHIM_TARGET_RE = /(?:^|\/)pg\/shims(?:\/|$)/iu
const NODE_VALUE_FLAGS = new Set([
  '-C',
  '-r',
  ...['conditions', 'import', 'require', 'loader'].map(k => `--${k}`),
  ...[
    'name-pattern',
    'skip-pattern',
    'reporter',
    'reporter-destination',
    'shard',
    'concurrency',
    'timeout',
    'coverage-include',
    'coverage-exclude',
    'coverage-lines',
    'coverage-branches',
    'coverage-functions',
  ].map(k => `--test-${k}`),
])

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

export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//u, '')
  return new RegExp(`^${globBodyToRegExpSource(normalized)}$`, 'u')
}

function globBaseDir(pattern: string): string {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//u, '')
  const segments = normalized.split('/')
  const prefix: string[] = []
  for (const segment of segments) {
    if (GLOB_META_RE.test(segment)) {
      break
    }
    prefix.push(segment)
  }
  return prefix.length > 0 ? prefix.join('/') : '.'
}

function resolveWalkKind(
  entry: {
    isDirectory(): boolean
    isFile(): boolean
    isSymbolicLink(): boolean
  },
  absPath: string,
): 'dir' | 'file' | undefined {
  if (entry.isDirectory()) {
    return 'dir'
  }
  if (entry.isFile()) {
    return 'file'
  }
  if (!entry.isSymbolicLink()) {
    return undefined
  }
  try {
    const targetStat = statSync(absPath)
    if (targetStat.isDirectory()) {
      return 'dir'
    }
    return targetStat.isFile() ? 'file' : undefined
  } catch {
    return undefined
  }
}

function walkFiles(cwd: string, relBase: string): string[] {
  const startAbs = path.resolve(cwd, relBase)
  if (!existsSync(startAbs)) {
    return []
  }
  const results: string[] = []
  const visitedDirs = new Set<string>()
  try {
    visitedDirs.add(realpathSync(startAbs))
  } catch {
    visitedDirs.add(startAbs)
  }
  const stack: Array<{ abs: string; rel: string }> = [
    { abs: startAbs, rel: relBase === '.' ? '' : relBase },
  ]
  while (stack.length > 0) {
    const current = stack.pop()!
    let entries
    try {
      entries = readdirSync(current.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') {
        continue
      }
      const nextRel = current.rel ? `${current.rel}/${entry.name}` : entry.name
      const nextAbs = path.join(current.abs, entry.name)
      const kind = resolveWalkKind(entry, nextAbs)
      if (kind === 'dir') {
        let realDir = nextAbs
        try {
          realDir = realpathSync(nextAbs)
        } catch {
          // Keep unresolved path when realpath fails.
        }
        if (!visitedDirs.has(realDir)) {
          visitedDirs.add(realDir)
          stack.push({ abs: nextAbs, rel: nextRel })
        }
      } else if (kind === 'file') {
        results.push(nextRel)
      }
    }
  }
  return results
}

export function expandTestGlob(pattern: string, cwd = root): string[] {
  const base = globBaseDir(pattern)
  const matcher = globToRegExp(pattern)
  const candidates = walkFiles(cwd, base)
  return candidates.filter(rel => matcher.test(rel)).toSorted()
}

function addMatchedTestArg(
  arg: string,
  cwd: string,
  seenFiles: Set<string>,
  positiveFiles: string[],
): void {
  if (!GLOB_META_RE.test(arg)) {
    const normalized = arg.replaceAll('\\', '/').replace(/^\.\//u, '')
    if (!seenFiles.has(normalized)) {
      seenFiles.add(normalized)
      positiveFiles.push(arg)
    }
    return
  }
  const matched = expandTestGlob(arg, cwd)
  if (matched.length === 0) {
    throw new Error(`Test glob matched no files: ${arg}`)
  }
  for (const file of matched) {
    if (!seenFiles.has(file)) {
      seenFiles.add(file)
      positiveFiles.push(file)
    }
  }
}

export function expandTestGlobArgs(
  args: readonly string[],
  cwd = root,
): string[] {
  if (!args.includes('--test')) {
    return [...args]
  }
  const output: string[] = []
  const passthroughArgs: string[] = []
  const positiveFiles: string[] = []
  const seenFiles = new Set<string>()
  const excludeMatchers: RegExp[] = []
  let skipNextValue = false
  let hasPositionalFiles = false

  for (let i = 0, { length } = args; i < length; i += 1) {
    const arg = args[i]!
    if (skipNextValue) {
      output.push(arg)
      skipNextValue = false
    } else if (arg === '--') {
      passthroughArgs.push(...args.slice(i))
      break
    } else if (arg.startsWith('-')) {
      output.push(arg)
      skipNextValue = NODE_VALUE_FLAGS.has(arg)
    } else if (arg.startsWith('!')) {
      const rawPattern = arg.slice(1)
      if (rawPattern) {
        excludeMatchers.push(globToRegExp(rawPattern))
      }
    } else {
      hasPositionalFiles = true
      addMatchedTestArg(arg, cwd, seenFiles, positiveFiles)
    }
  }

  if (!hasPositionalFiles) {
    return [...output, ...passthroughArgs]
  }
  const finalFiles =
    excludeMatchers.length > 0
      ? positiveFiles.filter(file => {
          const normalized = file.replaceAll('\\', '/').replace(/^\.\//u, '')
          return !excludeMatchers.some(re => re.test(normalized))
        })
      : positiveFiles
  if (finalFiles.length === 0) {
    throw new Error('All matched test files were excluded by negation globs')
  }
  return [...output, ...finalFiles, ...passthroughArgs]
}

function isRecursiveMiseWrapperDir(dir: string): boolean {
  const normalized = dir.replaceAll('\\', '/')
  if (!MISE_COMMAND_WRAPPERS_RE.test(normalized)) {
    return false
  }
  try {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry)
      if (!lstatSync(full).isSymbolicLink()) {
        continue
      }
      const target = readlinkSync(full).replaceAll('\\', '/')
      if (PG_SHIM_TARGET_RE.test(target)) {
        return true
      }
    }
  } catch {
    return false
  }
  return false
}

export function sanitizePathForTests(
  rawPath: string | undefined,
): string | undefined {
  if (!rawPath) {
    return rawPath
  }
  const entries = rawPath.split(path.delimiter)
  const filtered = entries.filter(
    entry => !entry || !isRecursiveMiseWrapperDir(entry),
  )
  return filtered.length === entries.length
    ? rawPath
    : filtered.join(path.delimiter)
}

function buildTestToolsEnv(
  rollDown: string,
  vitest: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PULK_ROLLDOWN_MODULE: rollDown,
    PULK_VITEST_DIR: vitest,
  }
  const sanitizedPath = sanitizePathForTests(process.env.PATH)
  if (sanitizedPath !== undefined) {
    env.PATH = sanitizedPath
  }
  return env
}

export function runWithTestTools(args = process.argv.slice(2)): number {
  if (args.length === 0) {
    throw new Error('Provide a Node test command')
  }

  const rollDown = path.resolve(
    process.env.PULK_ROLLDOWN_MODULE ||
      path.join(root, 'node_modules/rolldown/dist/index.mjs'),
  )
  const vitest = path.resolve(
    process.env.PULK_VITEST_DIR || path.join(root, 'node_modules/vitest'),
  )
  const requiredPaths = [
    rollDown,
    path.join(vitest, 'vitest.mjs'),
    path.resolve(vitest, '../@vitest/coverage-v8/dist/provider.js'),
  ]
  for (const requiredPath of requiredPaths) {
    if (!existsSync(requiredPath)) {
      throw new Error(`Missing test tool file: ${requiredPath}`)
    }
  }

  const hasSourceCondition =
    args.some(
      (arg, index) =>
        arg === '--conditions=source' ||
        arg === '-C=source' ||
        ((arg === '--conditions' || arg === '-C') &&
          args[index + 1] === 'source'),
    ) ||
    /(?:^|\s)(?:--conditions|-C)(?:=|\s+)source(?:\s|$)/u.test(
      process.env.NODE_OPTIONS ?? '',
    )
  const hasSourceFallbackHook =
    args.some(arg => arg.includes('node-modules-source-fallback.mts')) ||
    (process.env.NODE_OPTIONS ?? '').includes(
      'node-modules-source-fallback.mts',
    )
  const expandedArgs = expandTestGlobArgs(args, root)
  const nodeArgs = [
    ...(hasSourceCondition ? [] : ['--conditions=source']),
    ...(hasSourceFallbackHook ? [] : [`--import=${sourceFallbackHook}`]),
    ...expandedArgs,
  ]

  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: root,
    env: buildTestToolsEnv(rollDown, vitest),
    stdio: 'inherit',
  })
  if (result.error) {
    throw result.error
  }
  return result.status ?? 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run a Node test or coverage script with Pulk source-condition and rolldown/vitest tool paths preconfigured',
  help: 'Usage: node scripts/testing/with-test-tools.mts <node-args...>',
  mutates: false,
  passthroughArgs: true,
  json: 'result',
  intents: ['run node tests with test tools', 'wrap test command with tools'],
}

if (isMainModule(import.meta.url)) {
  runMain(() => runWithTestTools(process.argv.slice(2)), SCRIPT_META)
}

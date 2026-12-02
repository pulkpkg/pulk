/**
 * @file Static source detector for Node.js / TypeScript fork-bomb and runaway
 *   worker-pool hazards. Shared by `checks/code-hygiene.mts` (repository scan)
 *   and `hook/shell.mts` (PreToolUse file-write blocker).
 *   Catches:
 *
 *   1. `self-fork-bomb`: Passing the current module (`import.meta.url`,
 *      `import.meta.filename`, `__filename`, `process.argv[1]`) into `fork()`,
 *      `spawn()`, `spawnSync()`, `execFile()`, `execFileSync()`, or `new
 *      Worker()`, or calling `cluster.fork()` without a `cluster.isPrimary` /
 *      `cluster.isMaster` guard in the same file.
 *   2. `excessive-worker-pool-cap`: Sizing a worker/process pool via
 *      `Math.min(...)` against `availableParallelism()` or `cpus().length` with
 *      a literal cap >= 8 instead of `clampSafeWorkerCount()` (cap <= 4).
 */

export type ForkBombRuleId = 'self-fork-bomb' | 'excessive-worker-pool-cap'

export interface ForkBombViolation {
  readonly file: string
  readonly line: number
  readonly rule: ForkBombRuleId
  readonly message: string
}

export const FORK_BOMB_PREFILTER_RE =
  /\b(?:fork|spawn|spawnSync|execFile|execFileSync|Worker)\s*\(|availableParallelism|cpus\s*\(\s*\)\s*\.length/u

const SELF_SPAWN_CALL_RE =
  /\b(?:fork|spawn|spawnSync|execFile|execFileSync)\s*\(\s*(?:new\s+URL\s*\(\s*import\.meta\.url\s*\)|fileURLToPath\s*\(\s*import\.meta\.url\s*\)|import\.meta\.(?:url|filename)\b|__filename\b|process\.argv\[1\])/gu

const SELF_WORKER_CALL_RE =
  /\bnew\s+Worker\s*\(\s*(?:new\s+URL\s*\(\s*import\.meta\.url\s*\)|fileURLToPath\s*\(\s*import\.meta\.url\s*\)|import\.meta\.(?:url|filename)\b|__filename\b|process\.argv\[1\])/gu

const CLUSTER_FORK_RE = /\bcluster\.fork\s*\(/gu
const CLUSTER_PRIMARY_GUARD_RE = /\bcluster\.(?:isPrimary|isMaster)\b/u

const EXCESSIVE_POOL_CAP_FWD_RE =
  /\bMath\.min\s*\(\s*(?:[\w$]+\.)?(?:availableParallelism\s*\(\s*\)|cpus\s*\(\s*\)\s*\.length)\s*,\s*([89]|[1-9]\d+)\b/gu

const EXCESSIVE_POOL_CAP_REV_RE =
  /\bMath\.min\s*\(\s*([89]|[1-9]\d+)\s*,\s*(?:[\w$]+\.)?(?:availableParallelism\s*\(\s*\)|cpus\s*\(\s*\)\s*\.length)/gu

const DEPTH_GUARD_BYPASS_RE =
  /\/\/\s*fork-bomb-guard:\s*depth-checked\b[\s\S]*\b(?:assertForkDepth|PULK_FORK_DEPTH)\b|\b(?:assertForkDepth|PULK_FORK_DEPTH)\b[\s\S]*\/\/\s*fork-bomb-guard:\s*depth-checked\b/u

const POOL_CAP_BYPASS_RE = /\/\/\s*fork-bomb-guard:\s*benchmark-isolated\b/u

const MONITORED_CODE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/u

function lineAtOffset(text: string, offset: number): number {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1
    }
  }
  return line
}

function isLineCommentedOut(text: string, offset: number): boolean {
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1
  const prefix = text.slice(lineStart, offset).trimStart()
  return prefix.startsWith('//') || prefix.startsWith('*')
}

export function isForkBombMonitoredPath(relPath: string): boolean {
  if (!MONITORED_CODE_EXT_RE.test(relPath)) {
    return false
  }
  if (
    relPath.includes('/node_modules/') ||
    relPath.startsWith('node_modules/') ||
    relPath.includes('/upstream/') ||
    relPath.startsWith('upstream/') ||
    relPath.includes('.generated.')
  ) {
    return false
  }
  return true
}

function collectPatternHits(
  text: string,
  pattern: RegExp,
  relPath: string,
  rule: ForkBombRuleId,
  message: string,
  out: ForkBombViolation[],
): void {
  pattern.lastIndex = 0
  let match = pattern.exec(text)
  while (match !== null) {
    if (!isLineCommentedOut(text, match.index)) {
      out.push({
        file: relPath,
        line: lineAtOffset(text, match.index),
        rule,
        message,
      })
    }
    match = pattern.exec(text)
  }
}

export function checkForkBombText(
  relPath: string,
  text: string,
): ForkBombViolation[] {
  if (!isForkBombMonitoredPath(relPath) || !FORK_BOMB_PREFILTER_RE.test(text)) {
    return []
  }

  const violations: ForkBombViolation[] = []

  if (!DEPTH_GUARD_BYPASS_RE.test(text)) {
    const selfForkMsg =
      'Self-spawning the current module (`import.meta.url` / `__filename` / `process.argv[1]`) risks an exponential fork bomb when combined with `isMainModule`; move worker code into a dedicated `*.worker.mts` module with no CLI entrypoint (or enforce `assertForkDepth()` from `.pulk/scripts/process/fork-guard.mts`).'
    collectPatternHits(
      text,
      SELF_SPAWN_CALL_RE,
      relPath,
      'self-fork-bomb',
      selfForkMsg,
      violations,
    )
    collectPatternHits(
      text,
      SELF_WORKER_CALL_RE,
      relPath,
      'self-fork-bomb',
      selfForkMsg,
      violations,
    )
    if (CLUSTER_FORK_RE.test(text) && !CLUSTER_PRIMARY_GUARD_RE.test(text)) {
      collectPatternHits(
        text,
        CLUSTER_FORK_RE,
        relPath,
        'self-fork-bomb',
        '`cluster.fork()` without a `cluster.isPrimary` guard spawns workers recursively; guard with `if (cluster.isPrimary)`.',
        violations,
      )
    }
  }

  if (!POOL_CAP_BYPASS_RE.test(text)) {
    const capMsg =
      'Worker/process pool cap >= 8 against `availableParallelism()` / `cpus().length` can saturate CPU, RAM, and disk I/O; use `clampSafeWorkerCount()` from `.pulk/scripts/process/fork-guard.mts` (cap <= 4, default 2).'
    collectPatternHits(
      text,
      EXCESSIVE_POOL_CAP_FWD_RE,
      relPath,
      'excessive-worker-pool-cap',
      capMsg,
      violations,
    )
    collectPatternHits(
      text,
      EXCESSIVE_POOL_CAP_REV_RE,
      relPath,
      'excessive-worker-pool-cap',
      capMsg,
      violations,
    )
  }

  return violations
}

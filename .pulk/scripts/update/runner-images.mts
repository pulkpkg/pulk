import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { spawn } from './process.mts'
import { errorMessage } from '../errors/message.mts'
import { REPO_ROOT } from '../paths.mts'
import { SOAK_DAYS } from '../constants/soak.mts'
import {
  parseRunnerImageReleases,
  planRunnerImagePolicy,
} from '../github/runner-images.mts'
import type {
  RunnerImagePolicy,
  RunnerImageRelease,
} from '../github/runner-images.mts'
import { planRunnerWorkflowChanges } from '../github/runner-workflows.mts'
import type { RunnerWorkflowChange } from '../github/runner-workflows.mts'
import {
  getScriptArgs,
  getScriptLogger,
  scriptStdio,
} from '../process/script-output.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'
import { assertKnownFlags, isDryRun, requireSoakDays } from './shared.mts'

function collectWorkflowYamlFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) {
    return out
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      collectWorkflowYamlFiles(abs, out)
    } else if (entry.isFile() && /\.ya?ml$/u.test(entry.name)) {
      out.push(abs)
    }
  }
  return out
}

function buildRoleLabelMap(
  before: RunnerImagePolicy,
  after: RunnerImagePolicy,
): Map<string, string> {
  const map = new Map<string, string>()
  for (const [roleName, nextRole] of Object.entries(after.roles)) {
    const prevRole = before.roles[roleName]
    const candidates = new Set<string>([
      ...(prevRole ? [prevRole.label, ...prevRole.aliases, ...(prevRole.previousLabels ?? [])] : []),
      ...nextRole.aliases,
      ...(nextRole.previousLabels ?? []),
    ])
    candidates.delete(nextRole.label)
    for (const oldLabel of candidates) {
      if (oldLabel && oldLabel !== nextRole.label) {
        map.set(oldLabel, nextRole.label)
      }
    }
  }
  return map
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function rewriteRunnerLabelsInWorkflow(
  source: string,
  labelMap: ReadonlyMap<string, string>,
): string {
  if (labelMap.size === 0) {
    return source
  }
  let output = source
  for (const [oldLabel, newLabel] of labelMap.entries()) {
    const escaped = escapeRegexLiteral(oldLabel)
    // Replace exact runner scalar values on runs-on / runner lines or quoted expressions.
    output = output.replace(
      new RegExp(
        `(^\\s*(?:runs-on|runner)\\s*:\\s*['"]?)${escaped}(['"]?\\s*(?:#.*)?$)`,
        'gmu',
      ),
      `$1${newLabel}$2`,
    )
    output = output.replace(
      new RegExp(`(['"])${escaped}\\1`, 'gu'),
      match => `${match[0]}${newLabel}${match[0]}`,
    )
  }
  return output
}

export function planSyncAllRunnerChanges(
  root: string,
  before: RunnerImagePolicy,
  after: RunnerImagePolicy,
  existingChanges: RunnerWorkflowChange[] | ReadonlySet<string>,
): RunnerWorkflowChange[] {
  const labelMap = buildRoleLabelMap(before, after)
  if (labelMap.size === 0) {
    return []
  }
  const seen = new Set<string>(
    existingChanges instanceof Set
      ? existingChanges
      : existingChanges.map(c => c.file),
  )
  // Also rewrite any additional runner labels in files already planned by
  // `planRunnerWorkflowChanges` so multi-job workflows are synced atomically.
  if (Array.isArray(existingChanges)) {
    for (const change of existingChanges) {
      const updated = rewriteRunnerLabelsInWorkflow(change.after, labelMap)
      if (updated !== change.after) {
        change.after = updated
      }
    }
  }
  const changes: RunnerWorkflowChange[] = []
  const extraDirs = [
    path.join(root, '.github/workflows'),
    path.join(root, 'packages/ship/github/workflows'),
    path.join(root, 'template'),
  ]
  for (const dir of extraDirs) {
    for (const file of collectWorkflowYamlFiles(dir)) {
      if (seen.has(file)) {
        continue
      }
      if (
        dir.endsWith('template') &&
        !file.replaceAll('\\', '/').includes('/.github/workflows/')
      ) {
        continue
      }
      seen.add(file)
      const source = readFileSync(file, 'utf8')
      const updated = rewriteRunnerLabelsInWorkflow(source, labelMap)
      if (updated !== source) {
        changes.push({ file, before: source, after: updated })
      }
    }
  }

  const variablesPath = path.join(root, '.pulk/scripts/github/ci/variables.json')
  if (existsSync(variablesPath) && !seen.has(variablesPath)) {
    const raw = readFileSync(variablesPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    let mutated = false
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === 'string' && labelMap.has(val)) {
        parsed[key] = labelMap.get(val)!
        mutated = true
      }
    }
    if (mutated) {
      changes.push({
        file: variablesPath,
        before: raw,
        after: `${JSON.stringify(parsed, null, 2)}\n`,
      })
    }
  }
  return changes
}

export interface RunnerImageMetadata {
  readme: string
  releases: RunnerImageRelease[]
}

export async function fetchRunnerImageMetadata(): Promise<RunnerImageMetadata> {
  const outputs = await Promise.all([
    spawn('gh', ['api', 'repos/actions/runner-images/readme'], {
      stdio: scriptStdio(['ignore', 'pipe', 'pipe']),
      stdioString: true,
    }),
    spawn(
      'gh',
      [
        'api',
        '--paginate',
        '--slurp',
        'repos/actions/runner-images/releases?per_page=100',
      ],
      { stdio: scriptStdio(['ignore', 'pipe', 'pipe']), stdioString: true },
    ),
  ])
  const readme = JSON.parse(String(outputs[0].stdout)) as {
    encoding?: string | undefined
    content?: string | undefined
  }
  if (readme.encoding !== 'base64' || typeof readme.content !== 'string') {
    throw new Error(
      'Runner README response is invalid. Where: GitHub API. Saw no base64 content; wanted the advertised-label table. Fix: verify GitHub access and retry.',
    )
  }
  const pages: unknown = JSON.parse(String(outputs[1].stdout))
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) {
    throw new Error(
      'Runner release pages are invalid. Where: GitHub API. Saw invalid pagination; wanted complete release arrays. Fix: verify GitHub access and retry.',
    )
  }
  return {
    readme: Buffer.from(readme.content, 'base64').toString('utf8'),
    releases: parseRunnerImageReleases(pages.flat()),
  }
}

export async function updateRunnerImages(config: {
  readonly root: string
  readonly argv: readonly string[]
  readonly fetchMetadata?: (() => Promise<RunnerImageMetadata>) | undefined
  readonly now?: number | undefined
}): Promise<{ changed: string[]; skipped: string[]; dryRun: boolean }> {
  assertKnownFlags(config.argv, {
    boolean: ['--sync-all'],
    value: ['--soak-days'],
  })
  const soakDays = config.argv.some(
    arg => arg === '--soak-days' || arg.startsWith('--soak-days='),
  )
    ? requireSoakDays(config.argv, 'update/runner-images')
    : SOAK_DAYS
  const dryRun = isDryRun(config.argv)
  const syncAll = config.argv.includes('--sync-all')
  const authorityRoot = existsSync(
    path.join(config.root, 'template/base/universal'),
  )
    ? path.join(config.root, 'template/base/universal')
    : config.root
  const policyPath = path.join(
    authorityRoot,
    '.github/actions/pulk/shared/runner-images.json',
  )
  const original = readFileSync(policyPath, 'utf8')
  const policy = JSON.parse(original) as RunnerImagePolicy
  if (
    policy.schemaVersion !== 1 ||
    !Array.isArray(policy.locations) ||
    !policy.roles
  ) {
    throw new Error(
      'Runner policy is invalid. Where: runner-images.json. Saw an unsupported schema; wanted version 1 with roles and locations. Fix: restore the canonical runner policy.',
    )
  }
  const metadata = await (config.fetchMetadata ?? fetchRunnerImageMetadata)()
  const planned = planRunnerImagePolicy({
    ...metadata,
    policy,
    now: config.now ?? Date.now(),
    soakDays,
  })
  const changes = planRunnerWorkflowChanges(config.root, policy, planned.policy)
  if (syncAll) {
    changes.push(
      ...planSyncAllRunnerChanges(config.root, policy, planned.policy, changes),
    )
  }
  const updated = JSON.stringify(planned.policy, null, 2) + '\n'
  if (JSON.stringify(policy) !== JSON.stringify(planned.policy)) {
    changes.push({ file: policyPath, before: original, after: updated })
  }
  for (const change of changes) {
    if (readFileSync(change.file, 'utf8') !== change.before) {
      throw new Error(
        `Runner update encountered a concurrent edit. Where: ${change.file}. Saw changed bytes; wanted the reviewed plan. Fix: rerun after coordinating the writer.`,
      )
    }
  }
  if (!dryRun) {
    for (const change of changes) {
      writeFileSync(change.file, change.after)
    }
  }
  return {
    changed: changes.map(change => path.relative(config.root, change.file)),
    skipped: planned.skipped,
    dryRun,
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  const logger = getScriptLogger()
  try {
    const result = await updateRunnerImages({ root: REPO_ROOT, argv })
    logger.info(JSON.stringify(result))
    return 0
  } catch (error) {
    logger.error(errorMessage(error))
    return 1
  }
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'pins managed hosted runner roles to advertised stable OS labels after the release soak',
  help: 'Usage: node .pulk/scripts/update/runner-images.mts [--soak-days <n>] [--sync-all] [--dry-run]\nUpdates managed runner roles by default. Pass --sync-all to atomically sync repo, packages/ship, variables.json, and template workflows.',
  json: 'result',
  intents: [
    'update github actions runner images',
    'pin hosted ci runner os labels',
    'sync runner images across repo ship variables and templates',
  ],
  mutates: true,
  recipes: [
    {
      intent: 'sync runner images across repo ship variables and templates',
      args: ['--sync-all'],
      mutates: true,
      describe:
        'Atomically sync managed runner OS labels across repo workflows, packages/ship, variables.json, and template/',
    },
    {
      intent: 'preview atomic runner image sync dry run',
      args: ['--sync-all', '--dry-run'],
      mutates: false,
      describe:
        'Preview runner OS label changes across repo, packages/ship, variables.json, and template/ without writing',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(getScriptArgs()), SCRIPT_META)
}

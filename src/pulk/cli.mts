import { setupResults } from './wizard/result.mts'
import { canUseVisual } from './wizard/model.mts'
import { launchSetup } from './wizard/launch.mts'
import { shouldSkipRuntimeNodeVersionCheck } from './runtime/target.mts'
import * as constructs from '@optique/core/constructs'
import * as primitives from '@optique/core/primitives'
import * as modifiers from '@optique/core/modifiers'
import * as values from '@optique/core/valueparser'
import * as facade from '@optique/core/facade'
import * as messages from '@optique/core/message'
import { detectAgent } from '../../packages/pasta/src/detect-agent.mts'
import { createInterface } from 'node:readline/promises'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { configSchema, DISTRIBUTION, SOURCE } from './catalog.mts'
import type { PlanProposal } from './plan.mts'
import { plan, apply, summary } from './plan.mts'
import { snapshotPlan, buildSnapshot } from './snapshot.mts'
import { codemodPlan, applyCodemod } from './codemod.mts'
import { atomicWrite, contents, json } from './files.mts'
import { startGuide, guideTasks } from './guide.mts'
import { agentsPlan, applyAgents } from './agents.mts'
import { mapLegacySettings } from './legacy-settings.mts'
import { callDaemon, daemonStatus, startDaemon, stopDaemon } from './daemon.mts'
import { discoverRepositoryContexts } from './context.mts'
import type { DirectSkillOptions } from './direct-skills.mts'
import { DIRECT_SKILL_TASKS, runDirectSkill } from './direct-skills.mts'
import { LOGIN_TARGETS, runLogin } from './login.mts'
import { pathValue } from './path.mts'
import type { Interface as ReadlineInterface } from 'node:readline/promises'
const { object, or } = constructs
const { command, constant, option, argument, flag } = primitives
const { optional, multiple, withDefault } = modifiers
const { string, choice } = values
const { message } = messages
const DONE = Symbol('done')
const agents = ['claude', 'codex', 'copilot', 'cursor', 'gemini'] as const
const common = () => ({
  root: withDefault(
    option('--root', pathValue({ type: 'directory' })),
    process.cwd(),
  ),
  json: withDefault(flag('--json'), false),
})
const writing = () => ({
  dryRun: withDefault(flag('--dry-run'), false),
})
export function parser() {
  return or(
    or(
      command(
        'codemods',
        object({
          task: constant('codemods'),
          json: withDefault(flag('--json'), false),
        }),
        {
          description: message`List function snippets for copy-and-paste insertion.`,
        },
      ),
      command(
        'codemod',
        object({
          task: constant('codemod'),
          ...common(),
          ...writing(),
          name: argument(string()),
          file: option('--file', pathValue({ type: 'file' })),
        }),
        { description: message`Paste a function at a pulk:inline marker.` },
      ),
      command(
        'catalog',
        object({
          task: constant('catalog'),
          status: withDefault(
            option('--status', choice(['active', 'archived', 'all'])),
            'active',
          ),
          json: withDefault(flag('--json'), false),
        }),
        { description: message`List available snippets.` },
      ),
      command('contexts', object({ task: constant('contexts'), ...common() }), {
        description: message`Detect repository language contexts without writing files.`,
      }),
      command(
        'login',
        object({
          task: constant('login'),
          target: optional(argument(choice(LOGIN_TARGETS))),
          root: withDefault(
            option('--root', pathValue({ type: 'directory' })),
            process.cwd(),
          ),
          npm: withDefault(flag('--npm'), false),
        }),
        {
          description: message`Sign in to npm, GitHub (gh), or Cargo via browser auth.`,
        },
      ),
      command('inspect', object({ task: constant('inspect'), ...common() }), {
        description: message`Inspect a repository without changing it.`,
      }),
      command('guide', object({ task: constant('guide'), ...common() }), {
        description: message`Open the guided Pulk task menu.`,
      }),
      command(
        'agents',
        object({
          task: constant('agents'),
          ...common(),
          ...writing(),
          source: optional(option('--source', pathValue({ type: 'any' }))),
        }),
        {
          description: message`Preview or export personal instructions to .pulk with an optional AGENTS.md pointer.`,
        },
      ),
      command(
        'migrate-settings',
        object({
          task: constant('migrate-settings'),
          ...common(),
          ...writing(),
          source: optional(
            option(
              '--source',
              pathValue({ type: 'file', extensions: ['.json'] }),
            ),
          ),
        }),
        {
          description: message`Preview or import validated settings into .pulk/config.json.`,
        },
      ),
      command(
        'inline',
        object({
          task: constant('inline'),
          ...common(),
          ...writing(),
          ids: multiple(argument(string())),
        }),
        {
          description: message`Generate selected snippets and their dependencies.`,
        },
      ),
    ),
    or(
      command(
        'setup',
        object({
          task: constant('setup'),
          ...common(),
          ...writing(),
          snippets: optional(option('--snippets', string())),
          presets: optional(option('--presets', string())),
          agent: optional(option('--agent', choice(agents))),
          snapshot: withDefault(flag('--snapshot'), false),
          githubCoverage: withDefault(flag('--github-coverage'), false),
          home: optional(option('--home', pathValue({ type: 'directory' }))),
        }),
        { description: message`Choose repository tools in the setup wizard.` },
      ),
      command(
        'snapshot',
        object({
          task: constant('snapshot'),
          ...common(),
          ...writing(),
          home: optional(option('--home', pathValue({ type: 'directory' }))),
        }),
        {
          description: message`Build a V8 hook snapshot for faster hook startup.`,
        },
      ),
      command(
        'jouet',
        object({
          task: constant('jouet'),
          ...common(),
          ...writing(),
          agent: option('--agent', choice(agents)),
        }),
        { description: message`Install verified Jouet hooks for an agent.` },
      ),
      command(
        'install',
        object({
          task: constant('install'),
          ...writing(),
          home: optional(option('--home', pathValue({ type: 'directory' }))),
          json: withDefault(flag('--json'), false),
        }),
        { description: message`Create a user-local Pulk command.` },
      ),
      command(
        'daemon',
        object({
          task: constant('daemon'),
          action: argument(choice(['start', 'status', 'stop'])),
          home: optional(option('--home', pathValue({ type: 'directory' }))),
          json: withDefault(flag('--json'), false),
        }),
        {
          description: message`Start, inspect, or stop the shared local runtime.`,
        },
      ),
      command(
        'tidy',
        object({
          task: constant('tidy'),
          ...common(),
          ...writing(),
          repo: optional(option('--repo', string())),
        }),
        {
          description: message`Sweep untracked OS/editor junk directly without an LLM.`,
        },
      ),
      command(
        'spend',
        object({
          task: constant('spend'),
          ...common(),
          action: withDefault(
            argument(choice(['usage', 'report', 'forecast'])),
            'usage',
          ),
          harness: optional(
            option('--harness', choice(['claude', 'codex', 'unknown'])),
          ),
        }),
        {
          description: message`Inspect AI spend, quota usage, or forecasts directly without an LLM.`,
        },
      ),
      command(
        'map',
        object({
          task: constant('map'),
          ...common(),
          targets: multiple(argument(string())),
        }),
        {
          description: message`Emit a token-cheap symbol map directly without an LLM.`,
        },
      ),
      command(
        'audit',
        object({
          task: constant('audit'),
          ...common(),
          kind: argument(choice(['gha'])),
          pulk: withDefault(flag('--pulk'), false),
          targets: withDefault(multiple(argument(string())), []),
        }),
        {
          description: message`Run deterministic repository audits (e.g. audit gha) directly without an LLM.`,
        },
      ),
    ),
  )
}
type CliOptions = Record<string, unknown> & {
  readonly task: string
  readonly root?: string | undefined
  readonly json?: boolean | undefined
  readonly dryRun?: boolean | undefined
  readonly home?: string | undefined
  readonly source?: string | undefined
  readonly name?: string | undefined
  readonly file?: string | undefined
  readonly status?: string | undefined
  readonly action?: string | undefined
  readonly agent?: string | undefined
  readonly ids?: readonly string[] | undefined
  readonly snippets?: string | undefined
  readonly presets?: string | undefined
  readonly snapshot?: boolean | undefined
  readonly githubCoverage?: boolean | undefined
}

function print(value: unknown, asJson: boolean | undefined): void {
  console.log(
    asJson
      ? json(value).trimEnd()
      : typeof value === 'string'
        ? value
        : json(value).trimEnd(),
  )
}
function showPlan(proposal: PlanProposal, asJson: boolean | undefined): void {
  if (asJson) {
    return print(summary(proposal), true)
  }
  console.log(`Pulk / ${proposal.root}`)
  for (const change of proposal.changes) {
    console.log(`  ${change.status.padEnd(10)} ${change.file}`)
  }
}
function gitRoot(root: string): string {
  const result = spawnSync(
    'git',
    ['-C', root, 'rev-parse', '--show-toplevel'],
    { encoding: 'utf8' },
  )
  if (result.error || result.status !== 0) {
    throw new Error('Choose a Git working tree with --root')
  }
  return realpathSync(result.stdout.trim())
}
function loginRoot(root: string): string {
  try {
    return gitRoot(root)
  } catch {
    return realpathSync(path.resolve(root))
  }
}
function jouet(
  root: string,
  agent: string,
  dryRun: boolean,
  asJson: boolean | undefined,
): void {
  const jouetCjs = path.join(SOURCE, 'scripts/setup/jouet.cjs')
  const jouetEntry = existsSync(jouetCjs)
    ? jouetCjs
    : path.join(SOURCE, 'scripts/setup/jouet.mts')
  const args = [jouetEntry, '--root', root, '--agent', agent]
  if (dryRun) {
    args.push('--dry-run')
  }
  if (asJson) {
    args.push('--json')
  }
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' })
  if (result.error || result.status !== 0) {
    throw new Error(
      `Jouet setup failed: ${result.error?.message || result.signal || result.status}`,
    )
  }
}
export function wizardGroupStatus(
  current: ReadonlySet<string>,
  ids: readonly string[],
): 'Ready' | 'Setup needed' {
  return ids.every(id => current.has(id)) ? 'Ready' : 'Setup needed'
}
export function snapshotRequested(answer: string): boolean {
  return /^y(es)?$/i.test(answer.trim())
}
export async function chooseSnapshot(
  ids: readonly string[],
  prompt: Pick<ReadlineInterface, 'question'>,
): Promise<boolean> {
  return (
    ids.includes('hook/check') &&
    snapshotRequested(
      await prompt.question(
        'Build a local V8 snapshot for hook startup? [y/N] ',
      ),
    )
  )
}
async function wizard(root: string): Promise<{
  ids: string[]
  agent?: string | undefined
  snapshot?: boolean | undefined
  githubCoverage?: boolean | undefined
  prompt?: ReadlineInterface | undefined
} | null> {
  if (canUseVisual()) {
    return launchSetup([...plan(root).snippets]) as Promise<{
      ids: string[]
      agent?: string | undefined
      snapshot?: boolean | undefined
      githubCoverage?: boolean | undefined
    } | null>
  }
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  })
  try {
    console.log(
      `Pulk / Setup wizard\n${root}\nChoose only the tools this repository needs.`,
    )
    const groups: ReadonlyArray<readonly [string, readonly string[]]> = [
      [
        'Utilities',
        [
          'utility/sha256',
          'utility/read-json',
          'utility/run',
          'utility/arrays/unique',
        ],
      ],
      ['GitHub Actions', ['action/check', 'action/debug']],
      ['Editor settings', ['settings/editorconfig']],
      ['Rust settings', ['settings/rustfmt', 'settings/clippy']],
      ['C++ settings', ['settings/clang-format', 'settings/clang-tidy']],
      ['Go settings', ['settings/golangci']],
      ['Check runner', ['hook/check']],
    ]
    const current = new Set(plan(root).snippets)
    for (let index = 0, { length } = groups; index < length; index += 1) {
      const [name, ids] = groups[index]!
      console.log(`${index + 1}. ${name} — ${wizardGroupStatus(current, ids)}`)
    }
    console.log(
      'Individual utilities are available through pulk catalog and pulk inline.',
    )
    const answer = await prompt.question(
      'Select groups (comma-separated numbers; Enter cancels): ',
    )
    if (!answer.trim()) {
      return null
    }
    const indexes = answer.split(',').map(s => Number(s.trim()) - 1)
    if (
      indexes.some(n => !Number.isInteger(n) || n < 0 || n >= groups.length)
    ) {
      throw new Error('Choose numbers from the menu')
    }
    const ids = indexes.flatMap(n => [...groups[n]![1]])
    const agentAnswer = (
      await prompt.question(`Jouet agent (${agents.join('/')}; Enter skips): `)
    ).trim()
    if (agentAnswer && !(agents as readonly string[]).includes(agentAnswer)) {
      throw new Error('Unknown agent')
    }
    const snapshot = await chooseSnapshot(ids, prompt)
    return { ids, agent: agentAnswer || undefined, snapshot, prompt }
  } finally {
    prompt.close()
  }
}
export function requireSupportedNodeVersion(
  version?: string | undefined,
): void {
  if (shouldSkipRuntimeNodeVersionCheck(version)) {
    return
  }
  const target = version ?? process.versions.node
  const major = Number(target.split('.')[0])
  if (!Number.isInteger(major) || major < 26) {
    throw new Error('Pulk requires Node.js 26+')
  }
}

export async function main(args: readonly string[] = process.argv.slice(2)) {
  requireSupportedNodeVersion()
  const parsed: unknown = facade.runParserSync(
    parser(),
    'pulk',
    defaultArgs(args),
    {
      help: { option: { names: ['-h', '--help'] }, onShow: () => DONE },
      completion: { option: true, onShow: () => DONE },
      onError: code => {
        process.exitCode = code
        return DONE
      },
      brief: message`Repository tools, inlined from a local catalog.`,
    },
  )
  if (parsed === DONE) {
    return
  }
  const options = parsed as CliOptions
  if (['codemods', 'daemon', 'catalog', 'install'].includes(options.task)) {
    return runLocalTask(options)
  }
  if (options.task === 'login') {
    return runLogin(
      options as Parameters<typeof runLogin>[0],
      loginRoot(options.root ?? process.cwd()),
    )
  }
  const root = gitRoot(options.root ?? process.cwd())
  return await runRepoTask(options, root)
}

function isDirectSkillOptions(
  options: CliOptions,
): options is CliOptions & DirectSkillOptions {
  return DIRECT_SKILL_TASKS.has(options.task)
}

async function runRepoTask(options: CliOptions, root: string) {
  if (options.task === 'contexts') {
    return print(discoverRepositoryContexts(root), options.json)
  }
  if (options.task === 'guide') {
    return guide(options, root)
  }
  if (options.task === 'agents') {
    return exportAgents(options, root)
  }
  if (options.task === 'migrate-settings') {
    return migrateSettings(options, root)
  }
  if (options.task === 'codemod') {
    return runCodemod(options, root)
  }
  if (options.task === 'inspect') {
    const dirty = spawnSync('git', ['-C', root, 'status', '--short'], {
      encoding: 'utf8',
    })
    if (dirty.status !== 0) {
      throw new Error(dirty.stderr)
    }
    return print(
      {
        agentContext: detectAgent(),
        dirty: dirty.stdout.trimEnd(),
        ...summary(plan(root)),
      },
      options.json,
    )
  }
  if (options.task === 'snapshot') {
    return showSnapshot(options, root)
  }
  if (options.task === 'jouet') {
    return jouet(root, options.agent!, Boolean(options.dryRun), options.json)
  }
  if (isDirectSkillOptions(options)) {
    return runDirectSkill(options, root)
  }
  return await setup(options, root)
}

function runLocalTask(options: CliOptions) {
  if (options.task === 'codemods') {
    return listCodemods(options)
  }
  if (options.task === 'daemon') {
    return runDaemon(options)
  }
  if (options.task === 'catalog') {
    return listCatalog(options)
  }
  return install(options)
}

function runCodemod(options: CliOptions, root: string): void {
  const proposal = codemodPlan(root, options.name!, options.file!)
  const applied = !options.dryRun
  if (applied) {
    applyCodemod(root, proposal)
  }
  return print({ ...proposal, applied }, options.json)
}
function exportAgents(options: CliOptions, root: string): void {
  const source =
    options.source ||
    path.join(
      process.env.PULK_HOME || path.join(os.homedir(), '.pulk'),
      'AGENTS.md',
    )
  const proposal = agentsPlan(root, source)
  const applied = !options.dryRun
  if (applied) {
    applyAgents(proposal)
  }
  return print({ ...proposal, applied }, options.json)
}
function migrateSettings(options: CliOptions, root: string): void {
  if (!options.source) {
    throw new Error('migrate-settings requires --source <json-file>')
  }
  const source = path.resolve(options.source)
  const sourceStat = lstatSync(source)
  if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
    throw new Error(`Settings source must be a regular file: ${source}`)
  }
  const legacy: unknown = JSON.parse(readFileSync(source, 'utf8'))
  const mapped = mapLegacySettings(legacy)
  const target = '.pulk/config.json'
  const schemaTarget = '.pulk/config.schema.json'
  const existing = contents(root, target)
  const existingSchema = contents(root, schemaTarget)
  const schema = configSchema()
  const applied = !options.dryRun
  if (existing !== null && applied) {
    throw new Error(
      `Refusing to overwrite ${target}; move or merge the existing config first`,
    )
  }
  if (existingSchema !== null && existingSchema !== schema && applied) {
    throw new Error(
      `Refusing to overwrite ${schemaTarget}; resolve the existing schema first`,
    )
  }
  if (applied) {
    if (existingSchema === null) {
      atomicWrite(root, schemaTarget, schema, 0o444)
    }
    atomicWrite(root, target, json(mapped.config))
  }
  return print(
    {
      source,
      target,
      schemaTarget,
      config: mapped.config,
      unresolved: mapped.unresolved,
      applied,
      ...(existing !== null ? { conflict: 'target already exists' } : {}),
      ...(existingSchema !== null && existingSchema !== schema
        ? { schemaConflict: true }
        : {}),
    },
    options.json,
  )
}
function guide(options: CliOptions, root: string) {
  if (options.json) {
    return print(guideTasks(), true)
  }
  return startGuide(root)
}
async function prepareSetup(options: CliOptions, root: string) {
  let ids = options.ids
    ? [...options.ids]
    : options.snippets
      ? options.snippets.split(',').filter(Boolean)
      : []
  const presets =
    options.presets !== undefined
      ? options.presets
          .split(',')
          .map(s => s.trim())
          .filter(Boolean)
      : []
  if (options.presets !== undefined && presets.length === 0) {
    throw new Error('Specify at least one preset with --presets')
  }
  let agent = options.agent
  let snapshot = Boolean(options.snapshot)
  let githubCoverage = Boolean(options.githubCoverage)
  const interactive = isInteractive(options)
  if (interactive) {
    if (
      detectAgent().isAgent ||
      !process.stdin.isTTY ||
      !process.stdout.isTTY
    ) {
      throw new Error(
        'Agent and noninteractive setup need --snippets or --presets',
      )
    }
    const selected = await wizard(root)
    if (!selected) {
      return
    }
    ids = selected.ids
    agent = selected.agent
    snapshot = Boolean(selected.snapshot)
    githubCoverage = Boolean(selected.githubCoverage)
  }
  if (snapshot && !ids.includes('hook/check')) {
    ids.push('hook/check')
  }
  if (githubCoverage && !ids.includes('coverage/github-code-quality')) {
    ids.push('coverage/github-code-quality')
  }
  return { ids, presets, agent, snapshot, githubCoverage, interactive }
}
function includeSetupRepositoryCommands(
  options: CliOptions,
  ids: string[],
  root: string,
): void {
  if (
    options.task === 'setup' &&
    contents(root, 'package.json') !== null &&
    !ids.includes('repository/commands')
  ) {
    ids.push('repository/commands')
  }
}

function installSetupFont(
  installFont: boolean,
  jsonOutput: boolean | undefined,
): void {
  if (!installFont) {
    return
  }
  const fontInstaller = [DISTRIBUTION, SOURCE]
    .map(root => path.join(root, '.pulk/scripts/setup/install-font.mts'))
    .find(existsSync)
  if (fontInstaller) {
    spawnSync(process.execPath, [fontInstaller], {
      stdio: jsonOutput ? 'ignore' : 'inherit',
    })
  }
}

async function setup(options: CliOptions, root: string): Promise<void> {
  const selection = await prepareSetup(options, root)
  if (!selection) {
    return
  }
  const { ids, presets, agent, snapshot, githubCoverage, interactive } =
    selection
  let doApply = !options.dryRun
  const installFont = ids.includes('font/pulk-mono-masked')
  const snippetIds = ids.filter(id => id !== 'font/pulk-mono-masked')
  includeSetupRepositoryCommands(options, snippetIds, root)
  const proposal = plan(root, snippetIds, { presets })
  proposal.steps = [
    { phase: 'snippets', network: false },
    ...(agent ? [{ phase: 'jouet', agent, network: true }] : []),
    ...(snapshot
      ? [
          {
            phase: 'snapshot',
            home: path.resolve(
              options.home ||
                process.env.PULK_HOME ||
                path.join(os.homedir(), '.pulk'),
            ),
            network: false,
          },
        ]
      : []),
    ...(githubCoverage
      ? [{ phase: 'github-code-coverage', network: true }]
      : []),
    ...(installFont
      ? [{ phase: 'font', font: 'Pulk Mono Masked', network: false }]
      : []),
  ]
  showPlan(proposal, options.json)
  showSetupSteps(options, agent, snapshot, githubCoverage)
  if (interactive) {
    const prompt = createInterface({
      input: process.stdin,
      output: process.stdout,
    })
    try {
      doApply = /^y(es)?$/i.test(
        (await prompt.question('Apply this setup? [y/N] ')).trim(),
      )
    } finally {
      prompt.close()
    }
  }
  if (!doApply) {
    if (!options.json) {
      console.log('Preview only. No files written.')
    }
    return
  }
  apply(proposal)
  if (!options.json && snippetIds.includes('repository/commands')) {
    console.log(
      'Next: pnpm install, then pnpm run check. Review .config/repository-commands.json for test/fuzz discovery and update gates. Update stays blocked until every category has a gate, apply command and verification.',
    )
  }
  if (options.task === 'setup') {
    await finishSetup(options, root, agent, snapshot, githubCoverage)
    installSetupFont(installFont, options.json)
  }
}

// Platform selection is lexical: callers can prepare a Windows command on POSIX.
export function installCommand({
  platform = process.platform,
  node = process.execPath,
  entry,
}: {
  platform?: NodeJS.Platform
  node?: string
  entry: string
}): { file: string; contents: string } {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
  return platform === 'win32'
    ? {
        file: 'bin/pulk.cmd',
        contents: `@echo off\r\n"${node}" "${entry}" %*\r\n`,
      }
    : {
        file: 'bin/pulk',
        contents: `#!/bin/sh\nexec ${quote(node)} ${quote(entry)} "$@"\n`,
      }
}

function install(options: CliOptions): void {
  const home = path.resolve(
    options.home || process.env.PULK_HOME || path.join(os.homedir(), '.pulk'),
  )
  const entry = path.join(DISTRIBUTION, 'bin/pulk.cjs')
  const wrapper = installCommand({ entry })
  const { file } = wrapper
  const applied = !options.dryRun
  if (applied) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
    atomicWrite(home, file, wrapper.contents, 0o755)
    chmodSync(path.join(home, file), 0o755)
  }
  return print(
    {
      applied,
      command: path.join(home, file),
      source: entry,
      next: `Add ${path.join(home, 'bin')} to PATH. Keep this source checkout available.`,
    },
    options.json,
  )
}

async function listCatalog(options: CliOptions): Promise<void> {
  const entries = (await callDaemon(undefined, 'catalog_list', {
    status: options.status,
  })) as Array<{ id: string; status: string; description: string }>
  return print(
    options.json
      ? entries
      : entries
          .map(e => `${e.id.padEnd(35)} [${e.status}] ${e.description}`)
          .join('\n'),
    options.json,
  )
}

export function setupProgressMachine(
  root: string,
  {
    agent,
    snapshot,
    githubCoverage,
  }: {
    agent?: string | undefined
    snapshot?: boolean | undefined
    githubCoverage?: boolean | undefined
  },
): (phase: string, state: string) => void {
  const phases = [
    'snippets',
    ...(agent ? ['jouet'] : []),
    ...(snapshot ? ['snapshot'] : []),
    ...(githubCoverage ? ['github-code-coverage'] : []),
    'setup',
  ]
  let currentIndex = -1
  let currentState = 'idle'

  return (phase: string, state: string): void => {
    const index = phases.indexOf(phase)
    const startsCompleted =
      currentIndex === -1 && phase === 'snippets' && state === 'complete'
    const startsNext =
      state === 'running' &&
      index === currentIndex + 1 &&
      currentState === 'complete'
    const completesCurrent =
      state === 'complete' &&
      index === currentIndex &&
      currentState === 'running'
    const pausesCurrent =
      state === 'paused' && index === currentIndex && currentState === 'running'

    if (
      index < 0 ||
      !(startsCompleted || startsNext || completesCurrent || pausesCurrent)
    ) {
      throw new Error(
        `Invalid setup progress transition: ${phase} ${state} after ${currentState}`,
      )
    }

    atomicWrite(
      root,
      '.pulk/setup-progress.json',
      json({
        schemaVersion: 1,
        phase,
        state,
        updated: new Date().toISOString(),
      }),
    )
    currentIndex = index
    currentState = state
  }
}

export async function finishSetup(
  options: CliOptions,
  root: string,
  agent: string | undefined,
  snapshot: boolean | undefined,
  githubCoverage = false,
  configureGithubCoverage:
    | ((root: string, opts: { enable: boolean }) => Promise<unknown> | unknown)
    | undefined = undefined,
): Promise<void> {
  const progress = setupProgressMachine(root, {
    agent,
    snapshot,
    githubCoverage,
  })
  let phase = 'snippets'
  try {
    progress(phase, 'complete')
    if (agent) {
      phase = 'jouet'
      progress(phase, 'running')
      jouet(root, agent, false, options.json)
      progress(phase, 'complete')
    }
    if (snapshot) {
      phase = 'snapshot'
      progress(phase, 'running')
      print(buildSnapshot(root, options.home), options.json)
      progress(phase, 'complete')
    }
    if (githubCoverage) {
      phase = 'github-code-coverage'
      progress(phase, 'running')
      const configure =
        configureGithubCoverage ??
        (
          (await import('../../scripts/setup/github-code-coverage.mts')) as {
            setupGithubCodeCoverage: (
              root: string,
              opts: { enable: boolean },
            ) => Promise<unknown> | unknown
          }
        ).setupGithubCodeCoverage
      await configure(root, { enable: true })
      progress(phase, 'complete')
    }
    phase = 'setup'
    progress(phase, 'running')
    if (!options.json) {
      console.log('\n' + setupResults({ filesApplied: true, agent }).join('\n'))
    }
    progress(phase, 'complete')
  } catch (error) {
    progress(phase, 'paused')
    throw error
  }
}

function isInteractive(options: CliOptions): boolean {
  return (
    options.task === 'setup' &&
    !options.dryRun &&
    !options.json &&
    !options.snippets &&
    options.presets === undefined &&
    !options.agent &&
    !options.snapshot &&
    !options.githubCoverage
  )
}

async function listCodemods(options: CliOptions): Promise<void> {
  const names = (await callDaemon(undefined, 'codemods_list')) as string[]
  return print(options.json ? names : names.join('\n'), options.json)
}

async function runDaemon(options: CliOptions): Promise<void> {
  const status =
    options.action === 'start'
      ? await startDaemon(options.home)
      : options.action === 'stop'
        ? await stopDaemon(options.home)
        : await daemonStatus(options.home)
  print(status, options.json)
}

function showSnapshot(options: CliOptions, root: string): void {
  const preview = snapshotPlan(root, options.home)
  return print(snapshotResult(options, root, preview), options.json)
}

export function snapshotResult(
  options: CliOptions,
  root: string,
  preview: ReturnType<typeof snapshotPlan>,
) {
  return !options.dryRun
    ? buildSnapshot(root, options.home)
    : { ...preview, source: undefined, applied: false }
}

export function defaultArgs(
  args: readonly string[],
  options: {
    stdinIsTTY?: boolean | undefined
    stdoutIsTTY?: boolean | undefined
    isAgent?: boolean | undefined
  } = {},
): readonly string[] {
  if (args.length) {
    return args
  }
  const stdinIsTTY = options.stdinIsTTY ?? process.stdin.isTTY
  const stdoutIsTTY = options.stdoutIsTTY ?? process.stdout.isTTY
  return stdinIsTTY &&
    stdoutIsTTY &&
    !(options.isAgent ?? detectAgent().isAgent)
    ? ['guide']
    : ['--help']
}

export function showSetupSteps(
  options: CliOptions,
  agent: string | undefined,
  snapshot: boolean | undefined,
  githubCoverage = false,
): void {
  if (agent && !options.json) {
    console.log(
      `  Install verified Jouet hooks for ${agent} (requires network).`,
    )
  }
  if (snapshot && !options.json) {
    console.log(
      `  Build machine-local hooks under ${options.home || process.env.PULK_HOME || '~/.pulk'}.`,
    )
  }
  if (githubCoverage && !options.json) {
    console.log(
      '  Enable GitHub Code Quality and upload cumulative line coverage (requires a supported plan; may affect billing).',
    )
  }
}

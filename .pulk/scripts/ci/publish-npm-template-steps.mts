#!/usr/bin/env node
/**
 * @file CI runners for `template/base/conditional/npm/.github/workflows/publish-npm.yml`:
 *   selects coverage runner, installs Bun coverage runtime, arranges coverage
 *   shard artifacts, guards latest dist-tag, validates reserved release resume,
 *   and invokes the npm staged-publish CLI.
 */

import { spawnSync } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

export async function runSelectCoverageRunner(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Promise<number> {
  const { resolveRunPlan } = await import('../cover/execution.mts')
  const { resolveShardCoverageSources } = await import('../cover/shard/sources.mts')
  const plan = resolveRunPlan(cwd)
  if (plan.configErrors.length > 0) {
    throw new Error(plan.configErrors.join('\n'))
  }
  if (!['bun', 'vitest'].includes(plan.runner)) {
    throw new Error('Unsupported coverage runner. Fix the repository coverage settings.')
  }
  if (plan.runner === 'vitest') {
    resolveShardCoverageSources(cwd)
  }
  const config = JSON.parse(readFileSync(path.join(cwd, '.config/repo/pulk.json'), 'utf8')) as {
    build?: { coverageArtifacts?: unknown[] }
  }
  const sharedBuild =
    plan.runner === 'vitest' &&
    Array.isArray(config.build?.coverageArtifacts) &&
    config.build.coverageArtifacts.length > 0
  if (env['GITHUB_OUTPUT']) {
    appendFileSync(env['GITHUB_OUTPUT'], `runner=${plan.runner}\nshared-build=${sharedBuild}\n`, 'utf8')
  }
  return 0
}

export async function runSetupBunCoverage(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { ensureTool } = await import('../external-tools/manager.mts')
  const result = await ensureTool('bun')
  if (!result.available || !result.binPath) {
    throw new Error(
      `Bun coverage runtime installation failed. Where: npm coverage setup. Saw: ${result.error ?? 'no executable returned'}. Wanted: the configured Bun executable. Fix: check the member tool configuration and retry.`,
    )
  }
  if (env['GITHUB_PATH']) {
    appendFileSync(env['GITHUB_PATH'], `${path.dirname(result.binPath)}\n`, 'utf8')
  }
  return 0
}

export function runArrangeCoverageArtifacts(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const count = Number(env['COVERAGE_SHARD_COUNT'] ?? '0')
  for (let i = 1; i <= count; i++) {
    const src = path.join(cwd, `.cache/pulk/npm-publish-coverage/npm-publish-coverage-shard-${i}`)
    const target = path.join(cwd, `.cache/pulk/coverage-shards/${i}`)
    if (!existsSync(src)) {
      console.error(`Missing coverage artifact for shard ${i}.`)
      return 1
    }
    mkdirSync(target, { recursive: true })
    cpSync(src, target, { recursive: true })
  }
  return 0
}

export function runGuardLatestDistTag(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const defaultBranch = env['DEFAULT_BRANCH'] ?? ''
  const ref = env['REF'] ?? ''
  let latestBranch = ''
  try {
    const cfg = JSON.parse(readFileSync(path.join(cwd, '.config/repo/pulk.json'), 'utf8')) as {
      release?: { latestDistTagBranch?: string }
    }
    latestBranch = cfg.release?.latestDistTagBranch ?? ''
  } catch {
    // Missing or unreadable config falls back to defaultBranch.
  }
  if (!latestBranch) latestBranch = defaultBranch
  if (ref !== `refs/heads/${latestBranch}`) {
    console.error(`::error::Refusing to publish dist-tag 'latest' from ${ref}.`)
    console.error(`::error::Where: this dispatch, against the '${latestBranch}' consumable release line.`)
    console.error(`::error::Saw vs wanted: 'latest' requested off refs/heads/${latestBranch}; 'latest' is what an untagged install resolves to, so only the consumable line may move it.`)
    console.error(`::error::Fix: re-dispatch from ${latestBranch}, or pick a prerelease dist-tag (next, beta, canary, rc). To change which branch owns 'latest', set release.latestDistTagBranch in .config/repo/pulk.json.`)
    return 1
  }
  console.log(`dist-tag 'latest' is allowed from ${ref} (consumable line: ${latestBranch}).`)
  return 0
}

export async function runValidateResume(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Promise<number> {
  const { readPackageJson } = await import('../registry/npm/shared.mts')
  const version = readPackageJson().version
  const defaultBranch = env['DEFAULT_BRANCH'] ?? ''
  const dispatchSha = env['DISPATCH_SHA'] ?? ''
  if (env['GITHUB_REF'] !== `refs/heads/${defaultBranch}`) {
    console.error('::error::Reserved release resume must run from the default branch.')
    return 1
  }
  const headSha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd, env, encoding: 'utf8' }).stdout.trim()
  if (headSha !== dispatchSha) {
    console.error('::error::Reserved release resume did not check out the dispatched default-branch source.')
    return 1
  }
  const expectedSubject = `chore: bump version to ${version}`
  const bumpSubject = spawnSync('git', ['log', '-1', '--format=%s', '--fixed-strings', `--grep=${expectedSubject}`, 'HEAD'], { cwd, env, encoding: 'utf8' }).stdout.trim()
  if (bumpSubject !== expectedSubject) {
    console.error(`::error::Default-branch history does not contain the signed bump commit for ${version}. Merge its release PR first.`)
    return 1
  }
  const bumpSha = spawnSync('git', ['log', '-1', '--format=%H', '--fixed-strings', `--grep=${expectedSubject}`, 'HEAD'], { cwd, env, encoding: 'utf8' }).stdout.trim()
  const dirty = spawnSync('git', ['status', '--porcelain'], { cwd, env, encoding: 'utf8' }).stdout.trim()
  if (dirty) {
    console.error('::error::Reserved release resume requires a clean checkout.')
    return 1
  }
  console.log(`[reserved-bump] ${bumpSha}`)
  console.log(`[reserved-source] ${headSha}`)
  return 0
}

export function runPublishStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const args = ['.pulk/scripts/npm/publish/run-cli.mts', '--tag', env['DIST_TAG'] ?? 'latest']
  if (env['RELEASE_AS']) args.push('--release-as', env['RELEASE_AS'])
  if (env['NIGHTLY_VERSION']) args.push('--nightly-version', env['NIGHTLY_VERSION'])
  if (env['RESUME_PUBLISH'] === 'true') args.push('--resume-publish')
  return spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit' }).status ?? 1
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  const mode = args[0]
  if (mode === 'select-coverage-runner') return runSelectCoverageRunner()
  if (mode === 'setup-bun-coverage') return runSetupBunCoverage()
  if (mode === 'arrange-coverage-artifacts') return runArrangeCoverageArtifacts()
  if (mode === 'guard-latest') return runGuardLatestDistTag()
  if (mode === 'validate-resume') return runValidateResume()
  if (mode === 'publish') return runPublishStep()
  console.error('Usage: node .pulk/scripts/ci/publish-npm-template-steps.mts <select-coverage-runner|setup-bun-coverage|arrange-coverage-artifacts|guard-latest|validate-resume|publish>')
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run publish-npm.yml CI steps (coverage runner, bun setup, shard arrange, latest guard, resume validation, publish)',
  help: 'Usage: node .pulk/scripts/ci/publish-npm-template-steps.mts <select-coverage-runner|setup-bun-coverage|arrange-coverage-artifacts|guard-latest|validate-resume|publish>',
  intents: ['run publish npm template ci steps'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

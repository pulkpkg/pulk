#!/usr/bin/env node
/**
 * @file CI runner for `template/base/conditional/prebake/.github/workflows/publish-prebake.yml`:
 *   bakes, verifies, pushes immutable `build-<input-hash>` prebake images, and
 *   promotes `latest` when ancestry checks pass.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

interface PrebakeEntry {
  name: string
  package: string
  from: string
  dockerfile: string
  platforms?: string[]
}

interface PrebakeConfig {
  docker?: {
    prebake?: {
      registry?: string
      prebake?: PrebakeEntry[]
    }
  }
}

function runCmd(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(bin, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
  }
}

function runInherit(
  bin: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): number {
  return spawnSync(bin, args, { cwd, env, stdio: 'inherit' }).status ?? 1
}

function imageDigest(
  ref: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { ok: boolean; output: string } {
  const res = runCmd(
    'docker',
    ['buildx', 'imagetools', 'inspect', '--format', '{{.Manifest.Digest}}', ref],
    cwd,
    env,
  )
  return {
    ok: res.status === 0,
    output: res.status === 0 ? res.stdout.trim() : `${res.stdout}${res.stderr}`.trim(),
  }
}

function inspectPlatforms(
  ref: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string[] {
  const fmt =
    '{{range .Manifest.Manifests}}{{if .Platform.OS}}{{printf "%s/%s\\n" .Platform.OS .Platform.Architecture}}{{end}}{{end}}'
  const res = runCmd(
    'docker',
    ['buildx', 'imagetools', 'inspect', '--format', fmt, ref],
    cwd,
    env,
  )
  const lines = res.stdout
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && l !== 'unknown/unknown')
  return [...new Set(lines)].sort()
}

function isNotFoundError(output: string): boolean {
  return /(404|not found|manifest unknown)/iu.test(output)
}

function verifyImage(
  params: {
    imageRef: string
    inputHash: string
    pkg: string
    layer: string
    parentDigest: string
    platforms: string[]
    sourceUrl: string
    sourceRevision: string
    publisherRecipe: string
  },
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const expected = [...new Set(params.platforms.map(p => p.split('/').slice(0, 2).join('/')))].sort()
  const actual = inspectPlatforms(params.imageRef, cwd, env)
  if (actual.join('\n') !== expected.join('\n')) {
    console.error(
      `platform mismatch for ${params.imageRef}: got [${actual.join(',')}], wanted [${expected.join(',')}]`,
    )
    return false
  }
  const expectedLabels: ReadonlyArray<readonly [string, string]> = [
    ['org.opencontainers.image.source', params.sourceUrl],
    ['org.opencontainers.image.revision', params.sourceRevision],
    ['dev.pulk.prebake.input-hash', params.inputHash],
    ['dev.pulk.prebake.package', params.pkg],
    ['dev.pulk.prebake.layer', params.layer],
    ['dev.pulk.prebake.parent-digest', params.parentDigest],
    ['dev.pulk.prebake.publisher-recipe', params.publisherRecipe],
  ]
  for (const platform of params.platforms) {
    if (runCmd('docker', ['pull', '--platform', platform, params.imageRef], cwd, env).status !== 0) {
      return false
    }
    const gotPlat = runCmd(
      'docker',
      ['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', params.imageRef],
      cwd,
      env,
    ).stdout.trim()
    if (gotPlat !== platform) {
      console.error(`platform mismatch for ${params.imageRef}: got ${gotPlat}, wanted ${platform}`)
      return false
    }
    for (const [key, wanted] of expectedLabels) {
      const observed = runCmd(
        'docker',
        ['image', 'inspect', '--format', `{{index .Config.Labels "${key}"}}`, params.imageRef],
        cwd,
        env,
      ).stdout.trim()
      if (observed !== wanted) {
        console.error(`label mismatch for ${params.imageRef}: ${key}=${observed}, wanted ${wanted}`)
        return false
      }
    }
  }
  return true
}

function validateOnlyFilter(only: string, entries: PrebakeEntry[]): Set<string> | null {
  if (!only) return null
  if (!/^[A-Za-z0-9._,-]+$/u.test(only)) {
    throw new Error(`invalid only list: ${only}`)
  }
  const names = new Set(entries.map(e => e.name))
  const requested = only.split(',').filter(Boolean)
  for (const req of requested) {
    if (!names.has(req)) {
      throw new Error(`unknown prebake in only list: ${req}`)
    }
  }
  return new Set(requested)
}

function checkShouldPromoteLatest(
  latestRef: string,
  name: string,
  sourceRevision: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): { ok: boolean; promote: boolean; latestDigest: string } {
  const info = imageDigest(latestRef, cwd, env)
  if (!info.ok) {
    if (!isNotFoundError(info.output)) {
      console.error(info.output)
      return { ok: false, promote: false, latestDigest: '' }
    }
    return { ok: true, promote: true, latestDigest: '' }
  }
  const platforms = inspectPlatforms(latestRef, cwd, env)
  const revisions = new Set<string>()
  for (const platform of platforms) {
    runCmd('docker', ['pull', '--platform', platform, latestRef], cwd, env)
    const rev = runCmd(
      'docker',
      ['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', latestRef],
      cwd,
      env,
    ).stdout.trim()
    if (!/^[a-f0-9]{40}$/u.test(rev)) {
      console.error(`latest tag lacks a verified source revision: ${latestRef}`)
      return { ok: false, promote: false, latestDigest: info.output }
    }
    revisions.add(rev)
  }
  if (revisions.size !== 1) {
    console.error(`latest tag has invalid/mixed source revisions: ${latestRef}`)
    return { ok: false, promote: false, latestDigest: info.output }
  }
  const [latestRev] = [...revisions]
  if (runCmd('git', ['merge-base', '--is-ancestor', latestRev, sourceRevision], cwd, env).status === 0) {
    return { ok: true, promote: true, latestDigest: info.output }
  }
  if (runCmd('git', ['merge-base', '--is-ancestor', sourceRevision, latestRev], cwd, env).status === 0) {
    console.log(`keeping newer latest tag for ${name} at ${latestRev}`)
    return { ok: true, promote: false, latestDigest: info.output }
  }
  console.error(`cannot prove latest revision ${latestRev} is an ancestor of ${sourceRevision}`)
  return { ok: false, promote: false, latestDigest: info.output }
}

export function runPublishPrebakeStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const only = env['ONLY'] ?? ''
  const sourceUrl = env['SOURCE_URL'] ?? ''
  const cfg = JSON.parse(readFileSync(path.join(cwd, '.config/repo/pulk.json'), 'utf8')) as PrebakeConfig
  const registry = cfg.docker?.prebake?.registry ?? ''
  const entries = cfg.docker?.prebake?.prebake ?? []
  if (!registry) {
    console.error('Missing .docker.prebake.registry in .config/repo/pulk.json')
    return 1
  }
  const onlySet = validateOnlyFilter(only, entries)
  const sourceRevision = runCmd('git', ['rev-parse', 'HEAD'], cwd, env).stdout.trim()
  const sourceTree = runCmd('git', ['rev-parse', 'HEAD^{tree}'], cwd, env).stdout.trim()
  const publisherRecipe = runCmd('git', ['hash-object', '.github/workflows/publish-prebake.yml'], cwd, env).stdout.trim()
  const publishedDigests = new Map<string, string>()

  for (const entry of entries) {
    if (onlySet && !onlySet.has(entry.name)) {
      console.log(`skipping ${entry.name} (not in only=${only})`)
      continue
    }
    const platforms = entry.platforms ?? ['linux/amd64', 'linux/arm64']
    const platformCsv = platforms.join(',')
    const parentEntry = entries.find(e => e.name === entry.from)
    let parentDigest = ''
    let parentRef = ''
    if (parentEntry) {
      parentDigest = publishedDigests.get(parentEntry.name) ?? ''
      if (!parentDigest) {
        console.error(`parent ${parentEntry.name} must be declared and published before ${entry.name}`)
        return 1
      }
      parentRef = `${registry}/${parentEntry.package}@${parentDigest}`
    } else if (entry.from.includes('@sha256:')) {
      parentRef = entry.from
      parentDigest = entry.from.slice(entry.from.lastIndexOf('@') + 1)
    } else {
      const inspected = imageDigest(entry.from, cwd, env)
      if (!inspected.ok) {
        console.error(inspected.output)
        return 1
      }
      parentDigest = inspected.output
      parentRef = `${entry.from}@${parentDigest}`
    }
    const normalized = JSON.stringify({
      name: entry.name,
      package: entry.package,
      from: entry.from,
      dockerfile: entry.dockerfile,
      platforms,
    })
    const hashPayload = `publisher=1\nrecipe=${publisherRecipe}\nrevision=${sourceRevision}\ntree=${sourceTree}\nparent=${parentDigest}\nentry=${normalized}\n`
    const inputHash = createHash('sha256').update(hashPayload).digest('hex')
    const image = `${registry}/${entry.package}`
    const immutableRef = `${image}:build-${inputHash}`
    const latestRef = `${image}:latest`
    console.log(`publishing ${entry.name} as ${immutableRef} (${platformCsv})…`)
    const existing = imageDigest(immutableRef, cwd, env)
    let buildDigest = ''
    if (existing.ok) {
      buildDigest = existing.output
    } else {
      if (!isNotFoundError(existing.output)) {
        console.error(existing.output)
        return 1
      }
      const status = runInherit(
        'docker',
        [
          'buildx', 'build', '-f', entry.dockerfile, '-t', immutableRef,
          '--platform', platformCsv, '--build-arg', `PULK_BASE=${parentRef}`,
          '--label', `org.opencontainers.image.source=${sourceUrl}`,
          '--label', `org.opencontainers.image.revision=${sourceRevision}`,
          '--label', `dev.pulk.prebake.input-hash=${inputHash}`,
          '--label', `dev.pulk.prebake.package=${entry.package}`,
          '--label', `dev.pulk.prebake.layer=${entry.name}`,
          '--label', `dev.pulk.prebake.parent-digest=${parentDigest}`,
          '--label', `dev.pulk.prebake.publisher-recipe=${publisherRecipe}`,
          '--push', '.',
        ],
        cwd,
        env,
      )
      if (status !== 0) return status
      buildDigest = imageDigest(immutableRef, cwd, env).output
    }
    const verifyParams = {
      imageRef: immutableRef,
      inputHash,
      pkg: entry.package,
      layer: entry.name,
      parentDigest,
      platforms,
      sourceUrl,
      sourceRevision,
      publisherRecipe,
    }
    if (!verifyImage(verifyParams, cwd, env)) return 1
    if (!/^sha256:[a-f0-9]{64}$/u.test(buildDigest)) {
      console.error(`invalid immutable digest for ${immutableRef}: ${buildDigest}`)
      return 1
    }
    publishedDigests.set(entry.name, buildDigest)
    const promo = checkShouldPromoteLatest(latestRef, entry.name, sourceRevision, cwd, env)
    if (!promo.ok) return 1
    if (promo.promote) {
      if (promo.latestDigest !== buildDigest) {
        const created = runInherit('docker', ['buildx', 'imagetools', 'create', '--tag', latestRef, `${image}@${buildDigest}`], cwd, env)
        if (created !== 0) return created
      }
      const promotedDigest = imageDigest(latestRef, cwd, env).output
      if (promotedDigest !== buildDigest) {
        console.error(`latest promotion mismatch for ${latestRef}: got ${promotedDigest}, wanted ${buildDigest}`)
        return 1
      }
      if (!verifyImage({ ...verifyParams, imageRef: latestRef }, cwd, env)) return 1
    }
  }
  return 0
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run publish-prebake.yml bake, verify, push, and latest promotion step',
  help: 'Usage: node .pulk/scripts/ci/publish-prebake-step.mts',
  intents: ['run publish prebake ci workflow step'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => runPublishPrebakeStep(), SCRIPT_META)
}

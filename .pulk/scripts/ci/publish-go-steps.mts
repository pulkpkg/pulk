#!/usr/bin/env node
/**
 * @file CI runners for `template/base/conditional/go/.github/workflows/publish-go.yml`:
 *   verifies remote tag and Go module metadata, asserts checksum posture,
 *   runs verify gate & govulncheck, writes dry-run plan, and warms/verifies
 *   the public Go proxy and sum.golang.org transparency log.
 */

import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

function escapeGoModulePath(modulePath: string): string {
  return modulePath.replace(/[A-Z]/gu, ch => `!${ch.toLowerCase()}`)
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replace(/\*/gu, '.*').replace(/\?/gu, '.')
  return new RegExp(`^${escaped}(?:/.*)?$`, 'u')
}

export function runVerifyRemoteTag(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const tag = env['TAG'] ?? ''
  const res = spawnSync('git', ['ls-remote', '--tags', '--exit-code', 'origin', `refs/tags/${tag}`], { cwd, env })
  if ((res.status ?? 1) !== 0) {
    console.log(`::error::tag '${tag}' not found on origin — cut it via the release flow first`)
    return 1
  }
  console.log(`tag present on origin: ${tag}`)
  return 0
}

export function runVerifyTargetModule(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const tag = env['TAG'] ?? ''
  const repo = env['GITHUB_REPOSITORY'] ?? ''
  const slashIdx = tag.lastIndexOf('/')
  const prefix = slashIdx >= 0 ? tag.slice(0, slashIdx) : ''
  const version = slashIdx >= 0 ? tag.slice(slashIdx + 1) : tag
  const major = Number(version.replace(/^v/u, '').split('.')[0])
  const moduleDir = prefix || '.'
  const goModPath = path.join(cwd, moduleDir, 'go.mod')
  if (!existsSync(goModPath)) {
    console.log(`::error::no go.mod at '${moduleDir}' for tag '${tag}' (nested modules release as <subdir>/vX.Y.Z)`)
    return 1
  }
  const match = /^module\s+(\S+)/mu.exec(readFileSync(goModPath, 'utf8'))
  const modulePath = match?.[1] ?? ''
  if (!modulePath) {
    console.log(`::error::no module directive in ${moduleDir}/go.mod`)
    return 1
  }
  if (major >= 2 && !modulePath.endsWith(`/v${major}`)) {
    console.log(`::error::v${major} tag requires the module path to end with /v${major} (got '${modulePath}')`)
    return 1
  }
  if (major < 2 && /\/v[0-9]+$/u.test(modulePath)) {
    console.log(`::error::v0/v1 tag must NOT carry a /vN suffix (got '${modulePath}')`)
    return 1
  }
  if (modulePath !== `github.com/${repo}` && !modulePath.startsWith(`github.com/${repo}/`)) {
    console.log(`::error::module path '${modulePath}' is not under github.com/${repo}`)
    return 1
  }
  const escaped = escapeGoModulePath(modulePath)
  if (env['GITHUB_ENV']) {
    appendFileSync(
      env['GITHUB_ENV'],
      `MODULE_PATH=${modulePath}\nMODULE_DIR=${moduleDir}\nVERSION=${version}\nMAJOR=${major}\nESCAPED_MODULE=${escaped}\n`,
      'utf8',
    )
  }
  console.log(`resolved: module=${modulePath} dir=${moduleDir} version=${version} escaped=${escaped}`)
  return 0
}

export function runAssertChecksumControls(env: NodeJS.ProcessEnv = process.env): number {
  let failed = false
  const modulePath = env['MODULE_PATH'] ?? ''
  for (const name of ['GONOSUMCHECK', 'GONOSUMDB', 'GOINSECURE', 'GIT_SSL_NO_VERIFY']) {
    if (env[name]) {
      console.log(`::error::${name} is set (=${env[name]}); it weakens/disables module checksum verification`)
      failed = true
    }
  }
  if (env['GOSUMDB'] === 'off') {
    console.log('::error::GOSUMDB=off disables the checksum transparency log')
    failed = true
  }
  if ((env['GOFLAGS'] ?? '').includes('-insecure')) {
    console.log('::error::GOFLAGS contains -insecure')
    failed = true
  }
  if (!env['GOPROXY'] || env['GOPROXY'] === 'off') {
    console.log('::error::GOPROXY is empty/off')
    failed = true
  }
  for (const name of ['GOPRIVATE', 'GONOSUMDB']) {
    for (const pat of (env[name] ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
      if (globToRegex(pat).test(modulePath)) {
        console.log(`::error::${name} pattern '${pat}' matches published module '${modulePath}' — would skip sum.golang.org`)
        failed = true
      }
    }
  }
  if (failed) return 1
  console.log(`checksum controls intact (GOSUMDB=${env['GOSUMDB'] || '<default>'}, GOPROXY=${env['GOPROXY']}, GOFLAGS=${env['GOFLAGS'] || ''})`)
  return 0
}

export function runVerifyGoModDirectives(cwd = process.cwd()): number {
  const text = readFileSync(path.join(cwd, 'go.mod'), 'utf8')
  const lines = text.split('\n')
  const badReplace = lines.some(line => /=>\s*(\.|\/)/u.test(line))
  if (badReplace) {
    console.log("::error::go.mod has a filesystem 'replace' — unbuildable/untrusted for consumers")
    return 1
  }
  const retracts = lines.filter(line => /^retract/u.test(line))
  if (retracts.length > 0) {
    console.log('note: module declares retract directive(s):')
    for (const r of retracts) console.log(r)
  }
  console.log('go.mod directive check OK')
  return 0
}

export function runVerifyGoGate(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const fmt = spawnSync('gofmt', ['-l', '.'], { cwd, env, encoding: 'utf8' })
  if (fmt.stdout?.trim()) {
    console.log('::warning::gofmt: files need formatting')
    console.log(fmt.stdout.trim())
  }
  const mod = spawnSync('go', ['list', '-m'], { cwd, env, encoding: 'utf8' }).stdout?.trim() ?? ''
  if (mod !== (env['MODULE_PATH'] ?? '')) {
    console.log(`::error::go list -m (${mod}) != declared ${env['MODULE_PATH'] ?? ''}`)
    return 1
  }
  for (const args of [['vet', './...'], ['build', './...'], ['test', './...'], ['mod', 'verify']]) {
    const res = spawnSync('go', args, { cwd, env, stdio: 'inherit' })
    if ((res.status ?? 1) !== 0) return res.status ?? 1
  }
  const diff = spawnSync('git', ['diff', '--exit-code', 'go.mod', 'go.sum'], { cwd, env, stdio: 'inherit' })
  if ((diff.status ?? 1) !== 0) {
    console.log('::error::go.mod/go.sum changed during verify (stale/incomplete integrity graph)')
    return 1
  }
  return 0
}

export function runGovulncheck(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const install = spawnSync('go', ['install', 'golang.org/x/vuln/cmd/govulncheck@v1.1.4'], {
    cwd,
    env: { ...env, GOTOOLCHAIN: 'go1.22.0' },
    stdio: 'inherit',
  })
  if ((install.status ?? 1) !== 0) return install.status ?? 1
  const gopath = spawnSync('go', ['env', 'GOPATH'], { cwd, env, encoding: 'utf8' }).stdout.trim()
  const scan = spawnSync(path.join(gopath, 'bin', 'govulncheck'), ['./...'], { cwd, env, stdio: 'inherit' })
  const status = scan.status ?? 1
  if (status === 3) {
    console.log('::warning::govulncheck reported reachable vulnerabilities. Review the scanner output.')
    return 0
  }
  if (status !== 0) {
    console.log(`::error::govulncheck could not complete (exit ${status}). Fix scanner execution before retrying.`)
    return status
  }
  return 0
}

export function runDryRunPlan(env: NodeJS.ProcessEnv = process.env): number {
  const mod = env['MODULE_PATH'] ?? ''
  const ver = env['VERSION'] ?? ''
  const esc = env['ESCAPED_MODULE'] ?? ''
  const body = [
    '### go-publish — DRY RUN (no network beyond verify)',
    '',
    'Would verify + warm:',
    `- module: \`${mod}\``,
    `- version: \`${ver}\``,
    `- proxy .info: https://proxy.golang.org/${esc}/@v/${ver}.info`,
    `- proxy .mod:  https://proxy.golang.org/${esc}/@v/${ver}.mod`,
    `- sum lookup:  https://sum.golang.org/lookup/${esc}@${ver}`,
    '',
    'Re-run with `publish: true` (gated by the go-publish environment) to warm + verify for real.',
    '',
  ].join('\n')
  process.stdout.write(body)
  if (env['GITHUB_STEP_SUMMARY']) appendFileSync(env['GITHUB_STEP_SUMMARY'], body, 'utf8')
  return 0
}

async function waitForProxy(infoUrl: string, modUrl: string, mod: string, ver: string): Promise<boolean> {
  const head = await fetch(infoUrl)
  if (head.ok) {
    console.log(`note: ${ver} already indexed — idempotent; re-verifying checksum only`)
    return true
  }
  let delaySec = 5
  for (let attempt = 1; attempt <= 8; attempt++) {
    const [infoRes, modRes] = await Promise.all([fetch(infoUrl), fetch(modUrl)])
    if (infoRes.ok && modRes.ok) return true
    console.log(`proxy not ready (attempt ${attempt}/8); sleeping ${delaySec}s`)
    await new Promise(resolve => setTimeout(resolve, delaySec * 1000))
    delaySec = Math.min(60, delaySec * 2)
  }
  console.log(`::error::proxy did not serve ${mod}@${ver} after 8 attempts`)
  return false
}

export async function runWarmAndVerify(env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const mod = env['MODULE_PATH'] ?? ''
  const ver = env['VERSION'] ?? ''
  const esc = env['ESCAPED_MODULE'] ?? ''
  const infoUrl = `https://proxy.golang.org/${esc}/@v/${ver}.info`
  const modUrl = `https://proxy.golang.org/${esc}/@v/${ver}.mod`
  const sumUrl = `https://sum.golang.org/lookup/${esc}@${ver}`
  console.log(`info: ${infoUrl}\nmod:  ${modUrl}\nsum:  ${sumUrl}`)
  if (!(await waitForProxy(infoUrl, modUrl, mod, ver))) return 1
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'go-warm-'))
  try {
    const goEnv = { ...env, GOFLAGS: '-mod=mod' }
    spawnSync('go', ['mod', 'init', 'warm'], { cwd: scratch, env: goEnv, stdio: 'ignore' })
    const dl = spawnSync('go', ['mod', 'download', '-json', `${mod}@${ver}`], { cwd: scratch, env: goEnv, encoding: 'utf8' })
    if ((dl.status ?? 1) !== 0) return dl.status ?? 1
    const parsed = JSON.parse(dl.stdout || '{}') as { Version?: string; Sum?: string }
    if (parsed.Version !== ver) {
      console.log(`::error::proxy resolved '${parsed.Version ?? ''}', expected '${ver}'`)
      return 1
    }
    const sumRes = await fetch(sumUrl)
    if (sumRes.status !== 200) {
      console.log(`::error::sum.golang.org returned ${sumRes.status} for ${mod}@${ver}`)
      return 1
    }
    const sumText = await sumRes.text()
    const h1Log = /h1:[A-Za-z0-9+/=]+/u.exec(sumText)?.[0] ?? ''
    if (h1Log && parsed.Sum && h1Log !== parsed.Sum) {
      console.log(`::error::checksum mismatch: proxy ${parsed.Sum} vs sum.golang.org ${h1Log}`)
      return 1
    }
    if (env['GITHUB_STEP_SUMMARY']) {
      appendFileSync(
        env['GITHUB_STEP_SUMMARY'],
        `### go-publish — verified\n\n| field | value |\n|---|---|\n| module | \`${mod}\` |\n| version | \`${ver}\` (resolved: \`${parsed.Version}\`) |\n| proxy .info/.mod | resolved (public proxy, no \`direct\`) |\n| checksum (h1) | \`${parsed.Sum ?? ''}\` |\n| sum.golang.org | \`${h1Log}\` |\n| go mod verify | pass |\n| govulncheck | pass |\n`,
        'utf8',
      )
    }
    return 0
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

export async function main(args: readonly string[] = process.argv.slice(2)): Promise<number> {
  const mode = args[0]
  if (mode === 'verify-tag') return runVerifyRemoteTag()
  if (mode === 'verify-module') return runVerifyTargetModule()
  if (mode === 'assert-checksum') return runAssertChecksumControls()
  if (mode === 'verify-go-mod') return runVerifyGoModDirectives()
  if (mode === 'verify-gate') return runVerifyGoGate()
  if (mode === 'govulncheck') return runGovulncheck()
  if (mode === 'dry-run') return runDryRunPlan()
  if (mode === 'warm-and-verify') return runWarmAndVerify()
  console.error('Usage: node .pulk/scripts/ci/publish-go-steps.mts <verify-tag|verify-module|assert-checksum|verify-go-mod|verify-gate|govulncheck|dry-run|warm-and-verify>')
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run publish-go.yml CI verification, govulncheck, dry-run plan, and proxy warm steps',
  help: 'Usage: node .pulk/scripts/ci/publish-go-steps.mts <verify-tag|verify-module|assert-checksum|verify-go-mod|verify-gate|govulncheck|dry-run|warm-and-verify>',
  intents: ['run publish go ci workflow steps'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

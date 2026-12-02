/**
 * @file Shared helper for pulk markdown rules: detect whether the lint is
 *   running inside pulk itself, in which case the rule should
 *   bail. The custom rules in this directory exist to protect PUBLIC pulk
 *   consumers from leaking internal scaffolding; pulk referencing itself
 *   in its own docs is the canonical case and must not trigger. Detection
 *   prefers explicit env override (CI sets PULK_PULK_REPO_NAME) then falls
 *   back to checking the cwd's basename and git remote.
 */

// Markdownlint-cli2 calls isInsidePulk() synchronously at rule init; an
// async spawn would require the rule loader to await, which markdownlint-cli2
// doesnt support.
// oxlint-disable-next-line pulk/prefer-async-spawn -- markdownlint-cli2 calls
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'

// Repository identity stays fixed for one markdownlint invocation.
const pulkByCwd = new Map<string, boolean>()

export function isInsidePulk() {
  const envName = process.env['PULK_PULK_REPO_NAME']
  if (envName) {
    return envName === 'pulk'
  }
  const cwd = process.cwd()
  if (path.basename(cwd) === 'pulk') {
    return true
  }
  const cached = pulkByCwd.get(cwd)
  if (cached !== undefined) {
    return cached
  }
  // Fallback: probe the git remote URL. Tolerates renamed local
  // checkout dirs (`~/projects/pulk/` would still match).
  // spawnSync (not execSync) — array args, no shell interpolation.
  // This file is loaded by markdownlint-cli2 as a regular ESM module,
  // not bundled, so we cant pull in Pulk runtime helpers/spawn —
  // node:child_process spawnSync is the canonical fallback.
  const r = spawnSync('git', ['config', '--get', 'remote.origin.url'], {
    cwd,
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (r.status !== 0 || !r.stdout) {
    pulkByCwd.set(cwd, false)
    return false
  }
  const remote = r.stdout.toString().trim()
  const inside = /[/:]pulk(?:\.git)?$/.test(remote)
  pulkByCwd.set(cwd, inside)
  return inside
}

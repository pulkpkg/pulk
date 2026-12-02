#!/usr/bin/env node
/**
 * @file Self-checking wiring gate verifying that every script and bundle path
 *   referenced in `.agents/hooks.json`, `package.json#scripts`,
 *   `.config/script-outputs.json`, and `pulk-check.rs` exists on disk.
 */

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import { readJsonCached } from '../cache/json.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { hasRepoFile, readTextCached } from '../shared.mts'
import { COMMAND_REDIRECT_RULES } from '../hook/rules.mts'
import {
  CODIFY_CHECK_INFRA_FILES,
  DEEP_CHECKERS,
  GIT_HOOK_CHECKERS,
  collectAccountedCodifyCheckers,
  collectLocalCheckImports,
  collectNodeScriptRefs,
  collectNonCommentNodeRefs,
  loadManifestTargetMap,
} from '../wiring-helpers.mts'

export { DEEP_CHECKERS, GIT_HOOK_CHECKERS }

export interface CodifyWiringViolation {
  source: string
  referencedPath: string
  message: string
  fixCommand?: string
  fix?: {
    readonly command: readonly string[]
    readonly safe: boolean
  }
}

export interface CodifyWiringSummary {
  ok: boolean
  checkedReferences: number
  violations: CodifyWiringViolation[]
}

const NODE_EVAL_RE = /\bnode\s+(?:-e|--eval)\b/u
const RUST_JOIN_RE = /repo_root\.join\("([^"]+)"\)/gu

interface WiringContext {
  readonly rootDir: string
  checkedReferences: number
  readonly violations: CodifyWiringViolation[]
  verifyPath: (source: string, relPath: string, fixCommand?: string) => void
}

function createWiringContext(rootDir: string): WiringContext {
  const violations: CodifyWiringViolation[] = []
  const ctx: WiringContext = {
    rootDir,
    checkedReferences: 0,
    violations,
    verifyPath(source, relPath, fixCommand) {
      ctx.checkedReferences += 1
      if (!existsSync(path.join(rootDir, relPath))) {
        const fixArgv = fixCommand ? fixCommand.trim().split(/\s+/u) : undefined
        violations.push({
          source,
          referencedPath: relPath,
          message: `Referenced path "${relPath}" in ${source} does not exist on disk.`,
          ...(fixCommand ? { fixCommand } : {}),
          ...(fixArgv?.length ? { fix: { command: fixArgv, safe: true } } : {}),
        })
      }
    },
  }
  return ctx
}

function verifyAgentsHooksRequiredEvents(
  ctx: WiringContext,
  raw: string,
): void {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const law = parsed['codify']
    if (!law || typeof law !== 'object' || Array.isArray(law)) {
      return
    }
    const events = law as Record<string, unknown>
    for (const requiredEvent of ['PreToolUse', 'Stop']) {
      ctx.checkedReferences += 1
      const configured = events[requiredEvent]
      if (!Array.isArray(configured) || configured.length === 0) {
        ctx.violations.push({
          source: '.agents/hooks.json',
          referencedPath: `.agents/hooks.json#codify.${requiredEvent}`,
          message: `.agents/hooks.json#codify is missing required "${requiredEvent}" hook wiring.`,
        })
      }
    }
  } catch {
    // Malformed JSON is flagged by check-json-integrity.mts.
  }
}

function verifyAgentsHooksJson(ctx: WiringContext): void {
  if (!existsSync(path.join(ctx.rootDir, '.agents/hooks.json'))) {
    return
  }
  const raw = readTextCached(ctx.rootDir, '.agents/hooks.json')
  const hookRefs = collectNodeScriptRefs(raw)
  let allHookRefsExist = hookRefs.length > 0
  for (const ref of hookRefs) {
    if (!existsSync(path.join(ctx.rootDir, ref))) {
      allHookRefsExist = false
    }
    ctx.verifyPath(
      '.agents/hooks.json',
      ref,
      ref.includes('.generated.')
        ? 'node packages/check/codify/bundle/run.mts'
        : undefined,
    )
  }
  if (allHookRefsExist) {
    verifyAgentsHooksRequiredEvents(ctx, raw)
  }
}

function verifyPackageAndOutputManifests(ctx: WiringContext): void {
  if (hasRepoFile(ctx.rootDir, 'package.json')) {
    const pkg = readJsonCached(ctx.rootDir, 'package.json') as {
      scripts?: Record<string, string>
    }
    for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
      for (const ref of collectNodeScriptRefs(cmd)) {
        ctx.verifyPath(`package.json#scripts.${name}`, ref)
      }
    }
  }
  if (!hasRepoFile(ctx.rootDir, '.config/script-outputs.json')) {
    return
  }
  const manifest = readJsonCached(
    ctx.rootDir,
    '.config/script-outputs.json',
  ) as {
    outputs?: Array<{ output?: string; generator?: string }>
  }
  for (const entry of manifest.outputs ?? []) {
    if (entry.generator) {
      ctx.verifyPath('.config/script-outputs.json', entry.generator)
    }
    if (entry.output) {
      ctx.verifyPath(
        '.config/script-outputs.json',
        entry.output,
        entry.generator ? `node ${entry.generator}` : undefined,
      )
    }
  }
}

function verifyRustAndRedirectRules(ctx: WiringContext): void {
  const ctlRel = 'packages/check/native/src/bin/pulk-check.rs'
  if (hasRepoFile(ctx.rootDir, ctlRel)) {
    const rustSrc = readTextCached(ctx.rootDir, ctlRel)
    RUST_JOIN_RE.lastIndex = 0
    let match = RUST_JOIN_RE.exec(rustSrc)
    while (match !== null) {
      if (match[1] && /\.(?:mts|mjs|ts|js)$/u.test(match[1])) {
        ctx.verifyPath(
          ctlRel,
          match[1],
          match[1].includes('.generated.')
            ? 'node packages/check/codify/bundle/run.mts'
            : undefined,
        )
      }
      match = RUST_JOIN_RE.exec(rustSrc)
    }
  }
  if (!hasRepoFile(ctx.rootDir, 'packages/check/codify/hook/rules.mts')) {
    return
  }
  for (const rule of COMMAND_REDIRECT_RULES) {
    ctx.checkedReferences += 1
    if (NODE_EVAL_RE.test(rule.canonicalCommand)) {
      ctx.violations.push({
        source: 'COMMAND_REDIRECT_RULES',
        referencedPath: rule.canonicalCommand,
        message: `Redirect guidance "${rule.canonicalCommand}" in COMMAND_REDIRECT_RULES must not use inline \`node -e\`.`,
      })
    }
    for (const ref of collectNodeScriptRefs(rule.canonicalCommand)) {
      ctx.verifyPath('COMMAND_REDIRECT_RULES', ref)
    }
  }
}

function verifyActionsRegistryRedirects(ctx: WiringContext): void {
  const registryRel = 'data/codify/actions.generated.json'
  if (!hasRepoFile(ctx.rootDir, registryRel)) {
    return
  }
  const registry = readJsonCached(ctx.rootDir, registryRel) as {
    redirects?: Array<{ command?: string; canonicalCommand?: string }>
  }
  for (const entry of registry.redirects ?? []) {
    const cmd = entry.command ?? entry.canonicalCommand
    if (!cmd) {
      continue
    }
    ctx.checkedReferences += 1
    if (NODE_EVAL_RE.test(cmd)) {
      ctx.violations.push({
        source: `${registryRel}#redirects`,
        referencedPath: cmd,
        message: `Redirect guidance "${cmd}" in ${registryRel}#redirects must not use inline \`node -e\`.`,
        fixCommand: 'node packages/check/codify/route/run.mts --write',
        fix: {
          command: ['node', 'packages/check/codify/route/run.mts', '--write'],
          safe: true,
        },
      })
    }
    for (const ref of collectNodeScriptRefs(cmd)) {
      ctx.verifyPath(
        `${registryRel}#redirects`,
        ref,
        'node packages/check/codify/route/run.mts --write',
      )
    }
  }
}

function verifyGithooksAndRootWorkflows(ctx: WiringContext): void {
  const githooksDir = path.join(ctx.rootDir, '.githooks')
  if (existsSync(githooksDir)) {
    for (const entry of readdirSync(githooksDir, {
      withFileTypes: true,
    }).toSorted((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isFile()) {
        continue
      }
      const relHook = `.githooks/${entry.name}`
      for (const ref of collectNonCommentNodeRefs(
        readTextCached(ctx.rootDir, relHook),
      )) {
        ctx.verifyPath(
          relHook,
          ref,
          ref.includes('.generated.')
            ? 'node packages/check/codify/bundle/run.mts'
            : undefined,
        )
      }
    }
  }
  const ghWorkflowsDir = path.join(ctx.rootDir, '.github/workflows')
  if (!existsSync(ghWorkflowsDir)) {
    return
  }
  for (const name of readdirSync(ghWorkflowsDir).toSorted()) {
    if (!name.endsWith('.yml') && !name.endsWith('.yaml')) {
      continue
    }
    const relWf = `.github/workflows/${name}`
    for (const ref of collectNonCommentNodeRefs(
      readTextCached(ctx.rootDir, relWf),
    )) {
      ctx.verifyPath(relWf, ref)
    }
  }
}

function verifySinglePackageWorkflow(
  ctx: WiringContext,
  pkgName: string,
  relWf: string,
  manifestTargets: ReadonlyMap<string, string>,
): void {
  for (const ref of collectNonCommentNodeRefs(
    readTextCached(ctx.rootDir, relWf),
  )) {
    if (ref.endsWith('.test.mts') || ref.endsWith('.test.mjs')) {
      continue
    }
    ctx.checkedReferences += 1
    const mappedSrc = manifestTargets.get(ref)
    const existsAtRoot = existsSync(path.join(ctx.rootDir, ref))
    const existsInPkg = existsSync(
      path.join(ctx.rootDir, 'packages', pkgName, ref),
    )
    const existsViaManifest =
      mappedSrc !== undefined && existsSync(path.join(ctx.rootDir, mappedSrc))
    if (!existsAtRoot && !existsInPkg && !existsViaManifest) {
      ctx.violations.push({
        source: relWf,
        referencedPath: ref,
        message: `Referenced path "${ref}" in ${relWf} does not exist on disk.`,
      })
    }
  }
}

function verifyPackageWorkflows(ctx: WiringContext): void {
  const packagesDir = path.join(ctx.rootDir, 'packages')
  if (!existsSync(packagesDir)) {
    return
  }
  const manifestTargets = loadManifestTargetMap(ctx.rootDir)
  for (const pkg of readdirSync(packagesDir, {
    withFileTypes: true,
  }).toSorted((a, b) => a.name.localeCompare(b.name))) {
    const pkgWfDir = pkg.isDirectory()
      ? path.join(packagesDir, pkg.name, 'github', 'workflows')
      : ''
    if (!pkgWfDir || !existsSync(pkgWfDir)) {
      continue
    }
    for (const name of readdirSync(pkgWfDir).toSorted()) {
      if (name.endsWith('.yml') || name.endsWith('.yaml')) {
        verifySinglePackageWorkflow(
          ctx,
          pkg.name,
          `packages/${pkg.name}/github/workflows/${name}`,
          manifestTargets,
        )
      }
    }
  }
}

function verifyCodifyCheckersWiring(ctx: WiringContext): void {
  const codifyDir = path.join(ctx.rootDir, 'packages/check/codify')
  if (!existsSync(codifyDir)) {
    return
  }
  const accounted = collectAccountedCodifyCheckers(ctx.rootDir)
  const indexRel = 'packages/check/codify/index.mts'
  const exportedCheckers = hasRepoFile(ctx.rootDir, indexRel)
    ? collectLocalCheckImports(readTextCached(ctx.rootDir, indexRel))
    : undefined
  for (const entry of readdirSync(codifyDir, {
    withFileTypes: true,
  }).toSorted((a, b) => a.name.localeCompare(b.name))) {
    if (
      !entry.isFile() ||
      !entry.name.startsWith('check-') ||
      !entry.name.endsWith('.mts') ||
      entry.name.endsWith('.test.mts')
    ) {
      continue
    }
    ctx.checkedReferences += 1
    const relChecker = `packages/check/codify/${entry.name}`
    if (!accounted.has(entry.name)) {
      ctx.violations.push({
        source: 'packages/check/codify/runner.mts',
        referencedPath: relChecker,
        message: `Orphaned checker "${relChecker}" is not wired into check-runner.mts, check.mts, .githooks/*, or DEEP_CHECKERS.`,
      })
    }
    if (
      exportedCheckers !== undefined &&
      !CODIFY_CHECK_INFRA_FILES.has(entry.name)
    ) {
      ctx.checkedReferences += 1
      if (!exportedCheckers.has(entry.name)) {
        ctx.violations.push({
          source: indexRel,
          referencedPath: relChecker,
          message: `Checker "${relChecker}" is not re-exported from ${indexRel}.`,
        })
      }
    }
  }
}

export function checkCodifyWiring(rootDir = REPO_ROOT): CodifyWiringSummary {
  const ctx = createWiringContext(rootDir)
  verifyAgentsHooksJson(ctx)
  verifyPackageAndOutputManifests(ctx)
  verifyRustAndRedirectRules(ctx)
  verifyActionsRegistryRedirects(ctx)
  verifyGithooksAndRootWorkflows(ctx)
  verifyPackageWorkflows(ctx)
  verifyCodifyCheckersWiring(ctx)
  return {
    ok: ctx.violations.length === 0,
    checkedReferences: ctx.checkedReferences,
    violations: ctx.violations,
  }
}

export const scriptMeta: ScriptMeta = {
  describe:
    'Verify every script and bundle path referenced in hooks, package.json, script-outputs, and pulk-check.rs exists',
  help: 'Usage: node packages/check/codify/checks/codify-wiring.mts [--json]',
  json: 'native',
  intents: ['check codify wiring', 'verify hook and bundle paths'],
  mutates: false,
}

export function main(argv = process.argv.slice(2)): number {
  const json = argv.includes('--json')
  const summary = checkCodifyWiring(REPO_ROOT)
  if (json) {
    console.log(JSON.stringify(summary))
  } else if (summary.ok) {
    console.log(
      `[check-codify-wiring] ok (${summary.checkedReferences} references verified)`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`[check-codify-wiring] ${v.source}: ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

if (isMainModule(import.meta.url)) {
  runMain(main, scriptMeta)
}

/**
 * @file Shared enforcer-inventory collectors for the codify gate
 *   (agent/md-rules-are-enforced.mts). One place that knows how to enumerate
 *   the repo's executable enforcers — hooks, lint rules, and scripts — plus the
 *   pulk-canonical doc surface, so the gate's "does an enforcer for this rule
 *   exist?" question has a single source of truth. Kept here (not inlined in
 *   the check) so a sibling check or a future audit can reuse the same
 *   inventory rather than re-deriving the directory conventions.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'

import { normalizePath } from '../paths/normalize.mts'
import path from 'node:path'

import { sharedDocsPulkAgentsMdPath } from '../paths/util.mts'

// A hook counts as an executable enforcer when its dir holds an index.mts (a
// PreToolUse/Stop guard or reminder) OR an install.mts (an installer hook that
// enforces off the host machine — git signing config, keychain setup). Both are
// code that makes a rule hold; a bare README-only dir does not.
const HOOK_ENTRYPOINTS = ['index.mts', 'install.mts']

function listDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter(d => d.isDirectory())
      .map(d => d.name)
  } catch {
    return []
  }
}

// Hook names (across pulk/ and repo/) whose dir has an enforcer entrypoint.
export function collectHookEnforcers(repoRoot: string): Set<string> {
  const out = new Set<string>()
  for (const segDir of [
    path.join(repoRoot, '.claude', 'hooks', 'pulk'),
    path.join(repoRoot, '.claude', 'hooks', 'repo'),
    path.join(repoRoot, 'packages', 'ai', 'catalog', 'hooks', 'pulk'),
  ]) {
    for (const name of listDirs(segDir)) {
      if (
        name === '_shared' ||
        name === 'shared' ||
        name === 'dist' ||
        name.startsWith('.')
      ) {
        continue
      }
      const dir = path.join(segDir, name)
      if (HOOK_ENTRYPOINTS.some(f => existsSync(path.join(dir, f)))) {
        out.add(name)
      }
    }
  }
  return out
}

export interface LintRuleInventory {
  // pulk/<rule> names — the rule directories under .config/oxlint-plugin/pulk/.
  // Empty in a repo that doesn't ship the plugin (the gate's pulk arm then
  // fails open).
  readonly pulkRules: Set<string>
  // typescript/<rule> names that appear as keys in the oxlint config.
  readonly tsRules: Set<string>
}

export function collectLintRules(repoRoot: string): LintRuleInventory {
  const pulkRules = new Set<string>()
  // The plugin's layout is one `pulk/<rule-id>/` directory per rule (per
  // CLAUDE.md "Lint rules"), so a rule name is the DIRECTORY name — not a `.mts`
  // file stem. (`pulk/<id>` is the citation form; the `pulk/` prefix is
  // implicit.)
  const rulesDir = path.join(repoRoot, '.config/oxlint-plugin/pulk')
  try {
    for (const entry of readdirSync(rulesDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) {
        pulkRules.add(entry.name)
      }
    }
  } catch {
    // No plugin in this repo — leave pulkRules empty.
  }

  const tsRules = new Set<string>()
  const configPath = path.join(repoRoot, '.config/oxlintrc.json')
  try {
    const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
      rules?: Record<string, unknown> | undefined
    }
    const ruleKeys = Object.keys(config.rules ?? {})
    for (let i = 0, { length } = ruleKeys; i < length; i += 1) {
      const key = ruleKeys[i]!
      if (key.startsWith('typescript/')) {
        tsRules.add(key.slice('typescript/'.length))
      }
    }
  } catch {
    // No config or unparseable — leave tsRules empty.
  }
  return { pulkRules, tsRules }
}

function walkMts(dir: string, base: string, out: Set<string>): void {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return
  }
  for (let i = 0, { length } = entries; i < length; i += 1) {
    const name = entries[i]!
    if (name === 'node_modules' || name.startsWith('.')) {
      continue
    }
    const abs = path.join(dir, name)
    let isDir = false
    try {
      isDir = statSync(abs).isDirectory()
    } catch {
      continue
    }
    if (isDir) {
      walkMts(abs, base, out)
    } else if (name.endsWith('.mts')) {
      // Key by the path RELATIVE to .pulk/scripts/, forward-slashed, so a
      // citation `.pulk/scripts/check/foo.mts` matches key `check/foo.mts`.
      out.add(path.relative(base, normalizePath(abs)))
    }
  }
}

// Every scripts/{pulk,repo}/**/*.mts, keyed by its path under scripts/ (e.g.
// `pulk/check/foo.mts`, `repo/sync-pulk.mts`). A citation is written as
// `scripts/<key>`; the check strips the leading `scripts/` before lookup. Both
// tiers count: .pulk/scripts/ is synced executable law, scripts/repo/ is
// pulk-owned automation, the sync engine itself — both are code that
// enforces a rule when run.
export function collectScriptPaths(repoRoot: string): Set<string> {
  const base = path.join(repoRoot, 'scripts')
  const out = new Set<string>()
  for (const tier of ['pulk', 'repo']) {
    walkMts(path.join(base, tier), base, out)
  }
  const dotPulkScripts = path.join(repoRoot, '.pulk', 'scripts')
  if (existsSync(dotPulkScripts)) {
    const dotPulkRel = new Set<string>()
    walkMts(dotPulkScripts, dotPulkScripts, dotPulkRel)
    for (const rel of dotPulkRel) {
      out.add(`.pulk/scripts/${rel}`)
      out.add(`pulk/${rel}`)
    }
  }
  const pkgCheckDir = path.join(repoRoot, 'packages', 'check')
  if (existsSync(pkgCheckDir)) {
    const pkgCheckRel = new Set<string>()
    walkMts(pkgCheckDir, pkgCheckDir, pkgCheckRel)
    for (const rel of pkgCheckRel) {
      out.add(`packages/check/${rel}`)
    }
  }
  return out
}

// Absolute paths of docs/pulk/agents.md/*.md (one level — the pulk detail
// pages). These are gated alongside the CLAUDE.md pulk block.
export function collectPulkDocs(repoRoot: string): string[] {
  const primaryDir = sharedDocsPulkAgentsMdPath(repoRoot)
  const templateDir = path.join(
    repoRoot,
    'template',
    'base',
    'universal',
    'docs',
    'pulk',
    'agents.md',
  )
  const dir = existsSync(primaryDir) ? primaryDir : templateDir
  const out: string[] = []
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (let i = 0, { length } = entries; i < length; i += 1) {
    const name = entries[i]!
    if (name.endsWith('.md')) {
      out.push(path.join(dir, name))
    }
  }
  return out
}

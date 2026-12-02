#!/usr/bin/env node
/*
 * @file Whole-file commit-time gate that audits AGENTS.md `###` section bodies
 *   for informativeness. Every section between two `### ` headings must contain
 *   at least one of:
 *
 *   1. A hook citation: `(enforced by \`.claude/hooks/...`)` or `enforced by
 *      `.claude/hooks/...``
 *   2. A docs link: `[anything](docs/pulk/agents.md/...)` or `[anything](docs/...)`
 *      pointing at a same-repo detail file
 *   3. An explicit opt-out: `(advisory, no enforcement)` anywhere in the section
 *      body Sections that are pure prose without one of these three signals are
 *      reported as findings. Per the Salesforce agentic-engineering article,
 *      AGENTS.md variance is a direct quality driver; the size guard already
 *      keeps each section terse, this guard keeps each section anchored to
 *      either an enforcer or a detail page. Exit codes:
 *
 *   - 0 — every section anchors to an enforcer / docs link / advisory opt-out
 *   - 1 — at least one section is pure prose without any of the three
 */

import {
  getScriptLogger,
  writeScriptStderr,
} from '../../../process/script-output.mts'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import {
  isPulkMarkerBeginLine,
  isPulkMarkerEndLine,
} from '../../../../../packages/ai/catalog/hooks/pulk/shared/pulk/markers.mts'
import { REPO_ROOT } from '../../../paths.mts'
import { isMainModule } from '../../../process/is-main-module.mts'
import { runMain } from '../../../process/main/run.mts'
import type { ScriptMeta } from '../../../process/main/run.mts'

// Top-level `- ` bullets are rules; `## ` headings and indents are chrome.
// Only column-0 `- ` lines are audited.
const RULE_BULLET_RE = /^- (.+)$/

// Hook citation in any inline form. Sections may use either:
//   (enforced by `.claude/hooks/pulk/<name>/`)
//   `.claude/hooks/pulk/<name>/`        (bare backtick, no `enforced by`)
//   Enforced at three levels: `.claude/hooks/pulk/...`
// Match the path itself wherever it appears in the section body —
// the presence of a hook-path backtick is itself the anchor signal.
const HOOK_CITATION_RE = /[`'"]\.claude\/hooks\/[^\s'"`)]+/i

// Docs link to a same-repo detail file. Match any `[text](URL)` where
// URL contains `docs/` — covers `docs/pulk/agents.md/...`, `docs/references/...`,
// package-scoped `packages/<pkg>/docs/...`, and skill-relative `.claude/
// skills/.../docs/...`. The `[text](path)` form is the only one that
// matters; bare URLs in prose don't count.
const DOCS_LINK_RE = /\]\([^)]*\bdocs\/[^)]+\)/i

// Skill reference inside a backticked path — covers sections that point
// at a pulk skill instead of a docs/ tree. Same intent: anchor the
// section to a discoverable artifact beyond the inline prose.
const SKILL_REFERENCE_RE = /\.claude\/skills\/[^\s`)]+\/SKILL\.md/i

// Explicit opt-out markers, any equivalent form:
//   - Inline prose: `(advisory, no enforcement)`
//   - HTML comment: `<!--advisory-->` (or `<!-- advisory -->`)
// Cheaper byte-wise for terse sections that genuinely have no
// detail page. Use only when a section is a soft norm — no hook,
// no detail file. The audit passes such sections.
const ADVISORY_OPTOUT_RE =
  /\(advisory,\s*no\s*enforcement\)|<!--\s*advisory\s*-->/i

// Sections under the in-document `## 🏗️ ...` block (the project-
// specific block AFTER the pulk block in AGENTS.md). The pulk
// block runs from `## 📚 Pulk Standards` to a `<!-- END
// PULK-CANONICAL -->` marker. Audit only the pulk block — the
// repo-specific block is per-repo and may legitimately be more
// prose-heavy.

export interface Finding {
  line: number
  heading: string
}

export interface AuditResult {
  findings: Finding[]
  totalSections: number
  enforcedSections: number
}

/**
 * Audit AGENTS.md pulk block for rules anchored to enforcer/docs/advisory.
 * Ignores bullets outside the pulk block.
 */
export function audit(text: string): AuditResult {
  const lines = text.split(/\r?\n/)
  const findings: Finding[] = []
  let inPulkBlock = false
  let totalSections = 0
  let enforcedSections = 0
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i] ?? ''
    if (isPulkMarkerBeginLine(line)) {
      inPulkBlock = true
      continue
    }
    if (isPulkMarkerEndLine(line)) {
      inPulkBlock = false
      continue
    }
    if (!inPulkBlock) {
      continue
    }
    const m = RULE_BULLET_RE.exec(line)
    if (!m) {
      continue
    }
    totalSections += 1
    if (
      HOOK_CITATION_RE.test(line) ||
      DOCS_LINK_RE.test(line) ||
      SKILL_REFERENCE_RE.test(line) ||
      ADVISORY_OPTOUT_RE.test(line)
    ) {
      enforcedSections += 1
    } else {
      findings.push({ line: i + 1, heading: m[1]!.slice(0, 60) })
    }
  }
  return { findings, totalSections, enforcedSections }
}

export function main(): void {
  const mdPath = path.join(REPO_ROOT, 'AGENTS.md')
  if (!existsSync(mdPath)) {
    // No AGENTS.md — nothing to audit, exit clean.
    process.exitCode = 0
    return
  }
  const content = readFileSync(mdPath, 'utf8')
  const result = audit(content)

  const showScore = process.argv.includes('--score')
  if (showScore) {
    const pct =
      result.totalSections === 0
        ? 100
        : Math.round((result.enforcedSections * 100) / result.totalSections)
    getScriptLogger().write(
      `[check-claude-md-informativeness] informativeness score: ` +
        `${result.enforcedSections}/${result.totalSections} sections ` +
        `(${pct}%) anchor to a hook citation, docs link, or advisory opt-out.\n`,
    )
  }

  if (result.findings.length > 0) {
    writeScriptStderr(
      `[check-claude-md-informativeness] ${result.findings.length} section${
        result.findings.length === 1 ? '' : 's'
      } in the pulk block lack any of:\n\n` +
        '  1. A hook citation: `` `.claude/hooks/...` `` reference\n' +
        '  2. A docs link: `[text](docs/...)` to a detail file\n' +
        '  3. A skill reference: `.claude/skills/.../SKILL.md`\n' +
        '  4. An explicit opt-out: `(advisory, no enforcement)`\n\n' +
        'Findings (line: heading):\n\n',
    )
    for (let i = 0, { length } = result.findings; i < length; i += 1) {
      const f = result.findings[i]!
      writeScriptStderr(`  line ${f.line}: - ${f.heading}\n`)
    }
    writeScriptStderr(
      `\nFix: add an enforcer or link to a detail page. AGENTS.md is ` +
        `load-bearing context; sections without an enforcement anchor ` +
        `tend to rot.\n\n`,
    )
    process.exitCode = 1
    return
  }

  if (!showScore) {
    getScriptLogger().write(
      `[check-claude-md-informativeness] all ${result.totalSections} pulk ` +
        `sections anchor to an enforcer, docs link, or advisory opt-out.\n`,
    )
  }
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'checks every AGENTS.md section anchors to a hook, docs link, or advisory opt-out',
  help: `Usage: node .pulk/scripts/check/agent/md/rules-are-informative.mts [flags]

  --score  print the informativeness score line`,
  intents: [
    'check agent md rules are informative',
    'check every agents.md section anchors to a hook, docs link, or advisory opt-out',
  ],
  json: 'result',
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

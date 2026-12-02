#!/usr/bin/env node
/**
 * @file Enforce non-regression of Codify floor-coverage metrics against
 *   `data/codify-floor.json`: CLI `intents %`, `help %`, `mutates %`,
 *   declared `replaces` and `recipes` counts, autofix-wired checker count,
 *   golden routing accuracy %, broken script imports, skill multi-line bash
 *   and raw-CLI counts, and workflow long `run:` block counts across repo,
 *   ship, and template workflows.
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { buildScriptCatalog } from '../catalog/run.mts'
import type { ScriptCatalog } from '../catalog/run.mts'
import { scanProseRecipes } from './prose-recipes.mts'
import { checkScriptImports } from './script-imports.mts'
import {
  checkShipAndTemplateWorkflowLongRuns,
  checkWorkflows,
  countWorkflowAllowRuns,
} from './workflows.mts'
import { countSkillRawCliInvocations } from '../codify-floor-types.mts'
import type {
  CodifyFloorBaseline,
  CodifyFloorMetricKey,
  CodifyFloorMetrics,
  CodifyFloorSummary,
  CodifyFloorViolation,
} from '../codify-floor-types.mts'
import { AUTOFIX_WIRED_CHECKERS } from '../fixers.mts'
import { readJsonCached } from '../cache/json.mts'
import { evaluateRoutingAccuracy } from '../route/golden.mts'
import { buildActionsRegistry } from '../route/run.mts'
import { REPO_ROOT, isMainModule, runMain } from '../runtime.mts'
import type { ScriptMeta } from '../runtime.mts'
import { hasRepoFile } from '../shared.mts'

export { countSkillRawCliInvocations } from '../codify-floor-types.mts'
export type {
  CodifyFloorBaseline,
  CodifyFloorMetricKey,
  CodifyFloorMetrics,
  CodifyFloorSummary,
  CodifyFloorViolation,
} from '../codify-floor-types.mts'

export const DEFAULT_CODIFY_FLOOR_PATH = 'data/codify-floor.json'

function roundPct(count: number, total: number): number {
  if (total === 0) {
    return 100
  }
  return Number(((count / total) * 100).toFixed(1))
}

export function measureCodifyFloor(
  rootDir = REPO_ROOT,
  precomputedCatalog?: ScriptCatalog,
): CodifyFloorMetrics {
  const catalog = precomputedCatalog ?? buildScriptCatalog(rootDir)
  const clis = catalog.scripts.filter(entry => entry.isCli)
  let intentsCount = 0
  let helpCount = 0
  let mutatesCount = 0
  let replacesCount = 0
  let recipesCount = 0
  let operatorCliCount = 0
  let operatorRecipesCount = 0
  for (const cli of clis) {
    if (cli.intents && cli.intents.length > 0) {
      intentsCount += 1
    }
    if (cli.help && cli.help.trim().length > 0) {
      helpCount += 1
    }
    if (cli.mutates !== undefined) {
      mutatesCount += 1
    }
    if (cli.replaces && cli.replaces.length > 0) {
      replacesCount += cli.replaces.length
    }
    if (cli.recipes && cli.recipes.length > 0) {
      recipesCount += cli.recipes.length
    }
    if (cli.path.startsWith('scripts/')) {
      operatorCliCount += 1
      if (cli.recipes && cli.recipes.length > 0) {
        operatorRecipesCount += 1
      }
    }
  }

  const skillRoots: string[] = []
  if (existsSync(path.resolve(rootDir, 'packages/ai/catalog/skills'))) {
    skillRoots.push('packages/ai/catalog/skills')
  }
  if (existsSync(path.resolve(rootDir, 'skills'))) {
    skillRoots.push('skills')
  }
  const proseSummary =
    skillRoots.length > 0
      ? scanProseRecipes(rootDir, { paths: skillRoots, maxLines: 3 })
      : { ok: true, scannedFiles: 0, violations: [] }
  const skillMultilineBashCount = proseSummary.violations.filter(
    v => v.rule === 'long-shell-recipe' || v.commandLines > 3,
  ).length
  const skillRawCliCount = countSkillRawCliInvocations(rootDir, skillRoots)

  const wfSummary = checkWorkflows(rootDir, '.github/workflows')
  const workflowLongRunCount = wfSummary.violations.filter(
    v => v.rule === 'thin-workflows',
  ).length
  const shipAndTemplateWorkflowLongRunsCount =
    checkShipAndTemplateWorkflowLongRuns(rootDir).violations.length
  const workflowAllowRunCount = countWorkflowAllowRuns(rootDir)
  const brokenScriptImportsCount = checkScriptImports(rootDir).violations.length
  const registry = buildActionsRegistry(rootDir, catalog)
  const routingAccuracyPct = evaluateRoutingAccuracy(registry).accuracyPct
  const tasks = registry.actions.filter(a => a.kind === 'task')
  const taskIntentsCount = tasks.filter(
    t => t.intents && t.intents.length > 0,
  ).length

  return {
    cliCount: clis.length,
    intentsCount,
    intentsPct: roundPct(intentsCount, clis.length),
    helpCount,
    helpPct: roundPct(helpCount, clis.length),
    mutatesCount,
    mutatesPct: roundPct(mutatesCount, clis.length),
    taskCount: tasks.length,
    taskIntentsCount,
    taskIntentsPct: roundPct(taskIntentsCount, tasks.length),
    operatorCliCount,
    operatorRecipesCount,
    operatorRecipesPct: roundPct(operatorRecipesCount, operatorCliCount),
    replacesCount,
    recipesCount,
    autofixCheckersCount: AUTOFIX_WIRED_CHECKERS.length,
    brokenScriptImportsCount,
    routingAccuracyPct,
    skillMultilineBashCount,
    skillRawCliCount,
    workflowLongRunCount,
    shipAndTemplateWorkflowLongRunsCount,
    workflowAllowRunCount,
  }
}

const OPTIONAL_BASELINE_KEYS: ReadonlyArray<keyof CodifyFloorBaseline> = [
  'maxBrokenScriptImports',
  'minRoutingAccuracyPct',
  'minMutatesPct',
  'minTaskIntentsPct',
  'minOperatorRecipesPct',
  'minRecipesCount',
  'minAutofixCheckersCount',
  'maxShipAndTemplateWorkflowLongRuns',
  'maxWorkflowAllowRunCount',
  'maxSkillRawCliCount',
]

function isValidBaseline(
  raw: Partial<CodifyFloorBaseline>,
): raw is CodifyFloorBaseline {
  if (
    !raw ||
    typeof raw !== 'object' ||
    raw.schemaVersion !== 1 ||
    typeof raw.minIntentsPct !== 'number' ||
    typeof raw.minHelpPct !== 'number' ||
    typeof raw.minReplacesCount !== 'number' ||
    typeof raw.maxSkillMultilineBashCount !== 'number' ||
    typeof raw.maxWorkflowLongRunCount !== 'number'
  ) {
    return false
  }
  for (const key of OPTIONAL_BASELINE_KEYS) {
    if (raw[key] !== undefined && typeof raw[key] !== 'number') {
      return false
    }
  }
  return true
}

function readFloorBaseline(rootDir: string): {
  present: boolean
  baseline?: CodifyFloorBaseline
  error?: string
} {
  if (!hasRepoFile(rootDir, DEFAULT_CODIFY_FLOOR_PATH)) {
    return { present: false }
  }
  try {
    const raw = readJsonCached(
      rootDir,
      DEFAULT_CODIFY_FLOOR_PATH,
    ) as Partial<CodifyFloorBaseline>
    if (!isValidBaseline(raw)) {
      return {
        present: true,
        error: `Malformed ${DEFAULT_CODIFY_FLOOR_PATH}; expected schemaVersion 1 with numeric floor thresholds.`,
      }
    }
    return { present: true, baseline: raw }
  } catch (error) {
    return {
      present: true,
      error: `Failed to parse ${DEFAULT_CODIFY_FLOOR_PATH}: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

function checkMin(
  violations: CodifyFloorViolation[],
  metric: CodifyFloorMetricKey,
  actual: number,
  threshold: number | undefined,
  label: string,
  suffix = '',
): void {
  if (threshold !== undefined && actual < threshold) {
    violations.push({
      metric,
      actual,
      threshold,
      message: `${label} regressed to ${actual}${suffix} (floor ${threshold}${suffix}).`,
    })
  }
}

function checkMax(
  violations: CodifyFloorViolation[],
  metric: CodifyFloorMetricKey,
  actual: number,
  threshold: number | undefined,
  label: string,
): void {
  if (threshold !== undefined && actual > threshold) {
    violations.push({
      metric,
      actual,
      threshold,
      message: `${label} regressed to ${actual} (ceiling ${threshold}).`,
    })
  }
}

export function checkCodifyFloor(
  rootDir = REPO_ROOT,
  precomputedCatalog?: ScriptCatalog,
): CodifyFloorSummary {
  const metrics = measureCodifyFloor(rootDir, precomputedCatalog)
  const loaded = readFloorBaseline(rootDir)
  if (!loaded.present) {
    return { ok: true, present: false, metrics, violations: [] }
  }
  const violations: CodifyFloorViolation[] = []
  if (loaded.error || !loaded.baseline) {
    violations.push({
      metric: 'baselineSchema',
      actual: 0,
      threshold: 1,
      message: loaded.error ?? `Invalid ${DEFAULT_CODIFY_FLOOR_PATH}`,
    })
    return { ok: false, present: true, metrics, violations }
  }

  const b = loaded.baseline
  checkMin(
    violations,
    'intentsPct',
    metrics.intentsPct,
    b.minIntentsPct,
    'CLI intents coverage',
    '%',
  )
  checkMin(
    violations,
    'helpPct',
    metrics.helpPct,
    b.minHelpPct,
    'CLI help coverage',
    '%',
  )
  checkMin(
    violations,
    'replacesCount',
    metrics.replacesCount,
    b.minReplacesCount,
    'Declared replaces patterns',
  )
  checkMax(
    violations,
    'skillMultilineBashCount',
    metrics.skillMultilineBashCount,
    b.maxSkillMultilineBashCount,
    'Skill multi-line bash block count',
  )
  checkMax(
    violations,
    'workflowLongRunCount',
    metrics.workflowLongRunCount,
    b.maxWorkflowLongRunCount,
    'Workflow long run: block count',
  )
  checkMax(
    violations,
    'brokenScriptImportsCount',
    metrics.brokenScriptImportsCount,
    b.maxBrokenScriptImports,
    'Broken static script imports',
  )
  checkMin(
    violations,
    'routingAccuracyPct',
    metrics.routingAccuracyPct,
    b.minRoutingAccuracyPct,
    'Golden routing accuracy',
    '%',
  )
  checkMin(
    violations,
    'mutatesPct',
    metrics.mutatesPct,
    b.minMutatesPct,
    'CLI mutates metadata coverage',
    '%',
  )
  checkMin(
    violations,
    'taskIntentsPct',
    metrics.taskIntentsPct,
    b.minTaskIntentsPct,
    'Package task intents coverage',
    '%',
  )
  checkMin(
    violations,
    'operatorRecipesPct',
    metrics.operatorRecipesPct,
    b.minOperatorRecipesPct,
    'Operator scripts recipes coverage',
    '%',
  )
  checkMin(
    violations,
    'recipesCount',
    metrics.recipesCount,
    b.minRecipesCount,
    'Declared CLI recipes count',
  )
  checkMin(
    violations,
    'autofixCheckersCount',
    metrics.autofixCheckersCount,
    b.minAutofixCheckersCount,
    'Autofix-wired codify checkers',
  )
  checkMax(
    violations,
    'shipAndTemplateWorkflowLongRunsCount',
    metrics.shipAndTemplateWorkflowLongRunsCount,
    b.maxShipAndTemplateWorkflowLongRuns,
    'Ship/template workflow long run: blocks',
  )
  checkMax(
    violations,
    'workflowAllowRunCount',
    metrics.workflowAllowRunCount,
    b.maxWorkflowAllowRunCount,
    'Workflow allow-run suppression count',
  )
  checkMax(
    violations,
    'skillRawCliCount',
    metrics.skillRawCliCount,
    b.maxSkillRawCliCount,
    'Skill raw CLI command count',
  )

  return {
    ok: violations.length === 0,
    present: true,
    metrics,
    baseline: b,
    violations,
  }
}

export function buildRatchetedBaseline(
  metrics: CodifyFloorMetrics,
): CodifyFloorBaseline {
  return {
    schemaVersion: 1,
    minIntentsPct: metrics.intentsPct,
    minHelpPct: metrics.helpPct,
    minMutatesPct: metrics.mutatesPct,
    minTaskIntentsPct: metrics.taskIntentsPct,
    minOperatorRecipesPct: metrics.operatorRecipesPct,
    minReplacesCount: metrics.replacesCount,
    minRecipesCount: metrics.recipesCount,
    minAutofixCheckersCount: metrics.autofixCheckersCount,
    minRoutingAccuracyPct: metrics.routingAccuracyPct,
    maxBrokenScriptImports: metrics.brokenScriptImportsCount,
    maxSkillMultilineBashCount: metrics.skillMultilineBashCount,
    maxSkillRawCliCount: metrics.skillRawCliCount,
    maxWorkflowLongRunCount: metrics.workflowLongRunCount,
    maxShipAndTemplateWorkflowLongRuns:
      metrics.shipAndTemplateWorkflowLongRunsCount,
    maxWorkflowAllowRunCount: metrics.workflowAllowRunCount,
  }
}

export function runCheckCodifyFloorCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  if (args.includes('--write-baseline')) {
    const metrics = measureCodifyFloor(rootDir)
    const baseline = buildRatchetedBaseline(metrics)
    const abs = path.resolve(rootDir, DEFAULT_CODIFY_FLOOR_PATH)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8')
    if (args.includes('--json')) {
      console.log(JSON.stringify({ ok: true, baseline, metrics }, null, 2))
    } else {
      console.log(
        `Wrote ${DEFAULT_CODIFY_FLOOR_PATH} (intents=${baseline.minIntentsPct}%, help=${baseline.minHelpPct}%, mutates=${baseline.minMutatesPct}%, taskIntents=${baseline.minTaskIntentsPct}%, operatorRecipes=${baseline.minOperatorRecipesPct}%, routing=${baseline.minRoutingAccuracyPct}%, brokenImports=${baseline.maxBrokenScriptImports}, replaces=${baseline.minReplacesCount}, recipes=${baseline.minRecipesCount}, autofix=${baseline.minAutofixCheckersCount}, skillBash=${baseline.maxSkillMultilineBashCount}, skillRawCli=${baseline.maxSkillRawCliCount}, workflowRuns=${baseline.maxWorkflowLongRunCount}, shipTplRuns=${baseline.maxShipAndTemplateWorkflowLongRuns}, workflowAllowRuns=${baseline.maxWorkflowAllowRunCount}).`,
      )
    }
    return 0
  }

  const summary = checkCodifyFloor(rootDir)
  if (args.includes('--json')) {
    console.log(JSON.stringify(summary, null, 2))
  } else if (summary.ok) {
    const m = summary.metrics
    console.log(
      `Codify floor ratchet passed (intents=${m.intentsPct}%, help=${m.helpPct}%, mutates=${m.mutatesPct}%, taskIntents=${m.taskIntentsPct}%, operatorRecipes=${m.operatorRecipesPct}%, routing=${m.routingAccuracyPct}%, brokenImports=${m.brokenScriptImportsCount}, replaces=${m.replacesCount}, recipes=${m.recipesCount}, autofix=${m.autofixCheckersCount}, skillBash=${m.skillMultilineBashCount}, skillRawCli=${m.skillRawCliCount}, workflowRuns=${m.workflowLongRunCount}, shipTplRuns=${m.shipAndTemplateWorkflowLongRunsCount}, workflowAllowRuns=${m.workflowAllowRunCount}).`,
    )
  } else {
    for (const v of summary.violations) {
      console.error(`FAIL [codify-floor:${v.metric}] ${v.message}`)
    }
  }
  return summary.ok ? 0 : 1
}

const meta: ScriptMeta = {
  describe:
    'Enforce non-regression floor ratchet for codify coverage, imports, routing accuracy, autofix wiring, skill hygiene, and workflow run blocks',
  help: 'Usage: node packages/check/codify/checks/codify-floor.mts [--write-baseline] [--json]',
  json: 'native',
  intents: [
    'check codify floor coverage ratchet',
    'verify codify coverage non-regression',
  ],
  mutates: false,
  replaces: ['ratchet codify floor'],
  recipes: [
    {
      intent: 'ratchet codify floor baseline',
      args: ['--write-baseline'],
      mutates: true,
      describe:
        'Measure current codify coverage metrics and write data/codify-floor.json',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runCheckCodifyFloorCli, meta)
}

#!/usr/bin/env node
/**
 * @file Unified codify gate: verifies script catalog freshness, script
 *   output provenance/freshness (including `*.generated.*` files), and
 *   prose-vs-code discipline across the repo.
 */

import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { REPO_ROOT, isMainModule, runMain } from './runtime.mts'
import type { ScriptMeta } from './runtime.mts'
import {
  DEFAULT_CATALOG_PATH,
  buildScriptCatalog,
  buildScriptCatalogAsync,
  findUndocumentedClis,
  isCatalogCurrent,
  renderCatalogJson,
  validateCatalogQuality,
} from './catalog/run.mts'
import type { ScriptCatalog } from './catalog/run.mts'
import { checkCodifyFloor } from './checks/codify-floor.mts'
import {
  checkScriptOutputs,
  checkScriptOutputsAsync,
  findMisplacedConfigData,
} from './checks/outputs.mts'
import type {
  AsyncExecRunner,
  ExecRunner,
  OutputsCheckSummary,
} from './checks/outputs.mts'
import { logReportFailures } from './report.mts'
import type { CodifyReport } from './report.mts'
import {
  runRepoSectionChecks,
  withPrefetchedRepoIndexAsync,
} from './runner.mts'
import { evaluateFileWrite, evaluateShellCommand } from './hook/shell.mts'
import { runSafeAutofixers } from './fixers.mts'
import { runLawUpstreamRegistryCli } from './laws/registry.mts'
import { runMineLawsCli } from './laws/mine.mts'
import { reportToSarif } from './sarif.mts'
import { runScorecardCli } from './scorecard.mts'
import { runScopedChecksCli } from './scoped/run.mts'
import { withRepoFileIndex } from './shared.mts'

export type { CodifyReport }

export function verifyShellHookHealth(
  rootDir: string,
  probes?: {
    evaluateShell?: typeof evaluateShellCommand
    evaluateWrite?: typeof evaluateFileWrite
  },
): {
  ok: boolean
  checked: number
  reason?: string
} {
  const evalCheck = (probes?.evaluateShell ?? evaluateShellCommand)(
    "node -e \"fs.writeFileSync('a', 'b')\"",
    { rootDir },
  )
  const writeCheck = (probes?.evaluateWrite ?? evaluateFileWrite)(
    'data/example.generated.json',
    { rootDir },
  )
  const ok = evalCheck.decision === 'block' && writeCheck.decision === 'block'
  return {
    ok,
    checked: 2,
    ...(ok
      ? {}
      : {
          reason:
            'check-shell-hook self-check failed to block inline eval or generated file write',
        }),
  }
}

function assembleReport(
  rootDir: string,
  outputsSummary: OutputsCheckSummary,
  includeDocs: boolean,
  precomputed?: ReturnType<typeof runRepoSectionChecks>,
  precomputedCatalog?: ScriptCatalog,
): CodifyReport {
  const catalog = precomputedCatalog ?? buildScriptCatalog(rootDir)
  const catalogAbs = path.resolve(rootDir, DEFAULT_CATALOG_PATH)
  const catalogOk = existsSync(catalogAbs)
    ? isCatalogCurrent(
        readFileSync(catalogAbs, 'utf8'),
        renderCatalogJson(catalog),
        false,
      )
    : false
  const undocumentedClis = findUndocumentedClis(catalog)
  const catalogQuality = validateCatalogQuality(catalog)
  const misplaced = findMisplacedConfigData(rootDir)
  const dataPlacementOk = misplaced.length === 0
  const { ok: sectionsOk, sections } =
    precomputed ?? runRepoSectionChecks(rootDir, includeDocs)
  const codifyFloorSummary = checkCodifyFloor(rootDir, catalog)
  const shellHook = verifyShellHookHealth(rootDir)

  const ok =
    catalogOk &&
    undocumentedClis.length === 0 &&
    catalogQuality.ok &&
    outputsSummary.ok &&
    dataPlacementOk &&
    sectionsOk &&
    codifyFloorSummary.ok &&
    shellHook.ok

  return {
    ok,
    catalog: {
      ok: catalogOk && undocumentedClis.length === 0 && catalogQuality.ok,
      scriptCount: catalog.scriptCount,
      cliCount: catalog.cliCount,
      undocumentedClis,
      ...(catalogOk
        ? {}
        : {
            reason: `Stale ${DEFAULT_CATALOG_PATH}; run: pnpm run gen:catalog`,
          }),
    },
    catalogQuality,
    outputs: {
      ok: outputsSummary.ok,
      checked: outputsSummary.checked,
      failures: outputsSummary.results
        .filter(item => !item.ok)
        .map(item => ({
          output: item.output,
          generator: item.generator,
          reason: item.reason,
          ...(item.fixCommand ? { fixCommand: item.fixCommand } : {}),
          ...(item.fix ? { fix: item.fix } : {}),
        })),
      unregistered: outputsSummary.unregistered,
    },
    dataPlacement: {
      ok: dataPlacementOk,
      misplaced,
    },
    ...sections,
    codifyFloor: {
      ok: codifyFloorSummary.ok,
      present: codifyFloorSummary.present,
      metrics: codifyFloorSummary.metrics,
      ...(codifyFloorSummary.baseline
        ? { baseline: codifyFloorSummary.baseline }
        : {}),
      violations: codifyFloorSummary.violations.length,
    },
    shellHook,
  }
}

export function runCodifyChecks(
  rootDir = REPO_ROOT,
  options: {
    skipOutputs?: boolean
    includeDocs?: boolean
    runner?: ExecRunner
  } = {},
): CodifyReport {
  return withRepoFileIndex(rootDir, () => {
    const outputsSummary = options.skipOutputs
      ? { ok: true, checked: 0, results: [], unregistered: [] }
      : checkScriptOutputs(rootDir, { runner: options.runner })
    return assembleReport(rootDir, outputsSummary, Boolean(options.includeDocs))
  })
}

export async function runCodifyChecksAsync(
  rootDir = REPO_ROOT,
  options: {
    skipOutputs?: boolean
    includeDocs?: boolean
    runner?: AsyncExecRunner
    concurrency?: number
  } = {},
): Promise<CodifyReport> {
  return await withPrefetchedRepoIndexAsync(
    rootDir,
    true,
    async (_index, ready) => {
      const outputsPromise = options.skipOutputs
        ? Promise.resolve({
            ok: true,
            checked: 0,
            results: [],
            unregistered: [],
          })
        : checkScriptOutputsAsync(rootDir, {
            runner: options.runner,
            concurrency: options.concurrency,
          })
      const catalogPromise = buildScriptCatalogAsync(rootDir)
      await ready
      const sectionResult = runRepoSectionChecks(
        rootDir,
        Boolean(options.includeDocs),
      )
      const [outputsSummary, catalog] = await Promise.all([
        outputsPromise,
        catalogPromise,
      ])
      return assembleReport(
        rootDir,
        outputsSummary,
        Boolean(options.includeDocs),
        sectionResult,
        catalog,
      )
    },
  )
}

function emitCodifyReport(
  report: CodifyReport,
  args: readonly string[],
): number {
  if (args.includes('--sarif')) {
    console.log(JSON.stringify(reportToSarif(report), null, 2))
  } else if (args.includes('--json')) {
    console.log(JSON.stringify(report, null, 2))
  } else if (report.ok) {
    console.log(
      `codify check passed (${report.catalog.scriptCount} scripts cataloged, ${report.outputs.checked} script output(s) verified, ${report.proseRecipes.scannedFiles} prose file(s) clean).`,
    )
  } else {
    logReportFailures(report)
  }
  return report.ok ? 0 : 1
}

function dispatchEarlyCliMode(
  args: readonly string[],
  rootDir: string,
): number | undefined {
  if (args.includes('--mine-laws')) {
    return runMineLawsCli(args, rootDir)
  }
  if (
    args.includes('--changed-only') ||
    args.includes('--staged') ||
    args.includes('--list-checks') ||
    args.some(
      a =>
        a === '--files' ||
        a.startsWith('--files=') ||
        a === '--group' ||
        a.startsWith('--group='),
    )
  ) {
    return runScopedChecksCli(args, rootDir)
  }
  if (args.includes('--fix') || args.includes('--fix-dry-run')) {
    runSafeAutofixers(rootDir, { dryRun: args.includes('--fix-dry-run') })
  }
  return undefined
}

export function runCodifyCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
  runner?: ExecRunner,
): number {
  const early = dispatchEarlyCliMode(args, rootDir)
  if (early !== undefined) {
    return early
  }
  const report = runCodifyChecks(rootDir, {
    skipOutputs: args.includes('--skip-outputs'),
    includeDocs: args.includes('--include-docs'),
    runner,
  })
  return emitCodifyReport(report, args)
}

export async function runCodifyCliAsync(
  args: readonly string[],
  rootDir = REPO_ROOT,
  runner?: AsyncExecRunner,
): Promise<number> {
  if (args.includes('--audit-upstreams')) {
    return await runLawUpstreamRegistryCli(args, rootDir)
  }
  if (args.includes('--scorecard')) {
    return runScorecardCli(args, rootDir)
  }
  const early = dispatchEarlyCliMode(args, rootDir)
  if (early !== undefined) {
    return early
  }
  const report = await runCodifyChecksAsync(rootDir, {
    skipOutputs: args.includes('--skip-outputs'),
    includeDocs: args.includes('--include-docs'),
    runner,
  })
  return emitCodifyReport(report, args)
}

const meta: ScriptMeta = {
  describe:
    'Run all codify checks (script catalog, outputs, parity, rule packs, scoped --changed-only, --fix, --mine-laws)',
  help: 'Usage: node check.mts [--skip-outputs] [--include-docs] [--changed-only|--staged|--files a,b|--group <g>] [--fix|--fix-dry-run] [--mine-laws] [--list-checks] [--json]',
  json: 'native',
  mutates: false,
  recipes: [
    {
      intent: 'run codify checks on changed files only',
      args: ['--changed-only'],
      mutates: false,
      describe: 'Run scoped codify checks for changed files only',
    },
    {
      intent: 'emit codify impact scorecard json',
      args: ['--scorecard', '--json'],
      mutates: false,
      describe: 'Generate the quantified codify impact scorecard as JSON',
    },
  ],
  intents: ['run all codify checks', 'run unified codify gate'],
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCodifyCliAsync, meta)
}

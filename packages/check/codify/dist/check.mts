#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating to the self-contained codify bundle.
 */

// @ts-expect-error -- untyped self-contained Rolldown ESM bundle
import * as bundle from './codify.generated.mjs'

export interface CodifyReport {
  ok: boolean
  catalog: {
    ok: boolean
    scriptCount: number
    cliCount: number
    undocumentedClis: string[]
    reason?: string
  }
  catalogQuality: {
    ok: boolean
    checkedCount: number
    violations: Array<{ path: string; field: string; message: string }>
  }
  outputs: {
    ok: boolean
    checked: number
    failures: Array<{ output: string; generator: string; reason?: string }>
    unregistered: string[]
  }
  dataPlacement: {
    ok: boolean
    misplaced: string[]
  }
  proseRecipes: {
    ok: boolean
    scannedFiles: number
    violations: number
  }
  agentsIndex: {
    ok: boolean
    nonEmptyLines: number
    indexedDocs: string[]
    violations: string[]
  }
  [key: string]: unknown
}

export const runCodifyChecks: (
  rootDir?: string,
  options?: Record<string, unknown>,
) => CodifyReport = bundle.runCodifyChecks
export const runCodifyChecksAsync: (
  rootDir?: string,
  options?: Record<string, unknown>,
) => Promise<CodifyReport> = bundle.runCodifyChecksAsync
export const runCodifyCliAsync: (
  args: readonly string[],
  rootDir?: string,
) => Promise<number> = bundle.runCodifyCliAsync

const meta = {
  describe:
    'Run all codify checks (script catalog, outputs, parity, rule packs, scoped --changed-only, --fix, --mine-laws)',
  help: 'Usage: node .pulk/scripts/codify/check.mts [--skip-outputs] [--include-docs] [--changed-only|--staged|--files a,b|--group <g>] [--fix|--fix-dry-run] [--mine-laws] [--list-checks] [--json]',
  json: 'native' as const,
  intents: ['run all codify checks', 'run unified codify gate'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (bundle.isMainModule(import.meta.url)) {
  bundle.runMain(runCodifyCliAsync, meta)
}

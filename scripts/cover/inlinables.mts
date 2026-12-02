#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for top-level `packages/pasta/src/`
 *   inlinables.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_INLINABLES_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:inlinables',
  lineThreshold: 99,
  includes: [
    'packages/pasta/src/safe-delete.mts',
    'packages/pasta/src/detect-agent.mts',
    'packages/pasta/src/run-check.cjs',
    'packages/pasta/src/storage-paths.mts',
    'packages/pasta/src/run.mts',
    'packages/pasta/src/constants/time.mts',
    'packages/pasta/src/constants/testing.mts',
    'packages/pasta/src/exe/shared.mts',
    'packages/pasta/src/github/constants.mts',
    'packages/pasta/src/read-json.mts',
    'packages/pasta/src/json/jsonl.mts',
    'packages/pasta/src/constants/github.mts',
    'packages/pasta/src/stdio/stdout.mts',
    'packages/pasta/src/promises/debounce.mts',
    'packages/pasta/src/promises/retry.mts',
    'packages/pasta/src/fs/allowed-dirs-cache.mts',
    'packages/pasta/src/paths/packages.mts',
  ],
  testPatterns: ['test/packages/pasta/src/top-level-coverage.test.mts'],
}

export function runCoverInlinablesCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_INLINABLES_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run 99% line coverage tests for top-level packages/pasta/src inlinables',
  help: 'Usage: node scripts/cover/inlinables.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: ['run inlinables coverage', 'check pasta inlinables coverage'],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverInlinablesCli, SCRIPT_META)
}

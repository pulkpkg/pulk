#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for `bin/**` CLI entrypoints.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_BIN_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:bin',
  lineThreshold: 99,
  includes: ['bin/**'],
  testPatterns: ['test/bin/*.test.mts'],
}

export function runCoverBinCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_BIN_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run 99% line coverage tests for bin/** CLI entrypoints',
  help: 'Usage: node scripts/cover/bin.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: ['run bin coverage', 'check bin cli test coverage'],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverBinCli, SCRIPT_META)
}

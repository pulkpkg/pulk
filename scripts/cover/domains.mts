#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for Pulk domain packages and presets.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_DOMAINS_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:domains',
  lineThreshold: 99,
  conditions: ['source'],
  includes: [
    'packages/ai/**',
    'packages/check/**',
    'packages/fmt/**',
    'packages/lint/**',
    'packages/ai/mcp/**',
    'packages/pasta/**',
    'packages/sec/**',
    'packages/ship/**',
    'src/pulk/presets.mts',
  ],
  testPatterns: ['test/pulk/domains/*.test.mts'],
}

export function runCoverDomainsCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_DOMAINS_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run 99% line coverage tests for Pulk domain packages and presets',
  help: 'Usage: node scripts/cover/domains.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: ['run domains coverage', 'check domain package coverage'],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverDomainsCli, SCRIPT_META)
}

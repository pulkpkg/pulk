#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for `packages/pasta/rolldown/plugins/**`.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_ROLLDOWN_PLUGINS_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:rolldown-plugins',
  lineThreshold: 99,
  withTestTools: true,
  includes: ['packages/pasta/rolldown/plugins/**'],
  testPatterns: [
    'test/pulk/rolldown.test.mts',
    'test/pulk/rolldown-direct-cjs-calls.test.mts',
  ],
}

export function runCoverRolldownPluginsCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_ROLLDOWN_PLUGINS_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run 99% line coverage tests for packages/pasta/rolldown/plugins/**',
  help: 'Usage: node scripts/cover/rolldown-plugins.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: [
    'run rolldown plugins coverage',
    'check rolldown plugin test coverage',
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverRolldownPluginsCli, SCRIPT_META)
}

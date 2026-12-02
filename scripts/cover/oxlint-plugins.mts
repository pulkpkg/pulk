#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for custom `.config/oxlint-plugin/**` rules.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_OXLINT_PLUGINS_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:oxlint-plugins',
  lineThreshold: 99,
  includes: ['.config/oxlint-plugin/**'],
  testPatterns: [
    'test/pulk/unit/oxlint-plugin/lib/**/*.test.mts',
    'test/pulk/unit/oxlint-plugin/pulk/*/index.test.mts',
  ],
}

export function runCoverOxlintPluginsCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_OXLINT_PLUGINS_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run 99% line coverage tests for .config/oxlint-plugin/** rules',
  help: 'Usage: node scripts/cover/oxlint-plugins.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: ['run oxlint plugins coverage', 'check oxlint plugin test coverage'],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverOxlintPluginsCli, SCRIPT_META)
}

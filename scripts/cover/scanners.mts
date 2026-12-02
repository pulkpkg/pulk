#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for Pulk security scanner packages.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_SCANNERS_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:scanners',
  lineThreshold: 99,
  conditions: ['source'],
  includes: [
    'packages/core-security-scanner/**',
    'packages/bun-security-scanner/**',
    'packages/aube-security-scanner/**',
    'packages/opencode-security-plugin/**',
  ],
  testPatterns: ['test/pulk/security/*.test.mts'],
}

export function runCoverScannersCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_SCANNERS_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run 99% line coverage tests for Pulk security scanner packages',
  help: 'Usage: node scripts/cover/scanners.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: ['run scanners coverage', 'check security scanner test coverage'],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverScannersCli, SCRIPT_META)
}

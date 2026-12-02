#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for `scripts/audit/**` and
 *   `scripts/process/**` automation modules.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_AUDIT_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:audit',
  lineThreshold: 99,
  includes: ['scripts/audit/**', 'scripts/process/**'],
  testPatterns: [
    'test/scripts/audit/**/*.test.mts',
    'test/scripts/process/*.test.mts',
  ],
  withTestTools: true,
}

export function runCoverAuditCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_AUDIT_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run 99% line coverage tests for scripts/audit/** and scripts/process/** automation modules',
  help: 'Usage: node scripts/cover/audit.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: [
    'run audit scripts coverage',
    'check scripts/audit line coverage floor',
  ],
  recipes: [
    {
      intent: 'preview audit scripts coverage dry run',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview audit scripts coverage command without executing',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverAuditCli, SCRIPT_META)
}

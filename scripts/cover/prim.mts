#!/usr/bin/env node
/**
 * @file Run 99% line coverage gate for `packages/prim/src/**`.
 */

import { isMainModule, runMain } from '../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../packages/check/codify/runtime.mts'
import { runNodeCoverageLaneCli } from './node-coverage-lane.mts'
import type { NodeCoverageLaneSpec } from './node-coverage-lane.mts'

export const COVER_PRIM_SPEC: NodeCoverageLaneSpec = {
  name: 'cover:prim',
  lineThreshold: 99,
  withTestTools: true,
  includes: ['packages/prim/src/**'],
  testPatterns: ['test/pulk/prim/**/*.test.mts'],
}

export function runCoverPrimCli(args: readonly string[]): number {
  return runNodeCoverageLaneCli(COVER_PRIM_SPEC, args)
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Run 99% line coverage tests for packages/prim/src/**',
  help: 'Usage: node scripts/cover/prim.mts [--dry-run] [--json]',
  json: 'native',
  mutates: false,
  heavyJob: 'coverage',
  intents: ['run prim coverage', 'check prim package test coverage'],
}

if (isMainModule(import.meta.url)) {
  runMain(runCoverPrimCli, SCRIPT_META)
}

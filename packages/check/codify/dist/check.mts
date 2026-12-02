#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating to the self-contained codify bundle.
 */

import {
  isMainModule,
  runCodeIsLawCliAsync,
  runMain,
} from './codify.generated.mjs'

const meta = {
  describe:
    'Run all codify checks (script catalog, outputs, parity, rule packs, scoped --changed-only, --fix, --mine-laws)',
  help: 'Usage: node .pulk/scripts/codify/check.mts [--skip-outputs] [--include-docs] [--changed-only|--staged|--files a,b|--group <g>] [--fix|--fix-dry-run] [--mine-laws] [--list-checks] [--json]',
  json: 'native' as const,
  intents: ['run all codify checks', 'run unified codify gate'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCodeIsLawCliAsync, meta)
}

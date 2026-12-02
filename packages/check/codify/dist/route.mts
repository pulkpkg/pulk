#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating intent routing and actions registry
 *   generation to the self-contained codify bundle.
 */

import { isMainModule, runMain, runRouteCli } from './codify.generated.mjs'

const meta = {
  describe:
    'Build/verify data/actions-registry.generated.json and route intents to canonical CLIs',
  help: 'Usage: node .pulk/scripts/codify/route.mts [<intent>|--write|--check|--json|--exec|--out <path>]',
  json: 'native' as const,
  intents: [
    'route intent to canonical cli script',
    'find canonical script for task',
    'build actions registry',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runRouteCli, meta)
}

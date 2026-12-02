#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating prose-vs-code recipe scanning to the
 *   self-contained codify bundle.
 */

import {
  isMainModule,
  runCheckProseRecipesCli,
  runMain,
} from './codify.generated.mjs'

const meta = {
  describe: 'Flag long imperative shell recipes in agent/skill markdown files',
  help: 'Usage: node .pulk/scripts/codify/check-prose-recipes.mts [--paths a,b] [--include-docs] [--max-lines 6] [--json]',
  json: 'native' as const,
  intents: [
    'check prose recipes',
    'flag long imperative shell recipes in agent/skill markdown files',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckProseRecipesCli, meta)
}

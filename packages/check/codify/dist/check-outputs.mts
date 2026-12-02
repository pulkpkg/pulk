#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating script output provenance verification to
 *   the self-contained codify bundle.
 */

import {
  isMainModule,
  runCheckOutputsCli,
  runMain,
} from './codify.generated.mjs'

const meta = {
  describe:
    'Verify tracked script outputs and *.generated.* files match their .mts generators',
  help: 'Usage: node .pulk/scripts/codify/check-outputs.mts [--config <path>] [--output <path>] [--json]',
  json: 'native' as const,
  intents: ['check outputs', 'verify generated script outputs'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCheckOutputsCli, meta)
}

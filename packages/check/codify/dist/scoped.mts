#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating to the lightweight scoped codify bundle.
 */

import {
  isMainModule,
  runMain,
  runScopedChecksCli,
} from './codify-scoped.generated.mjs'

const meta = {
  describe:
    'Run lightweight scoped codify checks (--staged / --changed-only / --files)',
  help: 'Usage: node .pulk/scripts/codify/scoped.mts [--staged] [--changed-only] [--files a,b] [--group <g>] [--list-checks] [--json]',
  json: 'native' as const,
  intents: ['run scoped codify checks', 'run pre-commit codify gate'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runScopedChecksCli, meta)
}

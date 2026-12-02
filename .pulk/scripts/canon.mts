#!/usr/bin/env node
/**
 * @file Thin entry shim — real CLI lives in canon/cli.mts. Calls main()
 *   explicitly (cli.mts no longer self-executes on import, so importing its
 *   exports for tests is side-effect-free).
 */

import { main, SCRIPT_META } from './canon/cli.mts'
import { isMainModule } from './process/is-main-module.mts'
import { runMain } from './process/main/run.mts'

export const scriptMeta = {
  describe:
    'validates every canon.json row against its upstream or sibling ports',
  help: 'Usage: node .pulk/scripts/canon.mts [--id <id>] [--plan] [--verify] [--offline] [--json]',
  json: 'native',
  intents: [
    'sync canon templates',
    'sync canon',
    'update canon templates',
  ],
  mutates: false,
  recipes: [
    {
      intent: 'plan canon template sync',
      args: ['--plan', '--json'],
      mutates: false,
      describe: 'Inspect canon sync plan in JSON without mutating',
    },
    {
      intent: 'verify canon rows offline',
      args: ['--verify', '--offline', '--json'],
      mutates: false,
      describe: 'Verify canon template rows offline',
    },
  ],
  replaces: ['cp -r canon templates', 'manual canon sync'],
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

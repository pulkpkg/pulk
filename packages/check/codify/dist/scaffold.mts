#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating script scaffolding to the self-contained
 *   codify bundle.
 */

import { isMainModule, runMain, runScaffoldCli } from './codify.generated.mjs'

const meta = {
  describe:
    'Scaffold a typed .mts script under scripts/ with a matching unit test',
  help: 'Usage: node .pulk/scripts/codify/scaffold.mts <name> [--describe "<summary>"] [--heavy-job test|build|coverage|type|benchmark] [--no-test] [--dry-run] [--force] [--json]',
  json: 'native' as const,
  intents: ['scaffold a new script', 'create new typed mts script'],
  mutates: true,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runScaffoldCli, meta)
}

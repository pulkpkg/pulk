#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating script catalog generation and lookup to
 *   the self-contained codify bundle.
 */

import { isMainModule, runCatalogCli, runMain } from './codify.generated.mjs'

const meta = {
  describe:
    'Build, query, or verify the typed catalog of committed .mts scripts',
  help: 'Usage: node .pulk/scripts/codify/catalog.mts [--write|--check|--dts|--json|--find <query>|--out <path>]',
  json: 'native' as const,
  intents: [
    'build script catalog',
    'generate script catalog',
    'find script in catalog',
  ],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runCatalogCli, meta)
}

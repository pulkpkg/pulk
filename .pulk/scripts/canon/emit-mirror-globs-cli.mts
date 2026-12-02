#!/usr/bin/env node
/**
 * @file Thin entry shim — real script lives in canon/emit-mirror-globs.mts.
 *   Calls main() explicitly; a bare `import` emits nothing because the imported
 *   module's isMainModule guard is false when it is not the entry.
 */

import { main } from './emit-mirror-globs.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

const SCRIPT_META: ScriptMeta = {
  describe:
    'regenerates the canon-mirrors block in .config/.prettierignore from the manifest',
  help: 'Usage: pnpm run canon:emit-mirror-globs',
  json: 'result',
  intents: ['canon emit mirror globs cli'],
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

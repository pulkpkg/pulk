#!/usr/bin/env node

import { isMainModule } from '../../process/is-main-module.mts'
import { runMain } from '../../process/main/run.mts'
import type { ScriptMeta } from '../../process/main/run.mts'
import { runSetupJactionlint } from './lib/jactionlint.mts'

export async function main(): Promise<number> {
  return (await runSetupJactionlint()) ? 0 : 1
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'installs the pinned jactionlint checker from its locked uv project',
  help: 'Usage: pnpm run setup:jactionlint',
  intents: [
    'setup security jactionlint',
    'install the pinned jactionlint checker from its locked uv project',
  ],
  json: 'result',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(main, SCRIPT_META)
}

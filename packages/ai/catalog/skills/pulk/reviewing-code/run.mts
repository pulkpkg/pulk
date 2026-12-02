#!/usr/bin/env node
import process from 'node:process'

import { runReviewMain } from '../../../../../../.pulk/scripts/ai/review/run.mts'
import { isMainModule } from '../../../../../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../../../../../.pulk/scripts/process/main/run.mts'

import type { ScriptMeta } from '../../../../../../.pulk/scripts/process/main/run.mts'

const SCRIPT_META: ScriptMeta = {
  describe: 'runs the canonical frozen-scope review workflow',
  help: 'Usage: pnpm run review:pr [options]',
  json: 'native',
}

if (isMainModule(import.meta.url)) {
  runMain(() => runReviewMain(process.argv.slice(2)), SCRIPT_META)
}

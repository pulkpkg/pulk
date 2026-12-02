/**
 * @file Refresh the Pulk API credential from 1Password into Keychain.
 */

import { setupPulkToken } from '../../token.mts'
import { isMainModule } from '../../../process/is-main-module.mts'
import { runMain } from '../../../process/main/run.mts'

import type { ScriptMeta } from '../../../process/main/run.mts'
import type { ScriptResult } from '../../../process/script-result.mts'

export async function main(): Promise<ScriptResult> {
  const result = await setupPulkToken({ args: ['--refresh'] })
  return { exitCode: 0, data: { source: result.source } }
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'refreshes the Pulk API token from 1Password into Keychain',
  help: 'Usage: pnpm run credentials:sync-token',
  intents: [
    'setup security lib sync token from one password',
    'refresh the pulk api token from 1password into keychain',
  ],
  json: 'result',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

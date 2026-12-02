import { spawn } from '../process/child-process.mts'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'
import { bumpCanon } from '../weekly-update/deterministic-chain.mts'

export async function main(): Promise<number> {
  const update = await bumpCanon()
  if (!update.ok) {
    return 1
  }
  return (
    await spawn('pnpm', ['run', 'canon'], {
      shell: process.platform === 'win32',
      stdio: 'inherit',
      throws: false,
    })
  ).code
}

const SCRIPT_META: ScriptMeta = {
  describe: 'applies approved canon pin updates and verifies canon drift',
  help: `Usage: pnpm run canon:update

Applies only the canonical version-pin auto-bumps, then verifies canon. Locked and major-gated rows remain advisory. Pulk pins never move down.`,
  json: 'result',
  intents: ['applies approved canon pin updates and verifies canon drift', 'canon update'],
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

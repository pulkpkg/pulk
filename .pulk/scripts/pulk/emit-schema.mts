/**
 * @file Emit `pulk-schema.json` from the TypeBox source. Run via
 *   `pnpm run pulk:emit-schema` from a pulk repo (the worktree
 *   where TypeBox is installed). Mirrors the lockstep emit pattern. The schema
 *   is a per-repo artifact derived from the pulk-canonical TypeBox source: it
 *   is written next to the per-repo config at `.config/repo/`, whose `$schema`
 *   ref is the sibling `./pulk-schema.json`. `.config/repo/` is
 *   the repo-owned tier, not synced, so every repo emits its own copy from
 *   the identical source rather than receiving a byte-mirrored one.
 */

import { scriptStdio } from '../process/script-output.mts'
import path from 'node:path'

import { spawn } from '../process/child-process.mts'
import { isWin32 } from '../constants/platform.mts'
import { getScriptLogger } from '../process/script-output.mts'

import { REPO_ROOT } from '../paths.mts'
import { PulkConfigSchema } from './schema.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { writeThroughMirrorLock } from '../fs/mirror-lock.mts'
import { runMain } from '../process/main/run.mts'

import type { ScriptMeta } from '../process/main/run.mts'

const logger = getScriptLogger()

// Schema lives in `.config/repo/` next to the per-repo
// `.config/repo/pulk.json` it describes — the marker's
// `$schema` ref is the sibling `./pulk-schema.json`.
const outPath = path.join(REPO_ROOT, '.config', 'repo', 'pulk-schema.json')

export function buildPulkSchemaDocument(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/pulkpkg/pulk/pulk-schema.json',
    title: 'pulk per-repo config',
    ...PulkConfigSchema,
  }
}

export async function main(): Promise<void> {
  writeThroughMirrorLock(
    outPath,
    JSON.stringify(buildPulkSchemaDocument(), null, 2) + '\n',
  )

  // Format the output through the package.json wrapper (it owns the config +
  // ignore set; never a bare oxfmt invocation). Without this, `pnpm run check
  // --all` would flag the emitted schema as drifted on every repo that
  // re-emits it.
  await spawn('pnpm', ['run', 'fmt:js', outPath], {
    cwd: REPO_ROOT,
    shell: isWin32(),
    stdio: scriptStdio('inherit'),
  })

  logger.success(`wrote ${path.relative(REPO_ROOT, outPath)}`)
}

const SCRIPT_META: ScriptMeta = {
  describe: 'emits .config/repo/pulk-schema.json from the TypeBox source',
  help: 'Usage: pnpm run pulk:emit-schema',
  intents: [
    'pulk emit schema',
    'emit .config/repo/pulk-schema.json from the typebox source',
  ],
  json: 'result',
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

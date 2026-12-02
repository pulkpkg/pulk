/**
 * @file Emit `.config/canon.schema.json` from the TypeBox schema. The
 *   TypeBox schema in `.pulk/scripts/canon/schema.mts` is the source of
 *   truth. TypeBox schemas are JSON Schema natively — no conversion library
 *   needed, just serialize the schema object and add the draft-2020-12 meta
 *   headers. The schema is pulk-identical, so it lives under `.config/`
 *   (segregated from the repo-owned `.config/repo/canon.json` manifest). Run
 *   via `pnpm run canon:emit-schema` when the schema changes.
 */

import { scriptStdio } from '../process/script-output.mts'
import path from 'node:path'

import { spawn } from '../process/child-process.mts'
import { isWin32 } from '../constants/platform.mts'
import { getScriptLogger } from '../process/script-output.mts'

import { CANON_SCHEMA, REPO_ROOT } from '../paths.mts'
import { CanonManifestSchema } from './schema.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { writeThroughMirrorLock } from '../fs/mirror-lock.mts'
import { runMain } from '../process/main/run.mts'

import type { ScriptMeta } from '../process/main/run.mts'

const logger = getScriptLogger()

const rootDir = REPO_ROOT
const outPath = CANON_SCHEMA

// TypeBox schemas carry JSON Schema shape directly, plus a Symbol-keyed
// [Kind] marker that JSON.stringify drops. Spreading the schema first
// then layering the canonical $schema / $id / title on top gives a clean
// draft-2020-12 document with the Pulk-specific headers.
export function buildCanonSchemaDocument(): Record<string, unknown> {
  return {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    $id: 'https://github.com/example-org/canon.schema.json',
    title: 'canon manifest',
    ...CanonManifestSchema,
  }
}

export async function main(): Promise<void> {
  writeThroughMirrorLock(
    outPath,
    JSON.stringify(buildCanonSchemaDocument(), null, 2) + '\n',
  )

  // Format the output through the package.json wrapper (it owns the config +
  // ignore set; never a bare oxfmt invocation). Without this, `pnpm run check
  // --all` would flag the emitted schema as drifted on every repo that
  // re-emits it. The schema is in IDENTICAL_FILES, so the formatted form is
  // the byte-canonical form pulk-wide.
  await spawn('pnpm', ['run', 'format', outPath], {
    cwd: rootDir,
    shell: isWin32(),
    stdio: scriptStdio('inherit'),
  })

  logger.success(`wrote ${path.relative(rootDir, outPath)}`)
}

// Shared with the canon-emit-schema.mts entry shim.
export const SCRIPT_META: ScriptMeta = {
  describe: 'emits .config/canon.schema.json from the TypeBox schema',
  help: 'Usage: pnpm run canon:emit-schema',
  json: 'result',
  intents: [
    'emit .config/canon.schema.json from the typebox schema',
    'canon emit schema',
  ],
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

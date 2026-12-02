#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating script output provenance verification to
 *   the self-contained codify bundle.
 */

// @ts-expect-error -- untyped self-contained Rolldown ESM bundle
import * as bundle from './codify.generated.mjs'

export interface OutputsManifestEntry {
  output: string
  generator: string
  args?: string[]
  checkArgs?: string[]
  inputs?: string[]
}

export interface OutputsManifest {
  schemaVersion?: number
  outputs: OutputsManifestEntry[]
}

export const loadOutputsManifest: (
  rootDir?: string,
  manifestRel?: string,
) => OutputsManifest = bundle.loadOutputsManifest
export const findMisplacedConfigData: (rootDir?: string) => string[] =
  bundle.findMisplacedConfigData
export const checkScriptOutputs: (
  rootDir?: string,
  options?: Record<string, unknown>,
) => {
  ok: boolean
  checked: number
  results: Array<{
    output: string
    generator: string
    ok: boolean
    reason?: string
  }>
  unregistered: string[]
} = bundle.checkScriptOutputs
export const verifyScriptOutput: (
  rootDir: string,
  entry: OutputsManifestEntry,
  runner?: unknown,
) => { output: string; generator: string; ok: boolean; reason?: string } =
  bundle.verifyScriptOutput
export const runCheckOutputsCli: (
  args: readonly string[],
  rootDir?: string,
) => number = bundle.runCheckOutputsCli

const meta = {
  describe:
    'Verify tracked script outputs and *.generated.* files match their .mts generators',
  help: 'Usage: node .pulk/scripts/codify/check-outputs.mts [--config <path>] [--output <path>] [--json]',
  json: 'native' as const,
  intents: ['check outputs', 'verify generated script outputs'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (bundle.isMainModule(import.meta.url)) {
  bundle.runMain(runCheckOutputsCli, meta)
}

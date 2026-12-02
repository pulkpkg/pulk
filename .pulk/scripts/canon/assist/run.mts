import { mkdtemp, open, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { stringifyWithFormatting } from '../../json/format.mts'

import { resolveAiahBin, spawnAiah } from '../../ai/aiah.mts'
import { strictDelete } from '../../fs/strict.mts'
import { REPO_ROOT } from '../../paths.mts'
import { isMainModule } from '../../process/is-main-module.mts'
import { runMain } from '../../process/main/run.mts'
import { getScriptArgs, getScriptLogger } from '../../process/script-output.mts'
import { loadContract } from './contract.mts'
import { prepare } from './prepare.mts'
import { trustedChecks, verify } from './verify.mts'

const CANON_ASSIST_TIMEOUT_MS = 120_000

const SCRIPT_META = {
  describe: 'prepare, analyze, and verify one declared canon row',
  help: `Usage: pnpm run canon:assist --row <id> [--base <sha>] --checks <file>
  --row <id>       One manifest row.
  --base <sha>     Previous upstream commit, required unless declared.
  --checks <file>  Trusted JSON command arrays, never model output.
  --json           Emit the structured script result.
Verification copies tracked files to os.tmpdir(). It does not copy dependencies.
Trusted checks can install dependencies in that copy. Commands retain host authority.`,
  json: 'result' as const,
  intents: ['prepare, analyze, and verify one declared canon row', 'canon assist'],
  mutates: true,
}

export interface CanonAssistDependencies {
  loadContract: typeof loadContract
  prepare: typeof prepare
  resolveAiahBin: typeof resolveAiahBin
  spawnAiah: typeof spawnAiah
  verify: typeof verify
}

export interface CanonAssistConfig {
  base?: string | undefined
  checks: string
  repo: string
  row: string
}

export function parseCanonAssistOptions(
  args: string[],
): CanonAssistConfig {
  const parsed = parseArgs({
    args,
    allowPositionals: false,
    strict: true,
    options: {
      row: { type: 'string' },
      base: { type: 'string' },
      checks: { type: 'string' },
    },
  })
  if (!parsed.values.row) {
    throw new Error(
      'Canon row is missing. Where: canon:assist arguments. Saw no --row value; wanted one declared row. Fix: pass --row <id>.',
    )
  }
  if (!parsed.values.checks) {
    throw new Error(
      'Trusted checks are missing. Where: canon:assist arguments. Saw no --checks value; wanted a trusted command file. Fix: pass --checks <file>.',
    )
  }
  return {
    base: parsed.values.base,
    checks: path.resolve(REPO_ROOT, parsed.values.checks),
    repo: REPO_ROOT,
    row: parsed.values.row,
  }
}

export async function readCanonAssistJson(
  file: string | undefined,
  flag: string,
): Promise<unknown> {
  if (!file) {
    throw new Error(`Missing ${flag}.`)
  }
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(2_000_001)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        size,
        buffer.length - size,
        size,
      )
      if (bytesRead === 0) {
        break
      }
      size += bytesRead
    }
    if (size > 2_000_000) {
      throw new Error(`${flag} exceeds the 2MB input limit.`)
    }
    return JSON.parse(buffer.subarray(0, size).toString('utf8'))
  } finally {
    await handle.close()
  }
}

export async function runCanonAssist(
  config: CanonAssistConfig,
  dependencies: CanonAssistDependencies = {
    loadContract,
    prepare,
    resolveAiahBin,
    spawnAiah,
    verify,
  },
) {
  const contract = await dependencies.loadContract()
  const input = contract.parseCanonInput(
    dependencies.prepare({
      repo: config.repo,
      row: config.row,
      base: config.base,
    }),
  )
  const checks = trustedChecks(
    await readCanonAssistJson(config.checks, '--checks'),
  )
  const bin = dependencies.resolveAiahBin()
  if (!bin) {
    throw new Error(
      'Aiah is unavailable. Where: canon:assist analysis. Saw no executable; wanted the installed canon analyzer. Fix: install aiah or set AIAH_BIN.',
    )
  }
  const temporary = await mkdtemp(
    path.join(os.tmpdir(), 'pulk-canon-assist-'),
  )
  const inputPath = path.join(temporary, 'work-item.json')
  try {
    await writeFile(
      inputPath,
      stringifyWithFormatting(input as unknown as Record<string, unknown>, {
        indent: 2,
        newline: '\n',
      }),
    )
    const result = await dependencies.spawnAiah(
      canonAnalyzeArgs(inputPath),
      {
        bin,
        cwd: config.repo,
        timeoutMs: CANON_ASSIST_TIMEOUT_MS,
      },
    )
    if (result.outcome !== 'ok') {
      throw new Error(result.reason)
    }
    const analysis = contract.validateCanonAnalysis(input, result.value)
    const verification = await dependencies.verify(
      {
        base: config.base,
        repo: config.repo,
        input,
        result: analysis,
        checks,
        timeoutMs: CANON_ASSIST_TIMEOUT_MS,
      },
      contract,
    )
    return { __proto__: null, input, analysis, verification }
  } finally {
    await strictDelete(temporary, { base: os.tmpdir() })
  }
}

export function canonAnalyzeArgs(input: string): string[] {
  return ['canon', '--input', input]
}

export async function canonAssistMain() {
  const config = parseCanonAssistOptions(getScriptArgs())
  const data = await runCanonAssist(config)
  const failed = !data.verification.verified
  getScriptLogger().log(
    failed
      ? 'Canon verification failed. Use --json for the report.'
      : 'Canon analysis and verification passed. Use --json for the report.',
  )
  return { __proto__: null, exitCode: failed ? 1 : 0, data }
}

if (isMainModule(import.meta.url)) {
  runMain(canonAssistMain, SCRIPT_META)
}

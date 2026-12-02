#!/usr/bin/env node

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import { writeGeneratedOutput } from './generated-output.mts'
import { hasPulkHookSource } from '../member/pulk-source-present.mts'
import { HOOK_VALIDATORS_PATH, REPO_ROOT, PULK_HOOKS_DIR } from '../paths.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { getScriptLogger } from '../process/script-output.mts'
import { runMain } from '../process/main/run.mts'

import type { ScriptMeta } from '../process/main/run.mts'
import type * as AtaValidatorsModule from './ata-validators.mts'

const require = createRequire(import.meta.url)
const logger = getScriptLogger()

export function renderHookValidators(): string {
  const { renderAtaHookValidator } =
    require('./ata-validators.mts') as typeof AtaValidatorsModule
  return renderAtaHookValidator().replace(/^[\t ]+$/gm, '')
}

export function writeHookValidators(): void {
  if (!hasPulkHookSource(REPO_ROOT, PULK_HOOKS_DIR)) {
    return
  }
  const source = renderHookValidators()
  writeGeneratedOutput(HOOK_VALIDATORS_PATH, source)
  const templateDir = path.join(
    REPO_ROOT,
    'packages/ai/catalog/hooks/pulk/shared',
  )
  if (existsSync(templateDir)) {
    writeGeneratedOutput(
      path.join(templateDir, path.basename(HOOK_VALIDATORS_PATH)),
      source,
    )
  }
}

export function main(): void {
  if (!hasPulkHookSource(REPO_ROOT, PULK_HOOKS_DIR)) {
    logger.log(
      '[gen/hook-validators] no pulk hook source (bundle-only) — validators ship via the release bundle.',
    )
    return
  }
  writeHookValidators()
  logger.log(
    `Wrote ${path.relative(REPO_ROOT, HOOK_VALIDATORS_PATH)}: 1 ahead-of-time validator.`,
  )
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'generates the ahead-of-time ATA validator the pulk hook graph uses',
  help: 'Usage: node .pulk/scripts/gen/hook-validators.mts',
  intents: [
    'gen hook validators',
    'generate the ahead-of-time ata validator the pulk hook graph uses',
  ],
  json: 'result',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

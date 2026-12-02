#!/usr/bin/env node
/**
 * @file `check --all` gate: assert the universal pulk no-phone-home env
 *   (`PULK_ENV`) is set in the current environment. These knobs disable
 *   telemetry + update-notifier phone-homes across npm, pnpm, Claude Code, and
 *   any `DO_NOT_TRACK`-honoring tool. `setup-security-tools` persists them into
 *   the dev shell-rc; the reusable CI workflow sets them in its `env:`. This
 *   gate catches an environment where one is missing (a dev machine not yet set
 *   up, or a CI job whose workflow env lacks them) — i.e. where a phone-home
 *   could slip through. Reads the SAME `PULK_ENV` source of truth the shell-rc
 *   bridge and the CI workflow env derive from (code is law, DRY). Exit 1 on
 *   any knob not set to its expected value; the pure `findUnsetPulkEnv` is
 *   exported so the test drives it without the process-env dependency.
 */

import { getScriptLogger } from '../process/script-output.mts'
import process from 'node:process'

import { debugNs } from './debug.mts'

import { PULK_ENV } from '../../../packages/ai/catalog/hooks/pulk/shared/pulk/env.mts'
import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'

import type { ScriptMeta } from '../process/main/run.mts'

const logger = getScriptLogger()

export interface PulkEnvViolation {
  name: string
  expected: string
  actual: string | undefined
}

// Pure: the PULK_ENV knobs not set to their expected value in `env`.
export function findUnsetPulkEnv(env: NodeJS.ProcessEnv): PulkEnvViolation[] {
  const violations: PulkEnvViolation[] = []
  for (let i = 0, { length } = PULK_ENV; i < length; i += 1) {
    const knob = PULK_ENV[i]!
    const actual = env[knob.name]
    if (actual !== knob.value) {
      violations.push({ actual, expected: knob.value, name: knob.name })
    }
  }
  return violations
}

export async function main(): Promise<void> {
  const violations = findUnsetPulkEnv(process.env)
  if (violations.length === 0) {
    debugNs('pulk:check', 'Pulk no-phone-home env is set (PULK_ENV).')
    return
  }
  logger.fail(
    `[telemetry-env-is-disabled] ${violations.length} pulk env knob(s) not set:`,
  )
  logger.log('')
  for (let i = 0, { length } = violations; i < length; i += 1) {
    const v = violations[i]!
    const got = v.actual === undefined ? '(unset)' : `'${v.actual}'`
    logger.fail(`  ${v.name}: expected '${v.expected}', got ${got}`)
  }
  logger.log('')
  logger.log('  These disable telemetry / update-notifier phone-homes.')
  logger.log('  Fix (dev):  node .pulk/scripts/setup/security/tools.mts')
  logger.log(
    '  Fix (CI):   the reusable CI workflow sets PULK_ENV in its env:.',
  )
  process.exitCode = 1
}

// Entrypoint-guarded so the test imports findUnsetPulkEnv without triggering
// the process.env read (the check runs as a standalone `node` entrypoint).
const SCRIPT_META: ScriptMeta = {
  describe:
    'checks the pulk no-phone-home env knobs are set in the current environment',
  help: 'Usage: node .pulk/scripts/check/telemetry-env-is-disabled.mts',
  intents: [
    'check telemetry env is disabled',
    'check the pulk no-phone-home env knobs are set in the current environment',
  ],
  json: 'result',
  mutates: false,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

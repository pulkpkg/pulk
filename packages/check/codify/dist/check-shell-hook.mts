#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating PreToolUse hook policy evaluation to the
 *   lightweight codify hook bundle.
 */

// @ts-expect-error -- untyped self-contained Rolldown ESM bundle
import * as bundle from './codify-hook.generated.mjs'

export interface HookViolation {
  rule: string
  message: string
  suggestion?: string
}

export interface HookVerdict {
  decision: 'allow' | 'block' | 'warn'
  violations: HookViolation[]
  reason?: string
}

export const evaluateHookRequest: (
  request: Record<string, unknown>,
  options?: Record<string, unknown>,
) => HookVerdict = bundle.evaluateHookRequest
export const runHookCli: (
  args: readonly string[],
  rootDir?: string,
) => number = bundle.runHookCli

const meta = {
  describe:
    'Agent-agnostic PreToolUse hook enforcing codify policy on shell commands, script outputs, and timeless docs',
  help: 'Usage: node .pulk/scripts/codify/check-shell-hook.mts [--command "<cmd>"|--path "<file>"] [--format auto|agents|claude|codex|cursor] [--warn-only] [--json]',
  json: 'native' as const,
  intents: ['check shell hook', 'run codify pretooluse hook'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (bundle.isMainModule(import.meta.url)) {
  bundle.runMain(runHookCli, meta)
}

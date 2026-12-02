#!/usr/bin/env node
/**
 * @file Thin CLI wrapper delegating PreToolUse hook policy evaluation to the
 *   lightweight codify hook bundle.
 */

import { isMainModule, runHookCli, runMain } from './codify-hook.generated.mjs'

const meta = {
  describe:
    'Agent-agnostic PreToolUse hook enforcing codify policy on shell commands, script outputs, and timeless docs',
  help: 'Usage: node .pulk/scripts/codify/check-shell-hook.mts [--command "<cmd>"|--path "<file>"] [--format auto|agents|claude|codex|cursor] [--warn-only] [--json]',
  json: 'native' as const,
  intents: ['check shell hook', 'run codify pretooluse hook'],
  mutates: false,
}

/* c8 ignore next -- importing a CLI module must not launch the command */
if (isMainModule(import.meta.url)) {
  runMain(runHookCli, meta)
}

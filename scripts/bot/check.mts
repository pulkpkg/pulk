/**
 * @file Register, install, key-generate, and wire the read-only check-bot
 *   GitHub App via OpenCode browse and gh.
 */

import process from 'node:process'

import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/script-meta.mts'
import { runBotRoleCli } from './app-setup.mts'
import type { BotRoleCliDefaults, BotSetupDeps } from './app-setup.mts'

export const CHECK_BOT_DEFAULTS: BotRoleCliDefaults = {
  defaultRepo: 'pulkpkg/pulk',
  defaultPrefix: 'PULK',
  defaultOrganization: true,
  groupName: 'Pulk Check Bot',
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Register, install, key-generate, and wire the read-only check-bot GitHub App (Administration: Read-only, Variables: Read-only) via OpenCode browse and gh.',
  help: 'Usage: node scripts/bot/check.mts [--repo OWNER/REPO] [--prefix ENV_PREFIX] [--organization | --personal] [--app-name NAME] [--app-slug SLUG] [--pem FILE] [--downloads DIR] [--browse-bin PATH] [--tab ID] [--apply | --dry-run | --preview] [--keep-pem] [--rotate-key] [--skip-install] [--skip-key] [--json]',
  json: 'native',
  mutates: true,
  intents: [
    'setup check-bot github app',
    'register read-only check bot via browse',
    'configure check bot app id and private key',
  ],
  recipes: [
    {
      intent: 'preview check-bot github app setup dry run',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview check-bot GitHub App setup plan without applying',
    },
  ],
}

export function main(
  argv = process.argv.slice(2),
  deps?: BotSetupDeps,
): Promise<number> {
  return runBotRoleCli('check', argv, CHECK_BOT_DEFAULTS, deps)
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

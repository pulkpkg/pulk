import process from 'node:process'
import { parseArgs } from 'node:util'

import { applyGithubUiSettings } from '../../.pulk/scripts/lint-github-settings/ui.mts'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/script-meta.mts'

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Apply GitHub UI-only repository settings (Dependabot, Actions, rulesets) via browser automation',
  help: 'Usage: node scripts/setup/github-ui-settings.mts --repos owner/repo[,owner/repo2] [--max-prs 5] [--profile Default | --cdp http://127.0.0.1:9222] [--dry-run] [--json]',
  json: 'native',
  mutates: true,
  intents: [
    'apply github ui settings',
    'configure github repository ui settings',
    'update github repo settings via browser',
  ],
  recipes: [
    {
      intent: 'preview github ui settings plan dry run',
      args: ['--dry-run', '--json'],
      mutates: false,
      describe: 'Preview GitHub UI settings automation plan without applying',
    },
  ],
}

export {
  applyGithubUiSettings,
  connectionArgs,
  findNearbySaveRef,
  findSnapshotRef,
  repoSettingsUrl,
} from '../../.pulk/scripts/lint-github-settings/ui.mts'
export type {
  CommandRunner,
  RepoUiResult,
  UiSettingsOptions,
} from '../../.pulk/scripts/lint-github-settings/ui.mts'

export function main(argv = process.argv.slice(2)): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      cdp: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      'max-prs': { type: 'string', default: '5' },
      profile: { type: 'string' },
      repos: { type: 'string' },
    },
  })
  if (values.help || !values.repos) {
    console.log(SCRIPT_META.help)
    return values.help ? 0 : 2
  }
  const repos = values.repos
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
  const maxPrs = Number.parseInt(values['max-prs'], 10)
  let exitCode = 0
  for (const repo of repos) {
    const result = applyGithubUiSettings(repo, {
      cdp: values.cdp,
      dryRun: values['dry-run'],
      maxPrs,
      profile: values.profile,
    })
    console.log(JSON.stringify(result))
    if (result.status === 'manual' || result.status === 'auth-required') {
      exitCode = 1
    }
  }
  return exitCode
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

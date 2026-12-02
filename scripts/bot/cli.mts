/**
 * @file CLI argument parsing and result formatting helpers for GitHub App bot
 *   provisioning (`check`, `pr`, `release`).
 */

import { parseArgs } from 'node:util'

import { BOT_ROLE_SPECS } from './plan.mts'
import type {
  BotRole,
  BotRoleCliDefaults,
  BotSetupResult,
  ParsedBotCliArgs,
} from './plan.mts'

export function parseBotCliArgs(
  role: BotRole,
  argv: readonly string[],
  defaults: BotRoleCliDefaults,
): ParsedBotCliArgs {
  const { values } = parseArgs({
    args: argv.filter(arg => arg !== '--'),
    options: {
      repo: { type: 'string' },
      prefix: { type: 'string' },
      organization: { type: 'boolean' },
      personal: { type: 'boolean' },
      'app-name': { type: 'string' },
      'app-slug': { type: 'string' },
      pem: { type: 'string' },
      downloads: { type: 'string' },
      'browse-bin': { type: 'string' },
      tab: { type: 'string' },
      apply: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      preview: { type: 'boolean', default: false },
      'keep-pem': { type: 'boolean', default: false },
      'rotate-key': { type: 'boolean', default: false },
      'skip-install': { type: 'boolean', default: false },
      'skip-key': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  })
  if (values.organization && values.personal) {
    throw new Error('Cannot pass both --organization and --personal.')
  }
  let tab: number | undefined
  if (values.tab !== undefined) {
    if (!/^\d+$/.test(values.tab)) {
      throw new Error(`Invalid --tab ID "${values.tab}". Expected integer.`)
    }
    tab = Number(values.tab)
  }
  const effectiveApply =
    Boolean(values.apply) && !values['dry-run'] && !values.preview
  const organization = values.personal
    ? false
    : values.organization
      ? true
      : effectiveApply
        ? undefined
        : defaults.defaultOrganization
  return {
    json: Boolean(values.json),
    options: {
      role,
      repo: values.repo ?? defaults.defaultRepo,
      prefix: values.prefix ?? defaults.defaultPrefix,
      organization,
      appName: values['app-name'],
      appSlug: values['app-slug'],
      pemPath: values.pem,
      downloadsDir: values.downloads,
      browseBin: values['browse-bin'],
      tab,
      apply: Boolean(values.apply),
      dryRun: Boolean(values['dry-run']),
      preview: Boolean(values.preview),
      keepPem: Boolean(values['keep-pem']),
      rotateKey: Boolean(values['rotate-key']),
      skipInstall: Boolean(values['skip-install']),
      skipKey: Boolean(values['skip-key']),
      groupName: defaults.groupName,
    },
  }
}

export function formatBotSetupResult(result: BotSetupResult): string {
  const lines = [
    `[${result.status}] ${BOT_ROLE_SPECS[result.role].label} (${result.appSlug}) for ${result.repo}`,
    `  App ID variable:    ${result.appIdVariable}${result.appId ? `=${result.appId}` : ''}`,
    `  Private key secret: ${result.privateKeySecret}`,
    `  Permissions:        ${JSON.stringify(result.plan.installationPermissions)}`,
    `  Registration URL:   ${result.plan.registrationUrl}`,
  ]
  if (result.nextStep) {
    lines.push(`  Next step:          ${result.nextStep}`)
  }
  for (const action of result.actions) {
    lines.push(`  - ${action}`)
  }
  if (result.dryRun) {
    lines.push('  Planned steps:')
    for (const [index, step] of result.plan.steps.entries()) {
      lines.push(`    ${index + 1}. ${step}`)
    }
  }
  return lines.join('\n')
}

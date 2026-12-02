#!/usr/bin/env node
/**
 * @file Build or verify codify ESM bundles, script catalog, and action routes.
 */

import process from 'node:process'

import { buildCodifyBundle } from '../../packages/check/codify/bundle/run.mts'
import { runCatalogCli } from '../../packages/check/codify/catalog/run.mts'
import { main as runRouteCli } from '../../packages/check/codify/route/run.mts'
import { REPO_ROOT } from '../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'

export function runBuildCodifyCli(
  args: readonly string[],
  rootDir = REPO_ROOT,
): number {
  const checkOnly = args.includes('--check')
  const force = args.includes('--force')
  const json = args.includes('--json')

  const bundleRes = buildCodifyBundle(rootDir, { checkOnly, force })
  if (!bundleRes.ok) {
    if (json) {
      console.log(JSON.stringify(bundleRes, null, 2))
    } else {
      console.error(bundleRes.reason)
    }
    return checkOnly ? 2 : 1
  }

  if (checkOnly) {
    if (json) {
      console.log(JSON.stringify(bundleRes, null, 2))
    } else {
      console.log(`${bundleRes.bundlePath} is current.`)
    }
    return 0
  }

  const catalogStatus = runCatalogCli(['--write'], rootDir)
  if (catalogStatus !== 0) {
    return catalogStatus
  }

  const routeStatus = runRouteCli(['--write'])
  if (routeStatus !== 0) {
    return routeStatus
  }

  if (json) {
    console.log(
      JSON.stringify({ ok: true, mode: 'build', bundlePath: bundleRes.bundlePath }, null, 2),
    )
  } else {
    console.log('Built codify bundles, catalog, and action routes.')
  }
  return 0
}

export const SCRIPT_META: ScriptMeta = {
  describe: 'Build codify ESM bundles, script catalog, and action routes',
  help: 'Usage: node scripts/build/codify.mts [--check] [--force] [--json]',
  json: 'native',
  intents: ['build codify', 'rebuild codify bundles catalog and routes'],
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => runBuildCodifyCli(process.argv.slice(2)), SCRIPT_META)
}

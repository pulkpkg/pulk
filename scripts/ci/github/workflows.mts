#!/usr/bin/env node
/**
 * @file Dispatch, watch, and deduplicate GitHub Actions workflow runs.
 */

import process from 'node:process'

import { isMainModule, runMain } from '../../../packages/check/codify/runtime.mts'
import type { ScriptMeta } from '../../../packages/check/codify/runtime.mts'
import { readFlagValue } from '../../../packages/check/codify/shared.mts'
import {
  dispatchSingleWorkflow,
  runLogFailedMode,
  runStatusMode,
} from './workflows-modes.mts'

export const scriptMeta: ScriptMeta = {
  describe:
    'Dispatch, watch, inspect status/failed logs, and deduplicate GitHub Actions workflow runs',
  help: 'Usage: node scripts/github/workflows.mts (--workflow <file> | --workflows <a,b> --sequential | --status | --log-failed [--run <id>]) [--ref <branch>] [--limit <n>] [--watch] [--dedupe] [--dry-run] [--json]',
  json: 'native',
  intents: [
    'dispatch github workflow',
    'watch workflow run',
    'deduplicate workflow runs',
    'check github workflow run status',
    'view failed github workflow run logs',
    'dispatch github workflows sequentially',
  ],
  mutates: false,
  replaces: [
    'gh workflow run',
    'gh workflow list',
    'gh run list',
    'gh run view',
    'gh run watch',
    'gh run cancel',
  ],
  recipes: [
    {
      intent: 'check github workflow run status',
      args: ['--status', '--json'],
      mutates: false,
      describe:
        'List recent GitHub Actions workflow runs and their conclusions',
    },
    {
      intent: 'view failed github workflow run logs',
      args: ['--log-failed'],
      mutates: false,
      describe:
        'Fetch failed step logs from the latest or specified GitHub Actions run',
    },
    {
      intent: 'dispatch and watch github workflow run',
      args: ['--watch', '--dedupe'],
      mutates: true,
      describe:
        'Dispatch a workflow run, cancel duplicate in-progress runs, and watch until completion',
    },
    {
      intent: 'dispatch and watch github workflows sequentially',
      args: ['--sequential', '--watch'],
      mutates: true,
      describe:
        'Dispatch and watch multiple GitHub Actions workflows one at a time, stopping on first failure',
    },
    {
      intent: 'dry run github workflow dispatch',
      args: ['--dry-run'],
      mutates: false,
      describe:
        'Preview a GitHub Actions workflow dispatch without triggering CI',
    },
  ],
}

function collectWorkflows(argv: readonly string[]): string[] {
  const workflows: string[] = []
  for (let i = 0, { length } = argv; i < length; i += 1) {
    const arg = argv[i]!
    if (arg === '--workflow' && argv[i + 1]) {
      workflows.push(argv[i + 1]!)
      i += 1
    } else if (arg.startsWith('--workflow=')) {
      const value = arg.slice('--workflow='.length).trim()
      if (value) {
        workflows.push(value)
      }
    } else if (arg === '--workflows' && argv[i + 1]) {
      for (const item of argv[i + 1]!.split(',')) {
        const trimmed = item.trim()
        if (trimmed) {
          workflows.push(trimmed)
        }
      }
      i += 1
    } else if (arg.startsWith('--workflows=')) {
      for (const item of arg.slice('--workflows='.length).split(',')) {
        const trimmed = item.trim()
        if (trimmed) {
          workflows.push(trimmed)
        }
      }
    }
  }
  return workflows
}

export function main(argv = process.argv.slice(2)): number {
  const dryRun = argv.includes('--dry-run')
  const json = argv.includes('--json')
  const watch = argv.includes('--watch')
  const dedupe = argv.includes('--dedupe')
  const sequential = argv.includes('--sequential')
  const statusMode = argv.includes('--status') || argv.includes('--list')
  const logFailedMode = argv.includes('--log-failed')
  const workflows = collectWorkflows(argv)
  const workflow = workflows[0]
  const explicitRef = readFlagValue(argv, '--ref')
  const ref = explicitRef ?? 'main'
  const runId = readFlagValue(argv, '--run')
  const limitRaw = readFlagValue(argv, '--limit')
  const limit = Math.max(1, Number.parseInt(limitRaw ?? '10', 10) || 10)

  if (statusMode) {
    return runStatusMode({
      workflow,
      ref: explicitRef,
      limit,
      dryRun,
      json,
    })
  }

  if (logFailedMode) {
    return runLogFailedMode({
      runId,
      workflow,
      ref: explicitRef,
      dryRun,
      json,
    })
  }

  if (workflows.length === 0) {
    if (json) {
      console.log(
        JSON.stringify({ ok: false, error: 'Missing --workflow <file>' }),
      )
    } else {
      console.error(scriptMeta.help)
    }
    return 1
  }

  if (sequential) {
    // Sequential dispatch always watches each workflow before advancing.
    const watchEach = true
    if (dryRun) {
      if (json) {
        console.log(
          JSON.stringify({
            ok: true,
            dryRun: true,
            mode: 'sequential',
            workflows,
            ref,
            watch: watchEach,
            dedupe,
          }),
        )
      } else {
        console.log(
          `DRY RUN: would sequentially dispatch ${workflows.join(' -> ')} on ref ${ref} (watch=${watchEach}, dedupe=${dedupe})`,
        )
      }
      return 0
    }
    const results: Array<{
      workflow: string
      ok: boolean
      status: number
      runId?: number
      error?: string
    }> = []
    for (const wf of workflows) {
      const outcome = dispatchSingleWorkflow({
        workflow: wf,
        ref,
        watch: watchEach,
        dedupe,
        json,
      })
      results.push({ workflow: wf, ...outcome })
      if (!outcome.ok) {
        if (json) {
          console.log(
            JSON.stringify({ ok: false, mode: 'sequential', ref, results }),
          )
        } else if (outcome.error) {
          console.error(`${wf}: ${outcome.error}`)
        }
        return outcome.status
      }
    }
    if (json) {
      console.log(
        JSON.stringify({ ok: true, mode: 'sequential', ref, results }),
      )
    } else {
      console.log(`Sequentially completed ${workflows.join(' -> ')} on ${ref}.`)
    }
    return 0
  }

  if (dryRun) {
    if (json) {
      console.log(
        JSON.stringify({
          ok: true,
          dryRun: true,
          workflow,
          ref,
          watch,
          dedupe,
        }),
      )
    } else {
      console.log(
        `DRY RUN: would dispatch ${workflow} on ref ${ref} (watch=${watch}, dedupe=${dedupe})`,
      )
    }
    return 0
  }

  const outcome = dispatchSingleWorkflow({
    workflow: workflow!,
    ref,
    watch,
    dedupe,
    json,
  })
  if (!outcome.ok) {
    if (json) {
      console.log(
        JSON.stringify({
          ok: false,
          workflow,
          ref,
          error: outcome.error ?? '',
        }),
      )
    } else if (outcome.error) {
      process.stderr.write(`${outcome.error}\n`)
    }
    return outcome.status
  }

  if (json) {
    console.log(JSON.stringify({ ok: true, workflow, ref, watch, dedupe }))
  } else {
    console.log(`Dispatched ${workflow} on ${ref}.`)
  }
  return 0
}

if (isMainModule(import.meta.url)) {
  runMain(main, scriptMeta)
}

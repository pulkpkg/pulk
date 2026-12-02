/**
 * @file GitHub Actions workflow execution helpers for
 *   `scripts/github/workflows.mts`: status listing, failed run log fetching,
 *   and single-workflow dispatch/dedupe/watch.
 */

import { spawnSync } from 'node:child_process'
import process from 'node:process'

function emit(
  json: boolean,
  payload: Record<string, unknown>,
  text: string,
  isErr = false,
): void {
  if (json) {
    console.log(JSON.stringify(payload))
  } else if (text) {
    if (isErr) {
      console.error(text)
    } else {
      console.log(text)
    }
  }
}

function parseJsonArray<T>(raw: string | undefined): T[] {
  try {
    const parsed: unknown = JSON.parse(raw || '[]')
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function runStatusMode(options: {
  workflow?: string
  ref?: string
  limit: number
  dryRun: boolean
  json: boolean
}): number {
  const { workflow, ref, limit, dryRun, json } = options
  if (dryRun) {
    emit(
      json,
      {
        ok: true,
        dryRun: true,
        mode: 'status',
        ...(workflow ? { workflow } : {}),
        ...(ref ? { ref } : {}),
        limit,
      },
      `DRY RUN: would list up to ${limit} workflow runs${workflow ? ` for ${workflow}` : ''}${ref ? ` on ${ref}` : ''}`,
    )
    return 0
  }
  const ghArgs = [
    'run',
    'list',
    '--limit',
    String(limit),
    '--json',
    'databaseId,workflowName,status,conclusion,headBranch,url,createdAt',
  ]
  if (workflow) {
    ghArgs.push('--workflow', workflow)
  }
  if (ref) {
    ghArgs.push('--branch', ref)
  }
  const res = spawnSync('gh', ghArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const status = res.status ?? 1
  if (status !== 0) {
    emit(
      json,
      { ok: false, mode: 'status', error: (res.stderr || '').trim() },
      (res.stderr || '').trim(),
      true,
    )
    return status
  }
  const runs = parseJsonArray<{
    databaseId?: number
    workflowName?: string
    status?: string
    conclusion?: string
    headBranch?: string
    url?: string
  }>(res.stdout)
  if (json) {
    console.log(JSON.stringify({ ok: true, mode: 'status', runs }))
  } else {
    for (const run of runs) {
      console.log(
        `${run.databaseId ?? '?'}\t${run.workflowName ?? 'unknown'}\t${run.status ?? ''}/${run.conclusion ?? ''}\t${run.headBranch ?? ''}\t${run.url ?? ''}`,
      )
    }
  }
  return 0
}

export function runLogFailedMode(options: {
  runId?: string
  workflow?: string
  ref?: string
  dryRun: boolean
  json: boolean
}): number {
  const { workflow, ref, dryRun, json } = options
  let runId = options.runId
  if (dryRun) {
    emit(
      json,
      {
        ok: true,
        dryRun: true,
        mode: 'log-failed',
        ...(runId ? { runId } : {}),
        ...(workflow ? { workflow } : {}),
        ...(ref ? { ref } : {}),
      },
      `DRY RUN: would fetch --log-failed for ${runId ? `run ${runId}` : `latest failed run${workflow ? ` of ${workflow}` : ''}`}`,
    )
    return 0
  }
  if (!runId) {
    const listArgs = [
      'run',
      'list',
      '--status',
      'failure',
      '--limit',
      '1',
      '--json',
      'databaseId',
    ]
    if (workflow) {
      listArgs.push('--workflow', workflow)
    }
    if (ref) {
      listArgs.push('--branch', ref)
    }
    const latest = spawnSync('gh', listArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if ((latest.status ?? 1) !== 0) {
      emit(
        json,
        { ok: false, mode: 'log-failed', error: (latest.stderr || '').trim() },
        (latest.stderr || '').trim(),
        true,
      )
      return latest.status ?? 1
    }
    const runs = parseJsonArray<{
      databaseId?: number
    }>(latest.stdout)
    const firstId = runs[0]?.databaseId
    if (!firstId) {
      emit(
        json,
        {
          ok: false,
          mode: 'log-failed',
          error: 'No failed workflow runs found',
        },
        'No failed workflow runs found.',
        true,
      )
      return 1
    }
    runId = String(firstId)
  }
  const view = spawnSync('gh', ['run', 'view', runId, '--log-failed'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const status = view.status ?? 1
  if (status !== 0) {
    emit(
      json,
      {
        ok: false,
        mode: 'log-failed',
        runId,
        error: (view.stderr || '').trim(),
      },
      (view.stderr || '').trim(),
      true,
    )
    return status
  }
  if (json) {
    console.log(
      JSON.stringify({
        ok: true,
        mode: 'log-failed',
        runId,
        log: view.stdout || '',
      }),
    )
  } else if (view.stdout) {
    process.stdout.write(view.stdout)
  }
  return 0
}

export function dispatchSingleWorkflow(options: {
  workflow: string
  ref: string
  watch: boolean
  dedupe: boolean
  json?: boolean
}): { ok: boolean; status: number; error?: string; runId?: number } {
  const { workflow, ref, watch, dedupe, json = false } = options
  if (dedupe) {
    const active = spawnSync(
      'gh',
      [
        'run',
        'list',
        '--workflow',
        workflow,
        '--branch',
        ref,
        '--status',
        'in_progress',
        '--json',
        'databaseId',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (active.status === 0 && active.stdout) {
      const runs = parseJsonArray<{ databaseId?: number }>(active.stdout)
      for (const run of runs) {
        if (run.databaseId) {
          spawnSync('gh', ['run', 'cancel', String(run.databaseId)], {
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
          })
        }
      }
    }
  }

  const dispatch = spawnSync(
    'gh',
    ['workflow', 'run', workflow, '--ref', ref],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const status = dispatch.status ?? 1
  if (status !== 0) {
    return {
      ok: false,
      status,
      error: (dispatch.stderr || '').trim(),
    }
  }

  let runId: number | undefined
  if (watch) {
    const latest = spawnSync(
      'gh',
      [
        'run',
        'list',
        '--workflow',
        workflow,
        '--branch',
        ref,
        '--limit',
        '1',
        '--json',
        'databaseId',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    if (latest.status === 0 && latest.stdout) {
      const runs = parseJsonArray<{ databaseId?: number }>(latest.stdout)
      runId = runs[0]?.databaseId
      if (runId) {
        const watched = spawnSync(
          'gh',
          ['run', 'watch', String(runId), '--exit-status'],
          {
            encoding: 'utf8',
            stdio: json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
          },
        )
        const watchStatus = watched.status ?? 0
        if (watchStatus !== 0) {
          return {
            ok: false,
            status: watchStatus,
            runId,
            error: `Workflow run ${runId} failed`,
          }
        }
      }
    }
  }
  return { ok: true, status: 0, ...(runId ? { runId } : {}) }
}

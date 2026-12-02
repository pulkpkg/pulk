#!/usr/bin/env node
/**
 * @file CI runners for `template/base/universal/.github/workflows/cron-weekly-update.yml`:
 *   checks actionable updates, prepares and runs weekly-update branch, commits
 *   fixes, ensures dependency labels, and pushes / opens / refreshes / closes
 *   superseded weekly-update PRs.
 */

import { spawnSync } from 'node:child_process'
import { appendFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'

import { isMainModule } from '../process/is-main-module.mts'
import { runMain } from '../process/main/run.mts'
import type { ScriptMeta } from '../process/main/run.mts'

function gitAuthEnv(
  env: NodeJS.ProcessEnv,
  token: string,
): NodeJS.ProcessEnv {
  const serverUrl = env['SERVER_URL'] ?? 'https://github.com'
  const b64 = Buffer.from(`x-access-token:${token}`).toString('base64')
  return {
    ...env,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${serverUrl}/.extraheader`,
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${b64}`,
  }
}

export function runCheckUpdatesGate(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const check = spawnSync(
    process.execPath,
    ['.pulk/scripts/weekly-update.mts', '--check-updates'],
    { cwd, env, stdio: 'inherit' },
  )
  const actionable = (check.status ?? 1) === 0 ? 'true' : 'false'
  spawnSync(
    process.execPath,
    ['.pulk/scripts/sync/inline-action-pins.mts'],
    { cwd, env, stdio: 'inherit' },
  )
  if (env['GITHUB_OUTPUT']) {
    appendFileSync(env['GITHUB_OUTPUT'], `actionable=${actionable}\n`, 'utf8')
  }
  return 0
}

export function runWeeklyUpdateJobStep(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const defaultBranch = env['DEFAULT_BRANCH'] ?? 'main'
  const token = env['GITHUB_TOKEN'] ?? ''
  const slug = env['PR_APP_SLUG'] ?? 'pulk-bot'
  console.log(`on-device model ready: ${env['AIAH_READY'] ?? ''}`)
  const authEnv = gitAuthEnv(env, token)
  const fetchBase = spawnSync(
    'git',
    ['fetch', '--quiet', 'origin', defaultBranch],
    { cwd, env: authEnv, stdio: 'inherit' },
  )
  if ((fetchBase.status ?? 1) !== 0) {
    return fetchBase.status ?? 1
  }
  const lsRemote = spawnSync(
    'git',
    ['ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/weekly-update'],
    { cwd, env: authEnv, stdio: 'ignore' },
  )
  if (lsRemote.status === 0) {
    const fetchBranch = spawnSync(
      'git',
      [
        'fetch',
        '--quiet',
        'origin',
        '+refs/heads/weekly-update:refs/remotes/origin/weekly-update',
      ],
      { cwd, env: authEnv, stdio: 'inherit' },
    )
    if ((fetchBranch.status ?? 1) !== 0) {
      return fetchBranch.status ?? 1
    }
  } else if (lsRemote.status !== 2) {
    return lsRemote.status ?? 1
  }
  for (const args of [
    ['checkout', '-B', 'weekly-update', `origin/${defaultBranch}`],
    ['config', '--local', 'user.name', `${slug}[bot]`],
    ['config', '--local', 'user.email', `${slug}[bot]@users.noreply.github.com`],
  ]) {
    const res = spawnSync('git', args, { cwd, env: authEnv, stdio: 'inherit' })
    if ((res.status ?? 1) !== 0) {
      return res.status ?? 1
    }
  }
  const run = spawnSync(
    process.execPath,
    ['.pulk/scripts/weekly-update.mts'],
    { cwd, env: authEnv, stdio: 'inherit' },
  )
  return run.status ?? 1
}

export function runCommitWeeklyFixes(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const base = env['BASE'] ?? 'main'
  const repo = env['REPOSITORY'] ?? ''
  const add = spawnSync('git', ['add', '--all'], { cwd, env, stdio: 'inherit' })
  if ((add.status ?? 1) !== 0) {
    return add.status ?? 1
  }
  const commit = spawnSync(
    process.execPath,
    [
      '.pulk/scripts/github/commit.mts',
      '--parent',
      `origin/${base}`,
      '--branch',
      'weekly-update',
      '--repo',
      repo,
      '--message',
      'chore(deps): apply weekly update fixes',
    ],
    { cwd, env, stdio: 'inherit' },
  )
  return commit.status ?? 1
}

export function runEnsureDependencyLabels(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const repo = env['REPOSITORY'] ?? ''
  const listed = spawnSync(
    'gh',
    ['api', '--paginate', `repos/${repo}/labels?per_page=100`, '--jq', '.[].name'],
    { cwd, env, encoding: 'utf8' },
  )
  if ((listed.status ?? 1) !== 0) {
    process.stderr.write(listed.stderr ?? '')
    return listed.status ?? 1
  }
  const existing = new Set(
    listed.stdout
      .split('\n')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean),
  )
  const required: ReadonlyArray<readonly [string, string, string]> = [
    ['dependencies', '0366d6', 'Dependency updates'],
    ['automation', '1d76db', 'Automated maintenance'],
  ]
  for (const [name, color, desc] of required) {
    if (!existing.has(name)) {
      const created = spawnSync(
        'gh',
        ['label', 'create', name, '--repo', repo, '--color', color, '--description', desc],
        { cwd, env, stdio: 'inherit' },
      )
      if ((created.status ?? 1) !== 0) {
        return created.status ?? 1
      }
    }
  }
  return 0
}

export function runDeliverWeeklyPr(
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): number {
  const branch = 'weekly-update'
  const date = new Date().toISOString().slice(0, 10)
  const serverUrl = env['SERVER_URL'] ?? 'https://github.com'
  const repo = env['REPOSITORY'] ?? ''
  const runId = env['GITHUB_RUN_ID'] ?? ''
  const base = env['BASE'] ?? 'main'
  const branchToken = env['BRANCH_TOKEN'] ?? ''
  const runUrl = `${serverUrl}/${repo}/actions/runs/${runId}`
  const branchGhEnv: NodeJS.ProcessEnv = { ...env, GH_TOKEN: branchToken }

  const diffCheck = spawnSync('git', ['diff', '--quiet', `origin/${base}..HEAD`], {
    cwd,
    env,
  })
  if (diffCheck.status === 0) {
    console.log(`no diff against ${base} — nothing to update.`)
    const closed = spawnSync('gh', ['pr', 'close', branch, '--repo', repo], {
      cwd,
      env,
      stdio: 'ignore',
    })
    if (closed.status === 0) {
      console.log('closed the now-empty PR.')
    }
    const matching = spawnSync(
      'gh',
      [
        'api',
        `repos/${repo}/git/matching-refs/heads/${branch}`,
        '--jq',
        'map(select(.ref == "refs/heads/weekly-update")) | length',
      ],
      { cwd, env: branchGhEnv, encoding: 'utf8' },
    )
    if (Number.parseInt((matching.stdout ?? '0').trim(), 10) > 0) {
      const val = spawnSync(
        process.execPath,
        [
          '.pulk/scripts/weekly-update.mts',
          '--validate-branch-delete',
          '--branch',
          branch,
          '--default-branch',
          base,
          '--owned',
        ],
        { cwd, env, stdio: 'inherit' },
      )
      if ((val.status ?? 1) !== 0) return val.status ?? 1
      const del = spawnSync(
        'gh',
        ['api', '--method', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`],
        { cwd, env: branchGhEnv, stdio: 'inherit' },
      )
      if ((del.status ?? 1) !== 0) return del.status ?? 1
    }
    return 0
  }

  const push = spawnSync(
    'git',
    ['push', '--no-verify', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`],
    { cwd, env: gitAuthEnv(env, branchToken), stdio: 'inherit' },
  )
  if ((push.status ?? 1) !== 0) {
    return push.status ?? 1
  }

  for (const [spec, outFile] of [
    [`origin/${base}:package.json`, '/tmp/pkg-before.json'],
    ['HEAD:package.json', '/tmp/pkg-after.json'],
    [`origin/${base}:pnpm-workspace.yaml`, '/tmp/ws-before.yaml'],
    ['HEAD:pnpm-workspace.yaml', '/tmp/ws-after.yaml'],
  ]) {
    const shown = spawnSync('git', ['show', spec!], { cwd, env, encoding: 'utf8' })
    writeFileSync(outFile!, shown.status === 0 ? (shown.stdout ?? '') : '', 'utf8')
  }

  const logRes = spawnSync(
    'git',
    ['log', '--format=- %s', `origin/${base}..HEAD`],
    { cwd, env, encoding: 'utf8' },
  )
  const lineArgs: string[] = []
  for (const line of (logRes.stdout ?? '').split('\n').slice(0, 50)) {
    if (line.trim()) {
      lineArgs.push('--line', line)
    }
  }
  const bodyArgs = [
    '.pulk/scripts/weekly-update/pr-body-cli.mts',
    '--base',
    base,
    '--date',
    date,
    '--run-url',
    runUrl,
    '--before-pkg',
    '/tmp/pkg-before.json',
    '--after-pkg',
    '/tmp/pkg-after.json',
    '--before-workspace',
    '/tmp/ws-before.yaml',
    '--after-workspace',
    '/tmp/ws-after.yaml',
    ...lineArgs,
  ]

  const existingPr = spawnSync(
    'gh',
    ['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--json', 'number', '--jq', '.[0].number // empty'],
    { cwd, env, encoding: 'utf8' },
  )
  let prNumber = (existingPr.stdout ?? '').trim()
  if (!prNumber) {
    const rendered = spawnSync(process.execPath, bodyArgs, {
      cwd,
      env,
      input: '',
      encoding: 'utf8',
    })
    if ((rendered.status ?? 1) !== 0) {
      process.stderr.write(rendered.stderr ?? '')
      return rendered.status ?? 1
    }
    writeFileSync('/tmp/pr-body.md', rendered.stdout ?? '', 'utf8')
    const created = spawnSync(
      'gh',
      [
        'api',
        '--method',
        'POST',
        `repos/${repo}/pulls`,
        '-f',
        `head=${branch}`,
        '-f',
        `base=${base}`,
        '-f',
        'title=chore(deps): rolling dependency update',
        '-F',
        'body=@/tmp/pr-body.md',
        '--jq',
        '.number',
      ],
      { cwd, env, encoding: 'utf8' },
    )
    if ((created.status ?? 1) !== 0) {
      process.stderr.write(created.stdout || created.stderr || '')
      return created.status ?? 1
    }
    prNumber = (created.stdout ?? '').trim()
    spawnSync(
      'gh',
      [
        'api',
        '--method',
        'POST',
        `repos/${repo}/issues/${prNumber}/labels`,
        '-f',
        'labels[]=dependencies',
        '-f',
        'labels[]=automation',
        '--silent',
      ],
      { cwd, env, stdio: 'inherit' },
    )
  } else {
    const currentBody = spawnSync(
      'gh',
      ['pr', 'view', prNumber, '--repo', repo, '--json', 'body', '--jq', '.body'],
      { cwd, env, encoding: 'utf8' },
    )
    const rendered = spawnSync(process.execPath, bodyArgs, {
      cwd,
      env,
      input: currentBody.stdout ?? '',
      encoding: 'utf8',
    })
    if ((rendered.status ?? 1) !== 0) {
      process.stderr.write(rendered.stderr ?? '')
      return rendered.status ?? 1
    }
    writeFileSync('/tmp/pr-body.md', rendered.stdout ?? '', 'utf8')
    const updated = spawnSync(
      'gh',
      ['api', '--method', 'PATCH', `repos/${repo}/pulls/${prNumber}`, '-F', 'body=@/tmp/pr-body.md', '--silent'],
      { cwd, env, stdio: 'inherit' },
    )
    if ((updated.status ?? 1) !== 0) return updated.status ?? 1
    console.log(`refreshed PR #${prNumber} with the ${date} entry.`)
  }

  const allPrs = spawnSync(
    'gh',
    ['pr', 'list', '--repo', repo, '--state', 'open', '--json', 'number,headRefName,isCrossRepository,labels,author'],
    { cwd, env, encoding: 'utf8' },
  )
  const superseded = spawnSync(
    process.execPath,
    ['.pulk/scripts/weekly-update/superseded-cli.mts', '--branch', branch],
    { cwd, env, input: allPrs.stdout ?? '', encoding: 'utf8' },
  )
  for (const row of (superseded.stdout ?? '').split('\n')) {
    if (!row.trim()) continue
    const [oldNum, oldHead, sameRepo] = row.split('\t')
    if (!oldNum || oldNum === prNumber) continue
    if (!oldHead) {
      console.error(`missing head ref for PR #${oldNum}.`)
      return 1
    }
    spawnSync(
      'gh',
      [
        'pr',
        'close',
        oldNum,
        '--repo',
        repo,
        '--comment',
        `Superseded by #${prNumber}, the rolling dependency PR. Updates now land on one long-lived \`${branch}\` branch, rebuilt from \`${base}\` each run, with every run recorded as a dated fold in that PR body.`,
      ],
      { cwd, env, stdio: 'inherit' },
    )
    console.log(`closed superseded PR #${oldNum}.`)
    if (sameRepo === 'true') {
      const val = spawnSync(
        process.execPath,
        [
          '.pulk/scripts/weekly-update.mts',
          '--validate-branch-delete',
          '--branch',
          oldHead,
          '--default-branch',
          base,
          '--owned',
        ],
        { cwd, env, stdio: 'inherit' },
      )
      if ((val.status ?? 1) !== 0) return val.status ?? 1
      const del = spawnSync(
        'gh',
        ['api', '--method', 'DELETE', `repos/${repo}/git/refs/heads/${oldHead}`],
        { cwd, env: branchGhEnv, stdio: 'inherit' },
      )
      if ((del.status ?? 1) !== 0) return del.status ?? 1
    }
  }
  return 0
}

export function main(args: readonly string[] = process.argv.slice(2)): number {
  const mode = args[0]
  if (mode === 'check-updates') return runCheckUpdatesGate()
  if (mode === 'run-update') return runWeeklyUpdateJobStep()
  if (mode === 'commit-fixes') return runCommitWeeklyFixes()
  if (mode === 'ensure-labels') return runEnsureDependencyLabels()
  if (mode === 'deliver-pr') return runDeliverWeeklyPr()
  console.error(
    'Usage: node .pulk/scripts/ci/weekly-update-steps.mts <check-updates|run-update|commit-fixes|ensure-labels|deliver-pr>',
  )
  return 1
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Run cron-weekly-update.yml CI steps (check updates, run update, commit fixes, ensure labels, deliver rolling PR)',
  help: 'Usage: node .pulk/scripts/ci/weekly-update-steps.mts <check-updates|run-update|commit-fixes|ensure-labels|deliver-pr>',
  intents: ['run weekly update ci workflow steps'],
  json: 'none',
  mutates: true,
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

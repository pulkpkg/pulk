import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { runApply } from '../../../../../scripts/update/node/security/apply.mts'
import { runBot } from '../../../../../scripts/update/node/security/bot.mts'
import { runCheck } from '../../../../../scripts/update/node/security/check.mts'
import {
  createDefaultGitHub,
  defaultGit,
  findOpenIssueByMarker,
  gitWithAuthArgs,
  resolveDefaultBaseBranch,
  syncFallbackIssue,
  syncPullRequest,
} from '../../../../../scripts/update/node/security/github.mts'
import {
  FALLBACK_MARKER,
  PR_MARKER,
  REMINDER_MARKER_PREFIX,
} from '../../../../../scripts/update/node/security/render.mts'
import { compareNodeSemver } from '../../../../../scripts/update/node/security/state.mts'
import type { NodeSecurityReport } from '../../../../../scripts/update/node/security/state.mts'

function makeSecurityFetch(options: {
  latest24?: string
  upcomingDate?: string
}): (url: string) => Promise<string> {
  const latest24 = options.latest24 ?? 'v24.2.0'
  const releases = [
    { version: latest24, date: '2026-05-01', security: true },
    { version: 'v24.1.0', date: '2026-04-01', security: false },
  ]
  const rssItem = options.upcomingDate
    ? `<item><title><![CDATA[Tuesday, May 12, 2026 Security Releases]]></title><link>https://nodejs.org/en/blog/vulnerability/may-2026-security-releases</link><pubDate>Tue, 05 May 2026 00:00:00 GMT</pubDate></item>`
    : ''
  return async (url: string) => {
    if (url.includes('index.json')) {
      return JSON.stringify(releases)
    }
    if (url.includes('vulnerability.xml') || url.includes('blog.xml')) {
      return `<?xml version="1.0" encoding="utf-8"?><rss version="2.0"><channel>${rssItem}</channel></rss>`
    }
    if (url.includes('may-2026-security-releases')) {
      return `The Node.js project will release new versions of the 24.x release line on or shortly after ${options.upcomingDate ?? '2026-05-12'}.`
    }
    return '{}'
  }
}

test('state.mts compareNodeSemver handles prereleases, numeric/alpha identifiers, lengths, and invalid semver', () => {
  assert.equal(compareNodeSemver('24.0.0', '24.0.0-alpha.1') > 0, true)
  assert.equal(compareNodeSemver('24.0.0-alpha.1', '24.0.0') < 0, true)
  assert.equal(compareNodeSemver('24.0.0-1', '24.0.0-2') < 0, true)
  assert.equal(compareNodeSemver('24.0.0-1', '24.0.0-alpha') < 0, true)
  assert.equal(compareNodeSemver('24.0.0-alpha', '24.0.0-1') > 0, true)
  assert.equal(compareNodeSemver('24.0.0-alpha', '24.0.0-beta') < 0, true)
  assert.equal(compareNodeSemver('24.0.0-alpha', '24.0.0-alpha.1') < 0, true)
  assert.equal(compareNodeSemver('24.0.0-alpha.1', '24.0.0-alpha') > 0, true)
  assert.equal(compareNodeSemver('24.0.0-alpha.1', '24.0.0-alpha.1'), 0)
  assert.equal(compareNodeSemver('not-a-ver', 'other') < 0, true)
  assert.equal(compareNodeSemver('same', 'same'), 0)
})

test('github.mts covers defaultGit, empty token, createDefaultGitHub, explicit base, error status, and PATCH updates', async () => {
  const gitRes = defaultGit(['--version'], process.cwd())
  assert.equal(gitRes.status, 0)
  assert.deepEqual(gitWithAuthArgs('', ['status']), ['status'])

  const origFetch = globalThis.fetch
  globalThis.fetch = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    if (init?.method === 'DELETE') {
      return new Response(null, { status: 204 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch
  try {
    const gh = createDefaultGitHub('tok')
    const r1 = await gh<{ ok: boolean }>('POST', '/test', { a: 1 })
    assert.equal(r1.status, 200)
    assert.equal(r1.data.ok, true)
    const r2 = await gh<undefined>('DELETE', '/test')
    assert.equal(r2.status, 204)
    assert.equal(r2.data, undefined)
  } finally {
    globalThis.fetch = origFetch
  }

  assert.equal(
    await resolveDefaultBaseBranch(
      async () => ({ status: 200, data: {} as never }),
      'pulkpkg/pulk',
      'develop',
    ),
    'develop',
  )

  assert.equal(
    await findOpenIssueByMarker(
      async () => ({ status: 500, data: undefined as never }),
      'pulkpkg/pulk',
      'marker',
    ),
    undefined,
  )

  const methods: string[] = []
  const patchedFallback = await syncFallbackIssue(
    async (method, apiPath) => {
      methods.push(`${method} ${apiPath}`)
      if (method === 'GET') {
        return {
          status: 200,
          data: [
            {
              number: 7,
              html_url: 'https://github.com/pulkpkg/pulk/issues/7',
              body: FALLBACK_MARKER,
            },
          ] as never,
        }
      }
      return {
        status: 200,
        data: {
          number: 7,
          html_url: 'https://github.com/pulkpkg/pulk/issues/7',
        } as never,
      }
    },
    'pulkpkg/pulk',
    ['.github/workflows/ci.yml'],
  )
  assert.equal(patchedFallback.number, 7)
  assert.ok(
    methods.some(m => m.startsWith('PATCH /repos/pulkpkg/pulk/issues/7')),
  )

  const prReport = {
    today: '2026-05-05',
    botAction: 'open-pr',
    updateCount: 1,
    evaluations: [],
    reminders: [],
  } as unknown as NodeSecurityReport
  const prMethods: string[] = []
  const patchedPr = await syncPullRequest(
    async (method, apiPath) => {
      prMethods.push(`${method} ${apiPath}`)
      if (method === 'GET') {
        return {
          status: 200,
          data: [
            {
              number: 12,
              html_url: 'https://github.com/pulkpkg/pulk/pull/12',
              body: PR_MARKER,
              mergeable: true,
              mergeable_state: 'clean',
            },
          ] as never,
        }
      }
      return {
        status: 200,
        data: {
          number: 12,
          html_url: 'https://github.com/pulkpkg/pulk/pull/12',
          mergeable: true,
          mergeable_state: 'clean',
        } as never,
      }
    },
    'pulkpkg/pulk',
    'pulk/node-security-updates',
    'main',
    prReport,
    ['.node-version'],
    undefined,
  )
  assert.equal(patchedPr.number, 12)
  assert.ok(
    prMethods.some(m => m.startsWith('PATCH /repos/pulkpkg/pulk/pulls/12')),
  )
})

test('apply.mts, check.mts, and bot.mts cover check/apply/bot CLI paths (noop, dry-run, updates, reminders, push errors)', async t => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-node-sec-cli-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  mkdirSync(path.join(tmp, '.github/workflows'), { recursive: true })
  writeFileSync(path.join(tmp, '.node-version'), '24.1.0\n')
  writeFileSync(
    path.join(tmp, '.github/workflows/ci.yml'),
    'jobs:\n  t:\n    steps:\n      - uses: actions/setup-node@v6\n        with:\n          node-version-file: .node-version\n',
  )

  const logs: string[] = []
  const origLog = console.log
  console.log = (...a: unknown[]) => logs.push(a.join(' '))
  try {
    const fetchWithUpdate = makeSecurityFetch({
      latest24: 'v24.2.0',
      upcomingDate: '2026-05-12',
    })
    const chkText = await runCheck(['--root', tmp, '--today', '2026-05-05'], {
      fetchText: fetchWithUpdate,
    })
    assert.equal(chkText.exitCode, 0)
    assert.equal(chkText.report.updateCount, 1)

    const chkJson = await runCheck(
      ['--root', tmp, '--today', '2026-05-05', '--json'],
      { fetchText: fetchWithUpdate },
    )
    assert.equal(chkJson.exitCode, 0)

    const applyDry = await runApply(
      ['--root', tmp, '--today', '2026-05-05', '--dry-run'],
      { fetchText: fetchWithUpdate },
    )
    assert.deepEqual(applyDry.changedFiles, ['.node-version'])

    const applyJson = await runApply(
      ['--root', tmp, '--today', '2026-05-05', '--dry-run', '--json'],
      { fetchText: fetchWithUpdate },
    )
    assert.equal(applyJson.exitCode, 0)

    // Bot dry-run for OPEN_PR (text output)
    const botDryOpen = await runBot(
      ['--root', tmp, '--today', '2026-05-05', '--dry-run'],
      { fetchText: fetchWithUpdate },
    )
    assert.equal(botDryOpen.result.dryRun, true)

    // Bot live OPEN_PR when git diff --cached --quiet returns 0 (already matches)
    const botAlreadyClean = await runBot(
      ['--root', tmp, '--repo', 'pulkpkg/pulk', '--today', '2026-05-05'],
      {
        fetchText: fetchWithUpdate,
        token: 'tok',
        github: async () => ({
          status: 200,
          data: { default_branch: 'main' } as never,
        }),
        git: () => ({ status: 0, stdout: '', stderr: '' }),
      },
    )
    assert.equal(botAlreadyClean.result.action, 'noop')

    // Reset .node-version and test push non-permission failure
    writeFileSync(path.join(tmp, '.node-version'), '24.1.0\n')
    await assert.rejects(
      () =>
        runBot(
          ['--root', tmp, '--repo', 'pulkpkg/pulk', '--today', '2026-05-05'],
          {
            fetchText: fetchWithUpdate,
            token: 'tok',
            github: async () => ({
              status: 200,
              data: { default_branch: 'main' } as never,
            }),
            git: args => {
              if (args.includes('--quiet')) {
                return { status: 1, stdout: '', stderr: '' }
              }
              if (args.includes('push')) {
                return { status: 128, stdout: '', stderr: 'remote rejected' }
              }
              return { status: 0, stdout: '', stderr: '' }
            },
          },
        ),
      /git push failed/,
    )

    // Test OPEN_PR linking an open reminder issue comment
    writeFileSync(path.join(tmp, '.node-version'), '24.1.0\n')
    const botWithReminder = await runBot(
      ['--root', tmp, '--repo', 'pulkpkg/pulk', '--today', '2026-05-05'],
      {
        fetchText: fetchWithUpdate,
        token: 'tok',
        github: async (method, apiPath) => {
          if (apiPath.endsWith('/repos/pulkpkg/pulk')) {
            return { status: 200, data: { default_branch: 'main' } as never }
          }
          if (apiPath.includes('/issues?state=open')) {
            return {
              status: 200,
              data: [
                {
                  number: 42,
                  html_url: 'https://github.com/pulkpkg/pulk/issues/42',
                  body: `${REMINDER_MARKER_PREFIX}may-2026-security-releases -->`,
                },
              ] as never,
            }
          }
          if (apiPath.includes('/pulls?state=open')) {
            return { status: 200, data: [] as never }
          }
          if (method === 'POST' && apiPath.endsWith('/pulls')) {
            return {
              status: 201,
              data: {
                number: 99,
                html_url: 'https://github.com/pulkpkg/pulk/pull/99',
              } as never,
            }
          }
          if (apiPath.includes('/comments')) {
            return { status: 200, data: [] as never }
          }
          return { status: 200, data: {} as never }
        },
        git: args => {
          if (args.includes('--quiet')) {
            return { status: 1, stdout: '', stderr: '' }
          }
          return { status: 0, stdout: '', stderr: '' }
        },
      },
    )
    assert.equal(botWithReminder.result.prNumber, 99)
    assert.equal(botWithReminder.result.issueNumber, 42)

    // Apply live & then re-run when no updates needed
    writeFileSync(path.join(tmp, '.node-version'), '24.1.0\n')
    const applyLive = await runApply(['--root', tmp, '--today', '2026-05-05'], {
      fetchText: fetchWithUpdate,
    })
    assert.deepEqual(applyLive.changedFiles, ['.node-version'])

    const applyNoop = await runApply(['--root', tmp, '--today', '2026-05-05'], {
      fetchText: makeSecurityFetch({ latest24: 'v24.2.0' }),
    })
    assert.deepEqual(applyNoop.changedFiles, [])

    // Bot NOOP
    const botNoop = await runBot(['--root', tmp, '--today', '2026-05-05'], {
      fetchText: makeSecurityFetch({ latest24: 'v24.2.0' }),
    })
    assert.equal(botNoop.result.action, 'noop')

    // Bot dry-run for POLL_RELEASE_DAY and SET_REMINDER
    const botDryPoll = await runBot(
      ['--root', tmp, '--today', '2026-05-12', '--dry-run'],
      {
        fetchText: makeSecurityFetch({
          latest24: 'v24.2.0',
          upcomingDate: '2026-05-12',
        }),
      },
    )
    assert.equal(botDryPoll.result.dryRun, true)

    const botDryRemind = await runBot(
      ['--root', tmp, '--today', '2026-05-05', '--dry-run'],
      {
        fetchText: makeSecurityFetch({
          latest24: 'v24.2.0',
          upcomingDate: '2026-05-15',
        }),
      },
    )
    assert.equal(botDryRemind.result.dryRun, true)
  } finally {
    console.log = origLog
  }
})

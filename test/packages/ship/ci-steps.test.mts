import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { runAiahBotStepsCli } from '../../../packages/ship/scripts/bot/ci-steps.mts'
import { runGithubCodeCoverageStep } from '../../../packages/ship/scripts/github-code-coverage-steps.mts'
import { buildCargoPublishArgs } from '../../../packages/ship/scripts/publish-cargo-step.mts'
import { runTagReleaseStep } from '../../../packages/ship/scripts/publish-npm-steps.mts'
import { runResolveTargetStep } from '../../../packages/ship/scripts/release-github-steps.mts'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../..')

const SHIP_CI_SCRIPTS = [
  'packages/ship/scripts/bot/ci-steps.mts',
  'packages/ship/scripts/github-code-coverage-steps.mts',
  'packages/ship/scripts/publish-cargo-step.mts',
  'packages/ship/scripts/publish-npm-steps.mts',
  'packages/ship/scripts/release-github-steps.mts',
]

describe('packages/ship extracted CI step scripts', () => {
  it('all 5 ship CI scripts are standalone (only node:* imports) and self-describing', () => {
    for (const rel of SHIP_CI_SCRIPTS) {
      const abs = path.join(REPO_ROOT, rel)
      const source = readFileSync(abs, 'utf8')
      const imports = [...source.matchAll(/\bfrom\s+['"]([^'"]+)['"]/gu)].map(
        m => m[1]!,
      )
      assert.ok(imports.length > 0, `${rel} should have node:* imports`)
      for (const spec of imports) {
        assert.ok(
          spec.startsWith('node:'),
          `${rel} must be standalone (only node:* imports), got "${spec}"`,
        )
      }
      const desc = spawnSync(process.execPath, [abs, '--describe', '--json'], {
        encoding: 'utf8',
      })
      assert.equal(desc.status, 0, desc.stderr)
      const parsed = JSON.parse(desc.stdout) as {
        describe?: string
        help?: string
        mutates?: boolean
      }
      assert.ok(parsed.describe && parsed.help && parsed.mutates === true)
    }
  })

  it('buildCargoPublishArgs handles workspace, named crate, and dry-run', () => {
    assert.deepEqual(buildCargoPublishArgs({}), ['publish', '--workspace'])
    assert.deepEqual(
      buildCargoPublishArgs({
        INPUT_CRATE: 'pulk-core',
        INPUT_DRY_RUN: 'true',
      }),
      ['publish', '-p', 'pulk-core', '--dry-run'],
    )
  })

  it('runTagReleaseStep creates missing tag, accepts matching SHA, and rejects mismatched SHA', async () => {
    const calls: Array<{ url: string; method: string }> = []
    const createFetch = (async (url: string | URL, init?: RequestInit) => {
      calls.push({ url: String(url), method: init?.method ?? 'GET' })
      if ((init?.method ?? 'GET') === 'GET') {
        return new Response('', { status: 404 })
      }
      return new Response('{}', { status: 201 })
    }) as typeof fetch

    const baseEnv = {
      GITHUB_REPOSITORY: 'pulkpkg/pulk',
      GITHUB_SHA: 'abc123',
      VERSION: '1.2.3',
      GH_TOKEN: 'tok',
    }
    assert.equal(await runTagReleaseStep(baseEnv, createFetch), 0)
    assert.equal(calls.length, 2)
    assert.equal(calls[1]!.method, 'POST')

    const matchFetch = (async () =>
      new Response(
        JSON.stringify({ object: { type: 'commit', sha: 'abc123' } }),
        {
          status: 200,
        },
      )) as typeof fetch
    assert.equal(await runTagReleaseStep(baseEnv, matchFetch), 0)

    const mismatchFetch = (async () =>
      new Response(
        JSON.stringify({ object: { type: 'commit', sha: 'deadbeef' } }),
        {
          status: 200,
        },
      )) as typeof fetch
    assert.equal(await runTagReleaseStep(baseEnv, mismatchFetch), 1)
  })

  it('runResolveTargetStep writes push target outputs and fails on missing dispatch tag', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'ship-ci-steps-'))
    try {
      const out = path.join(tmp, 'github-output')
      const code = runResolveTargetStep({
        EVENT_NAME: 'push',
        REF_NAME: 'v1.0.0',
        GITHUB_SHA: 'cafe1234',
        GITHUB_OUTPUT: out,
      })
      assert.equal(code, 0)
      assert.equal(
        readFileSync(out, 'utf8'),
        'tag=v1.0.0\nsha=cafe1234\ncut_release=true\n',
      )
      assert.equal(runResolveTargetStep({ EVENT_NAME: 'workflow_dispatch' }), 1)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runGithubCodeCoverageStep rejects missing COVERAGE_RUN and runAiahBotStepsCli rejects unknown mode', () => {
    assert.equal(runGithubCodeCoverageStep({}), 1)
    assert.equal(runAiahBotStepsCli(['unknown-mode']), 1)
  })
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  cleanupCanonVerification,
  executeCanonVerification,
  canonVerificationContext,
  canonVerificationIsCurrent,
  canonVerificationReportPath,
  runCanonAdapter,
  verifyCanonCandidate,
} from '../../../../../.pulk/scripts/canon/candidate/verify.mts'
import { hashCanonInputs } from '../../../../../.pulk/scripts/canon/verification/inputs.mts'
import type { CanonCandidatePlan } from '../../../../../.pulk/scripts/canon/candidate/plan.mts'
import type {
  CanonAdapterInput,
  CanonVerification,
} from '../../../../../.pulk/scripts/canon/verification/schema.mts'

function createTempDir(
  t: test.TestContext,
  prefix = 'canon-verify-',
): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)))
  t.after(() => {
    rmSync(dir, { force: true, recursive: true })
  })
  return dir
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync(
    'git',
    [
      '-C',
      cwd,
      '-c',
      'commit.gpgsign=false',
      '-c',
      'tag.gpgsign=false',
      ...args,
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_AUTHOR_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'Test',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  )
  assert.equal(
    result.status,
    0,
    `git ${args.join(' ')} failed: ${String(result.stderr)}`,
  )
  return String(result.stdout).trim()
}

function createFixture(t: test.TestContext, adapterBody: string) {
  const root = createTempDir(t, 'canon-verify-root-')
  const checkout = path.join(root, 'vendor', 'upstream')
  mkdirSync(checkout, { recursive: true })
  git(checkout, ['init', '--initial-branch=main'])

  writeFileSync(path.join(checkout, 'index.txt'), 'v1\n')
  git(checkout, ['add', 'index.txt'])
  git(checkout, ['commit', '-m', 'baseline'])
  const baselineSha = git(checkout, ['rev-parse', 'HEAD'])

  writeFileSync(path.join(checkout, 'index.txt'), 'v2\n')
  git(checkout, ['add', 'index.txt'])
  git(checkout, ['commit', '-m', 'candidate'])
  const candidateSha = git(checkout, ['rev-parse', 'HEAD'])

  const scriptsDir = path.join(root, 'scripts')
  const inputsDir = path.join(root, 'inputs')
  mkdirSync(scriptsDir, { recursive: true })
  mkdirSync(inputsDir, { recursive: true })
  writeFileSync(path.join(inputsDir, 'spec.txt'), 'feature-1\n')
  writeFileSync(path.join(scriptsDir, 'adapter.mjs'), adapterBody)

  const plan: CanonCandidatePlan = {
    baselineSha,
    candidateSha,
    candidateTag: 'v2.0.0',
    changedFiles: ['index.txt'],
    checkout,
    eligible: true,
    id: 'pin-upstream',
    messages: [],
    policy: 'track-latest',
    publishedAt: '2026-01-01T00:00:00Z',
    upstream: 'upstream',
  }

  const verification: CanonVerification = {
    inputs: ['inputs/spec.txt'],
    script: 'scripts/adapter.mjs',
  }

  return { baselineSha, candidateSha, checkout, plan, root, verification }
}

const PASSING_ADAPTER = `
import { readFileSync, writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const inputPath = args[args.indexOf('--input') + 1]
const reportPath = args[args.indexOf('--report') + 1]
const input = JSON.parse(readFileSync(inputPath, 'utf8'))
writeFileSync(reportPath, JSON.stringify({
  status: 'passed',
  features: [{ id: input.id, status: 'passed', evidence: ['ok'] }],
  unmappedChanges: [],
}))
`

test('canonVerificationReportPath, context, and isCurrent validate reports', t => {
  const { candidateSha, plan, root, verification } = createFixture(
    t,
    PASSING_ADAPTER,
  )

  const reportPath = canonVerificationReportPath(root, plan.id)
  const expectedHash = crypto.createHash('sha256').update(plan.id).digest('hex')
  assert.equal(
    reportPath,
    path.join(root, '.cache', 'pulk', 'canon', `${expectedHash}.json`),
  )

  const context = canonVerificationContext(plan, verification)
  assert.deepEqual(context, {
    baseline: plan.baselineSha,
    candidate: plan.candidateSha,
    id: plan.id,
    policy: plan.policy,
    tag: plan.candidateTag,
    verification,
  })

  const inputHash = hashCanonInputs(root, verification, context)
  const validReport = {
    inputHash,
    plan,
    result: {
      features: [{ evidence: ['ok'], id: plan.id, status: 'passed' as const }],
      status: 'passed' as const,
      unmappedChanges: [],
    },
    status: 'passed' as const,
    version: 1 as const,
  }

  assert.equal(
    canonVerificationIsCurrent(
      root,
      validReport,
      verification,
      candidateSha,
    ),
    true,
  )
  assert.equal(
    canonVerificationIsCurrent(
      root,
      { ...validReport, status: 'failed' },
      verification,
      candidateSha,
    ),
    false,
  )
  assert.equal(
    canonVerificationIsCurrent(
      root,
      validReport,
      verification,
      '0000000000000000000000000000000000000000',
    ),
    false,
  )
  assert.equal(
    canonVerificationIsCurrent(
      root,
      { ...validReport, inputHash: 'stale' },
      verification,
      candidateSha,
    ),
    false,
  )
})

test('runCanonAdapter handles exit failure, oversized output, invalid schema, and success', async t => {
  const { baselineSha, candidateSha, plan, root, verification } = createFixture(
    t,
    PASSING_ADAPTER,
  )
  const scratch = createTempDir(t, 'canon-adapter-scratch-')
  const input: CanonAdapterInput = {
    baseline: { path: root, sha: baselineSha },
    candidate: {
      eligible: true,
      path: root,
      sha: candidateSha,
      tag: 'v2.0.0',
    },
    changedFiles: ['index.txt'],
    id: plan.id,
    repoRoot: root,
    version: 1,
  }

  const ok = await runCanonAdapter(
    root,
    { ...verification, timeout_seconds: 10 },
    input,
    scratch,
  )
  assert.equal(ok.status, 'passed')

  writeFileSync(path.join(root, 'scripts', 'adapter.mjs'), 'process.exit(2)\n')
  const failed = await runCanonAdapter(root, verification, input, scratch)
  assert.deepEqual(failed, {
    features: [],
    status: 'failed',
    unmappedChanges: ['index.txt'],
  })

  writeFileSync(
    path.join(root, 'scripts', 'adapter.mjs'),
    `import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const reportPath = args[args.indexOf('--report') + 1]
writeFileSync(reportPath, Buffer.alloc(4 * 1024 * 1024 + 1, 97))
`,
  )
  await assert.rejects(
    () => runCanonAdapter(root, verification, input, scratch),
    /exceeds 4 MiB/,
  )

  writeFileSync(
    path.join(root, 'scripts', 'adapter.mjs'),
    `import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const reportPath = args[args.indexOf('--report') + 1]
writeFileSync(reportPath, JSON.stringify({ status: 'passed' }))
`,
  )
  await assert.rejects(
    () => runCanonAdapter(root, verification, input, scratch),
    /Invalid canon adapter report/,
  )
})

test('verifyCanonCandidate executes verification end-to-end and enforces lock', async t => {
  const { candidateSha, plan, root, verification } = createFixture(
    t,
    PASSING_ADAPTER,
  )

  const report = await verifyCanonCandidate(root, plan, verification)
  assert.equal(report.status, 'passed')
  assert.equal(
    canonVerificationIsCurrent(root, report, verification, candidateSha),
    true,
  )

  const reportPath = canonVerificationReportPath(root, plan.id)
  const lockPath = `${reportPath}.lock`
  assert.equal(existsSync(lockPath), false)
  assert.equal(
    (JSON.parse(readFileSync(reportPath, 'utf8')) as { status: string }).status,
    'passed',
  )

  // Verify lock contention rejects immediately with EEXIST.
  writeFileSync(lockPath, '')
  t.after(() => {
    rmSync(lockPath, { force: true })
  })
  await assert.rejects(
    () => verifyCanonCandidate(root, plan, verification),
    (err: NodeJS.ErrnoException) => err.code === 'EEXIST',
  )
})

test('executeCanonVerification classifies failed, unknown, and mutated runs', async t => {
  const { plan, root, verification } = createFixture(
    t,
    `import { writeFileSync } from 'node:fs'
const args = process.argv.slice(2)
const reportPath = args[args.indexOf('--report') + 1]
writeFileSync(reportPath, JSON.stringify({
  status: 'unknown',
  features: [{ id: 'pin-upstream', status: 'unknown', evidence: ['pending'] }],
  unmappedChanges: [],
}))
`,
  )

  const unknownReport = await executeCanonVerification(
    root,
    plan,
    verification,
  )
  assert.equal(unknownReport.status, 'unknown')

  const ineligibleReport = await executeCanonVerification(
    root,
    { ...plan, eligible: false },
    verification,
  )
  assert.equal(ineligibleReport.status, 'unknown')

  // Adapter fails with non-zero exit -> status is 'failed'.
  writeFileSync(path.join(root, 'scripts', 'adapter.mjs'), 'process.exit(1)\n')
  const failedReport = await executeCanonVerification(
    root,
    plan,
    verification,
  )
  assert.equal(failedReport.status, 'failed')

  // Adapter returns passed but dirties candidate worktree -> unchanged is false -> status is 'failed'.
  writeFileSync(
    path.join(root, 'scripts', 'adapter.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
const inputPath = args[args.indexOf('--input') + 1]
const reportPath = args[args.indexOf('--report') + 1]
const input = JSON.parse(readFileSync(inputPath, 'utf8'))
writeFileSync(path.join(input.candidate.path, 'dirty.txt'), 'mutated')
writeFileSync(reportPath, JSON.stringify({
  status: 'passed',
  features: [{ id: input.id, status: 'passed', evidence: ['ok'] }],
  unmappedChanges: [],
}))
`,
  )
  const dirtyReport = await executeCanonVerification(
    root,
    plan,
    verification,
  )
  assert.equal(dirtyReport.status, 'failed')

  // Adapter returns passed but mutates verification input -> inputHash changes -> status is 'failed'.
  writeFileSync(
    path.join(root, 'scripts', 'adapter.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
const args = process.argv.slice(2)
const inputPath = args[args.indexOf('--input') + 1]
const reportPath = args[args.indexOf('--report') + 1]
const input = JSON.parse(readFileSync(inputPath, 'utf8'))
writeFileSync(path.join(input.repoRoot, 'inputs', 'spec.txt'), 'tampered')
writeFileSync(reportPath, JSON.stringify({
  status: 'passed',
  features: [{ id: input.id, status: 'passed', evidence: ['ok'] }],
  unmappedChanges: [],
}))
`,
  )
  const tamperedInputReport = await executeCanonVerification(
    root,
    plan,
    verification,
  )
  assert.equal(tamperedInputReport.status, 'failed')
})

test('verifyCanonCandidate writes unknown status and throws AggregateError when worktree creation fails', async t => {
  const { plan, root, verification } = createFixture(t, PASSING_ADAPTER)
  const badPlan: CanonCandidatePlan = {
    ...plan,
    candidateSha: '0000000000000000000000000000000000000000',
  }

  await assert.rejects(
    () => verifyCanonCandidate(root, badPlan, verification),
    (err: unknown) => err instanceof AggregateError && err.errors.length > 0,
  )

  const reportPath = canonVerificationReportPath(root, badPlan.id)
  assert.deepEqual(JSON.parse(readFileSync(reportPath, 'utf8')), {
    status: 'unknown',
    version: 1,
  })
  assert.equal(existsSync(`${reportPath}.lock`), false)
})

test('cleanupCanonVerification collects remove, release, and deleteScratch failures', async () => {
  const okFailures = await cleanupCanonVerification({
    checkout: '/tmp/checkout',
    created: ['/tmp/wt-1'],
    deleteScratch: async () => {},
    release: () => true,
    remove: () => 'removed',
    reserved: ['/tmp/wt-1'],
    scratch: '/tmp/scratch',
  })
  assert.deepEqual(okFailures, [])

  const failures = await cleanupCanonVerification({
    checkout: '/tmp/checkout',
    created: ['/tmp/wt-1', '/tmp/wt-2'],
    deleteScratch: async () => {
      throw new Error('delete failed')
    },
    release: dir => {
      if (dir === '/tmp/wt-2') {
        throw new Error('release failed')
      }
      return true
    },
    remove: (_checkout, dir) => {
      if (dir === '/tmp/wt-1') {
        throw new Error('remove threw')
      }
      return 'locked'
    },
    reserved: ['/tmp/wt-1', '/tmp/wt-2'],
    scratch: '/tmp/scratch',
  })

  assert.equal(failures.length, 4)
  assert.match(
    String(failures[0]),
    /Cannot remove canon worktree: \/tmp\/wt-2 \(locked\)/,
  )
  assert.match(String(failures[1]), /remove threw/)
  assert.match(String(failures[2]), /release failed/)
  assert.match(String(failures[3]), /delete failed/)
})

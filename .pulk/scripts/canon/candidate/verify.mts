import crypto from 'node:crypto'
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { strictDelete } from '../../fs/strict.mts'
import { spawn } from '../../process/child-process.mts'
import {
  releaseWorktreeReservation,
  removeWorktree,
  worktreePathFor,
} from '../../git/worktree.mts'
import { gitIn } from '../git.mts'
import {
  hashCanonInputs,
  canonInputPath,
} from '../verification/inputs.mts'
import {
  isCanonAdapterResult,
  canonAdapterPassed,
} from '../verification/schema.mts'
import type {
  CanonAdapterInput,
  CanonAdapterResult,
  CanonVerification,
} from '../verification/schema.mts'
import type { CanonCandidatePlan } from './plan.mts'

export interface CanonVerificationReport {
  version: 1
  plan: CanonCandidatePlan
  inputHash: string
  status: 'passed' | 'failed' | 'unknown'
  result: CanonAdapterResult
}

export function canonVerificationReportPath(
  root: string,
  id: string,
): string {
  return path.join(
    root,
    '.cache',
    'pulk',
    'canon',
    `${crypto.createHash('sha256').update(id).digest('hex')}.json`,
  )
}

export function canonVerificationContext(
  plan: CanonCandidatePlan,
  verification: CanonVerification,
): unknown {
  return {
    baseline: plan.baselineSha,
    candidate: plan.candidateSha,
    tag: plan.candidateTag,
    id: plan.id,
    policy: plan.policy,
    verification,
  }
}

export function canonVerificationIsCurrent(
  root: string,
  report: CanonVerificationReport,
  verification: CanonVerification,
  candidateSha: string,
): boolean {
  return (
    report.version === 1 &&
    report.status === 'passed' &&
    report.plan.eligible &&
    report.plan.candidateSha === candidateSha &&
    canonAdapterPassed(report.result) &&
    report.inputHash ===
      hashCanonInputs(
        root,
        verification,
        canonVerificationContext(report.plan, verification),
      )
  )
}

export async function runCanonAdapter(
  root: string,
  verification: CanonVerification,
  input: CanonAdapterInput,
  scratch: string,
): Promise<CanonAdapterResult> {
  const script = canonInputPath(root, verification.script)
  const inputPath = path.join(scratch, 'input.json')
  const reportPath = path.join(scratch, 'result.json')
  writeFileSync(inputPath, JSON.stringify(input), { mode: 0o600 })
  const processResult = await spawn(
    process.execPath,
    [script, '--input', inputPath, '--report', reportPath],
    {
      cwd: root,
      timeout: (verification.timeout_seconds ?? 300) * 1000,
      throws: false,
      stdio: 'pipe',
    },
  )
  if (processResult.code !== 0) {
    return {
      status: 'failed',
      features: [],
      unmappedChanges: input.changedFiles,
    }
  }
  if (statSync(reportPath).size > 4 * 1024 * 1024) {
    throw new Error('Canon adapter report exceeds 4 MiB.')
  }
  const bytes = readFileSync(reportPath)
  const result: unknown = JSON.parse(bytes.toString('utf8'))
  if (!isCanonAdapterResult(result)) {
    throw new Error(
      'Invalid canon adapter report. Fix: return the documented result schema.',
    )
  }
  return result
}

export async function verifyCanonCandidate(
  root: string,
  plan: CanonCandidatePlan,
  verification: CanonVerification,
): Promise<CanonVerificationReport> {
  const filename = canonVerificationReportPath(root, plan.id)
  mkdirSync(path.dirname(filename), { recursive: true })
  const lockPath = `${filename}.lock`
  const lock = openSync(lockPath, 'wx', 0o600)
  try {
    writeFileSync(filename, JSON.stringify({ version: 1, status: 'unknown' }), {
      mode: 0o600,
    })
    return await executeCanonVerification(root, plan, verification)
  } catch (error) {
    writeFileSync(filename, JSON.stringify({ version: 1, status: 'unknown' }), {
      mode: 0o600,
    })
    throw error
  } finally {
    closeSync(lock)
    await strictDelete(lockPath, { base: path.dirname(lockPath) })
  }
}

export async function executeCanonVerification(
  root: string,
  plan: CanonCandidatePlan,
  verification: CanonVerification,
): Promise<CanonVerificationReport> {
  const context = canonVerificationContext(plan, verification)
  const inputHash = hashCanonInputs(root, verification, context)
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'canon-adapter-'))
  const reserved: string[] = []
  const created: string[] = []
  const failures: unknown[] = []
  let verified: CanonVerificationReport | undefined
  try {
    const baseline = worktreePathFor('canon-baseline')
    reserved.push(baseline)
    const candidate = worktreePathFor('canon-candidate')
    reserved.push(candidate)
    for (const [directory, sha] of [
      [baseline, plan.baselineSha],
      [candidate, plan.candidateSha],
    ]) {
      gitIn(plan.checkout, [
        '-c',
        `core.hooksPath=${scratch}`,
        'worktree',
        'add',
        '--detach',
        directory!,
        sha!,
      ])
      created.push(directory!)
    }
    const input: CanonAdapterInput = {
      version: 1,
      id: plan.id,
      repoRoot: root,
      baseline: { sha: plan.baselineSha, path: baseline },
      candidate: {
        sha: plan.candidateSha,
        path: candidate,
        tag: plan.candidateTag,
        publishedAt: plan.publishedAt,
        eligible: plan.eligible,
      },
      changedFiles: plan.changedFiles,
    }
    const result = await runCanonAdapter(root, verification, input, scratch)
    const unchanged =
      inputHash === hashCanonInputs(root, verification, context) &&
      created.every(
        directory =>
          gitIn(directory, [
            'status',
            '--porcelain',
            '--untracked-files=all',
            '--ignored=matching',
          ]).trim() === '' &&
          gitIn(directory, ['rev-parse', 'HEAD']).trim() ===
            (directory === baseline ? plan.baselineSha : plan.candidateSha),
      )
    const status = !unchanged
      ? 'failed'
      : canonAdapterPassed(result) && plan.eligible
        ? 'passed'
        : result.status === 'failed'
          ? 'failed'
          : 'unknown'
    const report: CanonVerificationReport = {
      version: 1,
      plan,
      inputHash,
      status,
      result,
    }
    const filename = canonVerificationReportPath(root, plan.id)
    mkdirSync(path.dirname(filename), { recursive: true })
    writeFileSync(filename, JSON.stringify(report, undefined, 2), {
      mode: 0o600,
    })
    verified = report
  } catch (error) {
    failures.push(error)
  }
  failures.push(
    ...(await cleanupCanonVerification({
      checkout: plan.checkout,
      created,
      reserved,
      scratch,
    })),
  )
  if (failures.length > 0) {
    throw new AggregateError(
      failures,
      'Canon verification or cleanup failed.',
    )
  }
  return verified!
}

export async function cleanupCanonVerification(config: {
  checkout: string
  created: string[]
  reserved: string[]
  scratch: string
  remove?: typeof removeWorktree | undefined
  release?: typeof releaseWorktreeReservation | undefined
  deleteScratch?: typeof strictDelete | undefined
}): Promise<unknown[]> {
  const { checkout, created, reserved, scratch } = config
  const remove = config.remove ?? removeWorktree
  const release = config.release ?? releaseWorktreeReservation
  const deleteScratch = config.deleteScratch ?? strictDelete
  const failures: unknown[] = []
  const reversed = created.toReversed()
  for (let index = 0, { length } = reversed; index < length; index += 1) {
    const directory = reversed[index]!
    try {
      const outcome = remove(checkout, directory, { force: true })
      if (outcome !== 'removed') {
        throw new Error(
          `Cannot remove canon worktree: ${directory} (${outcome})`,
        )
      }
    } catch (error) {
      failures.push(error)
    }
  }
  for (let i = 0, { length } = reserved; i < length; i += 1) {
    const directory = reserved[i]!
    try {
      release(directory)
    } catch (error) {
      failures.push(error)
    }
  }
  try {
    await deleteScratch(scratch, { base: os.tmpdir() })
  } catch (error) {
    failures.push(error)
  }
  return failures
}

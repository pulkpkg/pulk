import assert from 'node:assert/strict'
import { test } from 'node:test'

import { runBuildPrim, runBuildPrimCli } from '../../../scripts/build/prim.mts'
import { runCoverAll, runCoverAllCli } from '../../../scripts/cover/all.mts'
import {
  buildLintSteps,
  runLintOrchestrator,
  runLintOrchestratorCli,
} from '../../../scripts/quality/lint.mts'

test('build/prim orchestrator runs steps sequentially and propagates non-zero exit codes', () => {
  const ran: string[] = []
  const ok = runBuildPrim(
    {},
    {
      exec: args => {
        ran.push(args.join(' '))
        return 0
      },
    },
  )
  assert.equal(ok.ok, true)
  assert.equal(ok.exitCode, 0)
  assert.equal(ran.length, 2)

  const fail = runBuildPrim(
    {},
    {
      exec: args => (args[0]?.includes('build-prim') ? 2 : 0),
    },
  )
  assert.equal(fail.ok, false)
  assert.equal(fail.exitCode, 2)
  assert.equal(fail.steps.length, 1)
  assert.equal(runBuildPrimCli(['--dry-run', '--json']), 0)
})

test('cover/all orchestrator runs all 4 coverage steps and stops on failure', () => {
  const ok = runCoverAll({}, { exec: () => 0 })
  assert.equal(ok.ok, true)
  assert.equal(ok.steps.length, 4)

  let count = 0
  const fail = runCoverAll(
    {},
    {
      exec: () => {
        count += 1
        return count === 2 ? 3 : 0
      },
    },
  )
  assert.equal(fail.ok, false)
  assert.equal(fail.exitCode, 3)
  assert.equal(fail.steps.length, 2)
  assert.equal(runCoverAllCli(['--dry-run', '--json']), 0)
})

test('quality/lint orchestrator wires check and --fix modes with structured JSON output', () => {
  assert.deepEqual(
    buildLintSteps(false).map(s => s.args),
    [
      ['scripts/quality/image/optim/run.mts'],
      ['scripts/quality/image/optim/svg.mts'],
      ['scripts/quality/dogfood.mts', '--lint-only'],
    ],
  )
  assert.deepEqual(
    buildLintSteps(true).map(s => s.args),
    [
      ['scripts/quality/image/optim/run.mts', '--fix'],
      ['scripts/quality/image/optim/svg.mts', '--fix'],
      ['scripts/quality/dogfood.mts', '--lint-only', '--fix'],
    ],
  )

  const fail = runLintOrchestrator(
    { fix: true },
    { exec: args => (args[0]?.includes('svg.mts') ? 4 : 0) },
  )
  assert.equal(fail.ok, false)
  assert.equal(fail.exitCode, 4)
  assert.equal(fail.steps.length, 2)
  assert.equal(runLintOrchestratorCli(['--dry-run', '--json']), 0)
})

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'

import ShardReporter from '../../../../../.pulk/scripts/cover/shard/reporter.mts'
import type {
  ShardReporterModule,
  ShardReporterSpecification,
} from '../../../../../.pulk/scripts/cover/shard/reporter.mts'

function makeTempRoot(t: test.TestContext): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-shard-reporter-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function restoreEnv(t: test.TestContext, keys: readonly string[]): void {
  const previous = new Map<string, string | undefined>()
  for (const key of keys) {
    previous.set(key, process.env[key])
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  })
}

function makeSpec(file: string): ShardReporterSpecification {
  return {
    moduleId: file,
    pool: 'forks',
    project: { name: 'unit' },
  }
}

function makeModule(
  file: string,
  state: 'passed' | 'skipped' | 'failed',
  ok: boolean,
): ShardReporterModule {
  return {
    state: () => state,
    ok: () => ok,
    toTestSpecification: () => makeSpec(file),
  }
}

test('ShardReporter validates lane, suite, and output path during onInit', t => {
  restoreEnv(t, [
    'PULK_LANE',
    'PULK_COVER_SHARD_SUITE',
    'PULK_COVER_SHARD_REPORT_DIR',
  ])
  const root = makeTempRoot(t)

  delete process.env['PULK_LANE']
  delete process.env['PULK_COVER_SHARD_SUITE']
  delete process.env['PULK_COVER_SHARD_REPORT_DIR']

  assert.throws(
    () => new ShardReporter().onInit({ config: { root } }),
    /Invalid coverage shard lane or suite\./u,
  )

  assert.throws(
    () =>
      new ShardReporter({ lane: 'fast', suite: 'bad' }).onInit({
        config: { root },
      }),
    /Invalid coverage shard lane or suite\./u,
  )

  assert.throws(
    () =>
      new ShardReporter({ lane: 'fast', suite: 'main' }).onInit({
        config: { root },
      }),
    /Coverage shard reporter output must be inside \.cache\/pulk\./u,
  )

  assert.throws(
    () =>
      new ShardReporter({
        lane: 'fast',
        suite: 'main',
        outputFile: path.join(root, 'outside/report.json'),
      }).onInit({ config: { root } }),
    /Coverage shard reporter output must be inside \.cache\/pulk\./u,
  )
})

test('ShardReporter writes passed report from env config including skipped modules', t => {
  restoreEnv(t, [
    'PULK_LANE',
    'PULK_COVER_SHARD_SUITE',
    'PULK_COVER_SHARD_REPORT_DIR',
  ])
  const root = makeTempRoot(t)

  process.env['PULK_LANE'] = 'fast'
  process.env['PULK_COVER_SHARD_SUITE'] = 'main'
  process.env['PULK_COVER_SHARD_REPORT_DIR'] = '.cache/pulk/shards/1'

  const reporter = new ShardReporter()
  reporter.onInit({ config: { root } })
  reporter.onTestRunStart([
    makeSpec(path.join(root, 'test/a.test.mts')),
    makeSpec(path.join(root, 'test/b.test.mts')),
  ])
  reporter.onTestRunEnd(
    [
      makeModule(path.join(root, 'test/a.test.mts'), 'passed', true),
      makeModule(path.join(root, 'test/b.test.mts'), 'skipped', false),
    ],
    [],
    'passed',
  )

  const reportPath = path.join(root, '.cache/pulk/shards/1/fast-main.json')
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  assert.deepEqual(report, {
    version: 1,
    status: 'passed',
    planned: [
      {
        lane: 'fast',
        suite: 'main',
        project: 'unit',
        pool: 'forks',
        file: 'test/a.test.mts',
      },
      {
        lane: 'fast',
        suite: 'main',
        project: 'unit',
        pool: 'forks',
        file: 'test/b.test.mts',
      },
    ],
    executed: [
      {
        lane: 'fast',
        suite: 'main',
        project: 'unit',
        pool: 'forks',
        file: 'test/a.test.mts',
      },
      {
        lane: 'fast',
        suite: 'main',
        project: 'unit',
        pool: 'forks',
        file: 'test/b.test.mts',
      },
    ],
  })
})

test('ShardReporter marks failed status on errors or failing modules and checks env on identity resolution', t => {
  restoreEnv(t, [
    'PULK_LANE',
    'PULK_COVER_SHARD_SUITE',
    'PULK_COVER_SHARD_REPORT_DIR',
  ])
  const root = makeTempRoot(t)
  const outputFile = path.join(root, '.cache/pulk/custom/out.json')

  const reporter = new ShardReporter({
    lane: 'mid',
    suite: 'isolated',
    outputFile,
  })
  reporter.onInit({ config: { root } })
  reporter.onTestRunStart([makeSpec('test/c.test.mts')])
  reporter.onTestRunEnd(
    [makeModule('test/c.test.mts', 'passed', false)],
    [],
    'passed',
  )
  assert.equal(JSON.parse(readFileSync(outputFile, 'utf8')).status, 'failed')

  reporter.onTestRunEnd(
    [makeModule('test/c.test.mts', 'passed', true)],
    ['boom'],
    'passed',
  )
  assert.equal(JSON.parse(readFileSync(outputFile, 'utf8')).status, 'failed')

  reporter.onTestRunEnd(
    [makeModule('test/c.test.mts', 'passed', true)],
    [],
    'failed',
  )
  assert.equal(JSON.parse(readFileSync(outputFile, 'utf8')).status, 'failed')

  process.env['PULK_LANE'] = 'slow'
  process.env['PULK_COVER_SHARD_SUITE'] = 'main'
  process.env['PULK_COVER_SHARD_REPORT_DIR'] = '.cache/pulk/shards/2'
  const envReporter = new ShardReporter()
  envReporter.onInit({ config: { root } })
  delete process.env['PULK_LANE']
  assert.throws(
    () => envReporter.onTestRunStart([makeSpec('test/d.test.mts')]),
    /Coverage shard reporter needs lane and suite identities\./u,
  )
})

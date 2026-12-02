import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  DEFAULT_CODIFY_FLOOR_PATH,
  checkCodifyFloor,
  measureCodifyFloor,
  runCheckCodifyFloorCli,
} from '../../../../packages/check/codify/check-codify-floor.mts'
import { logReportFailures } from '../../../../packages/check/codify/check-report.mts'
import type { CodeIsLawReport } from '../../../../packages/check/codify/check-report-types.mts'

test('checkCodifyFloor passes when baseline is absent and enforces all 5 metrics when present', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-codify-floor-'))
  try {
    mkdirSync(path.join(root, 'scripts'), { recursive: true })
    mkdirSync(path.join(root, 'data'), { recursive: true })
    mkdirSync(path.join(root, 'skills/demo'), { recursive: true })
    mkdirSync(path.join(root, '.github/workflows'), { recursive: true })

    writeFileSync(
      path.join(root, 'scripts/a.mts'),
      [
        '#!/usr/bin/env node',
        'const meta = {',
        "  describe: 'Demo CLI',",
        "  help: 'Usage: a',",
        "  json: 'native',",
        "  intents: ['run demo'],",
        "  replaces: ['echo demo'],",
        '}',
      ].join('\n'),
    )
    writeFileSync(
      path.join(root, 'skills/demo/SKILL.md'),
      '```bash\necho 1\n```\n',
    )
    writeFileSync(
      path.join(root, '.github/workflows/ci.yml'),
      'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: echo ok\n',
    )

    const noBaseline = checkCodifyFloor(root)
    assert.equal(noBaseline.ok, true)
    assert.equal(noBaseline.present, false)
    assert.equal(noBaseline.metrics.intentsPct, 100)
    assert.equal(noBaseline.metrics.helpPct, 100)
    assert.equal(noBaseline.metrics.replacesCount, 1)
    assert.equal(noBaseline.metrics.skillMultilineBashCount, 0)
    assert.equal(noBaseline.metrics.workflowLongRunCount, 0)

    assert.equal(
      runCheckCodifyFloorCli(['--write-baseline', '--json'], root),
      0,
    )
    assert.equal(runCheckCodifyFloorCli(['--json'], root), 0)

    // Regress all 5 metrics
    writeFileSync(
      path.join(root, 'scripts/b.mts'),
      "#!/usr/bin/env node\nconst meta = { describe: 'No intents or help' }\n",
    )
    writeFileSync(
      path.join(root, 'skills/demo/SKILL.md'),
      '```bash\necho 1\necho 2\necho 3\necho 4\n```\n',
    )
    writeFileSync(
      path.join(root, '.github/workflows/ci.yml'),
      'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - run: |\n          echo 1\n          echo 2\n          echo 3\n          echo 4\n',
    )
    writeFileSync(
      path.join(root, DEFAULT_CODIFY_FLOOR_PATH),
      JSON.stringify({
        schemaVersion: 1,
        minIntentsPct: 100,
        minHelpPct: 100,
        minReplacesCount: 2,
        maxSkillMultilineBashCount: 0,
        maxWorkflowLongRunCount: 0,
      }),
    )

    const regressed = checkCodifyFloor(root)
    assert.equal(regressed.ok, false)
    assert.deepEqual(
      regressed.violations.map(v => v.metric),
      [
        'intentsPct',
        'helpPct',
        'replacesCount',
        'skillMultilineBashCount',
        'workflowLongRunCount',
      ],
    )
    assert.equal(runCheckCodifyFloorCli([], root), 1)

    // Multi-line shell loop (>3 exec lines) in a skill must also count toward skillMultilineBashCount
    writeFileSync(
      path.join(root, 'skills/demo/SKILL.md'),
      '```bash\nfor f in a b; do\n  echo "$f"\n  echo 2\n  echo 3\ndone\n```\n',
    )
    assert.equal(measureCodifyFloor(root).skillMultilineBashCount, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('logReportFailures reports codifyFloor regressions in human-readable output', () => {
  const errors: string[] = []
  const origErr = console.error
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(' '))
  }
  try {
    logReportFailures({
      ok: false,
      catalog: { ok: true, scriptCount: 1, cliCount: 1, undocumentedClis: [] },
      outputs: { ok: true, checked: 0, failures: [], unregistered: [] },
      dataPlacement: { ok: true, misplaced: [] },
      shellHook: { ok: true, checked: 0 },
      codifyFloor: { ok: false, violations: 2 },
    } as unknown as CodeIsLawReport)
  } finally {
    console.error = origErr
  }
  assert.ok(
    errors.some(line => line.includes('FAIL codify-floor: 2 violation(s)')),
  )
})

test('measureCodifyFloor passes on live repository against committed baseline', () => {
  const summary = checkCodifyFloor()
  assert.equal(summary.present, true)
  assert.equal(summary.ok, true, JSON.stringify(summary.violations))
  const live = measureCodifyFloor()
  assert.equal(live.skillMultilineBashCount, 0)
  assert.equal(live.workflowLongRunCount, 0)
  assert.equal(live.brokenScriptImportsCount, 0)
  assert.equal(live.routingAccuracyPct, 100)
  assert.equal(live.mutatesPct, 100)
  assert.equal(live.taskIntentsPct, 100)
  assert.ok(live.operatorRecipesPct >= 50)
  assert.equal(live.shipAndTemplateWorkflowLongRunsCount, 0)
  assert.ok(
    summary.baseline?.maxSkillRawCliCount !== undefined &&
      live.skillRawCliCount <= summary.baseline.maxSkillRawCliCount,
  )
  assert.ok(
    summary.baseline?.maxWorkflowAllowRunCount !== undefined &&
      live.workflowAllowRunCount <= summary.baseline.maxWorkflowAllowRunCount,
  )
  assert.ok(live.recipesCount > 0)
  assert.ok(live.autofixCheckersCount >= 24)
})

test('checkCodifyFloor enforces all extended floor metrics including taskIntentsPct, operatorRecipesPct, workflowAllowRunCount, and broadened skillRawCliCount', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-codify-floor-ext-'))
  try {
    mkdirSync(path.join(root, 'scripts'), { recursive: true })
    mkdirSync(path.join(root, 'data'), { recursive: true })
    mkdirSync(path.join(root, 'skills/demo'), { recursive: true })
    mkdirSync(path.join(root, 'template/base/.github/workflows'), {
      recursive: true,
    })

    writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ scripts: { rawtask: 'echo uncurated' } }),
    )
    writeFileSync(
      path.join(root, 'scripts/a.mts'),
      [
        '#!/usr/bin/env node',
        "import './does-not-exist.mts'",
        'const meta = {',
        "  describe: 'Demo CLI',",
        "  help: 'Usage: a',",
        "  json: 'native',",
        "  intents: ['run demo'],",
        "  replaces: ['echo demo'],",
        '}',
      ].join('\n'),
    )
    writeFileSync(
      path.join(root, 'skills/demo/SKILL.md'),
      '```bash\ncurl https://example.com\ncargo clippy\n```\n',
    )
    writeFileSync(
      path.join(root, 'template/base/.github/workflows/ci.yml'),
      'permissions:\n  contents: read\njobs:\n  a:\n    steps:\n      - name: x\n        # code-is-law: allow-run\n        run: |\n          echo 1\n          echo 2\n          echo 3\n          echo 4\n      - run: |\n          echo 1\n          echo 2\n          echo 3\n          echo 4\n',
    )
    writeFileSync(
      path.join(root, DEFAULT_CODIFY_FLOOR_PATH),
      JSON.stringify({
        schemaVersion: 1,
        minIntentsPct: 100,
        minHelpPct: 100,
        minReplacesCount: 1,
        maxSkillMultilineBashCount: 0,
        maxWorkflowLongRunCount: 0,
        maxBrokenScriptImports: 0,
        minRoutingAccuracyPct: 100,
        minMutatesPct: 100,
        minTaskIntentsPct: 100,
        minOperatorRecipesPct: 50,
        minRecipesCount: 1,
        minAutofixCheckersCount: 999,
        maxShipAndTemplateWorkflowLongRuns: 0,
        maxWorkflowAllowRunCount: 0,
        maxSkillRawCliCount: 0,
      }),
    )

    const summary = checkCodifyFloor(root)
    assert.equal(summary.ok, false)
    assert.equal(summary.metrics.skillRawCliCount, 2)
    assert.equal(summary.metrics.workflowAllowRunCount, 1)
    assert.equal(summary.metrics.taskIntentsPct, 0)
    assert.equal(summary.metrics.operatorRecipesPct, 0)
    assert.deepEqual(
      summary.violations.map(v => v.metric),
      [
        'brokenScriptImportsCount',
        'routingAccuracyPct',
        'mutatesPct',
        'taskIntentsPct',
        'operatorRecipesPct',
        'recipesCount',
        'autofixCheckersCount',
        'shipAndTemplateWorkflowLongRunsCount',
        'workflowAllowRunCount',
        'skillRawCliCount',
      ],
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

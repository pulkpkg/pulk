import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { PULK_REPORTS_DIR } from '../../../../../.pulk/scripts/paths/runtime.mts'
import {
  REPORT_ASSETS_DIR_NAME,
  REPORT_INDEX_NAME,
  SPEND_REPORT_SCRIPT,
  osc8Href,
  osc8Link,
  spendReportPath,
  pulkReportAssetPath,
  pulkReportAssetsDir,
  pulkReportDir,
  pulkReportPath,
  pulkReportsRoot,
} from '../../../../../.pulk/scripts/spend/report/path.mts'

test('constants and pulkReportsRoot return expected layout paths', () => {
  assert.equal(SPEND_REPORT_SCRIPT, 'spend-report')
  assert.equal(REPORT_INDEX_NAME, 'index.html')
  assert.equal(REPORT_ASSETS_DIR_NAME, 'assets')
  assert.equal(pulkReportsRoot(), PULK_REPORTS_DIR)
})

test('report directory, index, and asset path helpers resolve with defaults and custom roots', () => {
  const customRoot = path.join(os.tmpdir(), 'custom-pulk-reports')

  assert.equal(pulkReportDir('demo'), path.join(PULK_REPORTS_DIR, 'demo'))
  assert.equal(
    pulkReportDir('demo', customRoot),
    path.join(customRoot, 'demo'),
  )

  assert.equal(
    pulkReportPath('demo'),
    path.join(PULK_REPORTS_DIR, 'demo', REPORT_INDEX_NAME),
  )
  assert.equal(
    pulkReportPath('demo', customRoot),
    path.join(customRoot, 'demo', REPORT_INDEX_NAME),
  )

  assert.equal(
    pulkReportAssetsDir('demo'),
    path.join(PULK_REPORTS_DIR, 'demo', REPORT_ASSETS_DIR_NAME),
  )
  assert.equal(
    pulkReportAssetsDir('demo', customRoot),
    path.join(customRoot, 'demo', REPORT_ASSETS_DIR_NAME),
  )

  assert.equal(
    pulkReportAssetPath('demo', 'data.json'),
    path.join(PULK_REPORTS_DIR, 'demo', REPORT_ASSETS_DIR_NAME, 'data.json'),
  )
  assert.equal(
    pulkReportAssetPath('demo', 'data.json', customRoot),
    path.join(customRoot, 'demo', REPORT_ASSETS_DIR_NAME, 'data.json'),
  )

  assert.equal(
    spendReportPath(),
    path.join(PULK_REPORTS_DIR, SPEND_REPORT_SCRIPT, REPORT_INDEX_NAME),
  )
  assert.equal(
    spendReportPath(customRoot),
    path.join(customRoot, SPEND_REPORT_SCRIPT, REPORT_INDEX_NAME),
  )
})

test('pulkReportAssetPath rejects empty, nested, or parent-segment names', () => {
  const customRoot = path.join(os.tmpdir(), 'custom-pulk-reports')
  for (const invalid of [
    '',
    'nested/data.json',
    '/abs.json',
    '..',
    '../escape.json',
  ]) {
    assert.throws(
      () => pulkReportAssetPath('demo', invalid, customRoot),
      /Invalid report asset name/,
    )
  }
})

test('osc8Href and osc8Link wrap URLs and targets in OSC 8 hyperlink sequences', () => {
  assert.equal(
    osc8Href('https://example.test/report', 'Report'),
    '\u001B]8;;https://example.test/report\u0007Report\u001B]8;;\u0007',
  )

  const inRoot = pulkReportPath('spend-report')
  const inRootLink = osc8Link(inRoot, 'Spend')
  assert.match(
    inRootLink,
    /^\u001B\]8;;https:\/\/pulk-reports\.localhost(?::\d+)?\/spend-report\/index\.html\u0007Spend\u001B\]8;;\u0007$/,
  )

  const outsideTarget = path.join(os.tmpdir(), 'outside-report.html')
  const expectedFileHref = pathToFileURL(outsideTarget).href
  assert.equal(
    osc8Link(outsideTarget, 'Outside'),
    `\u001B]8;;${expectedFileHref}\u0007Outside\u001B]8;;\u0007`,
  )
})

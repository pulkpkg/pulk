import assert from 'node:assert/strict'
import test from 'node:test'

import {
  PULK_CANONICAL_END_SENTINEL,
  PULK_CANONICAL_SPLICE_FILES,
  hasPulkCanonicalEndSentinel,
  isPulkCanonicalSpliceFile,
  splicePulkCanonicalContent,
} from '../../../../.pulk/scripts/fs/pulk-canonical-splice.mts'

test('PULK_CANONICAL_END_SENTINEL and PULK_CANONICAL_SPLICE_FILES expose expected constants', () => {
  assert.equal(
    PULK_CANONICAL_END_SENTINEL,
    ['#pulk', 'canonical', 'end'].join('-'),
  )
  assert.deepEqual(PULK_CANONICAL_SPLICE_FILES, [
    '.config/oxlintrc.json',
    '.config/.prettierignore',
    '.npmrc',
  ])
})

test('isPulkCanonicalSpliceFile gates designated repo-relative paths across separators', () => {
  for (const relPath of PULK_CANONICAL_SPLICE_FILES) {
    assert.equal(isPulkCanonicalSpliceFile(relPath), true)
  }
  assert.equal(isPulkCanonicalSpliceFile('.config\\oxlintrc.json'), true)
  assert.equal(isPulkCanonicalSpliceFile('.config\\.prettierignore'), true)
  assert.equal(isPulkCanonicalSpliceFile('./.npmrc'), true)

  assert.equal(isPulkCanonicalSpliceFile('.config/other.json'), false)
  assert.equal(isPulkCanonicalSpliceFile('package.json'), false)
  assert.equal(isPulkCanonicalSpliceFile(''), false)
})

test('hasPulkCanonicalEndSentinel checks for the end sentinel token', () => {
  assert.equal(
    hasPulkCanonicalEndSentinel(
      `# header\n# ${PULK_CANONICAL_END_SENTINEL}\n`,
    ),
    true,
  )
  assert.equal(
    hasPulkCanonicalEndSentinel(`["${PULK_CANONICAL_END_SENTINEL}"]`),
    true,
  )
  assert.equal(hasPulkCanonicalEndSentinel('# no sentinel here\n'), false)
  assert.equal(hasPulkCanonicalEndSentinel('#pulk-canonical'), false)
  assert.equal(hasPulkCanonicalEndSentinel(''), false)
})

test('splicePulkCanonicalContent falls back to whole source when either side lacks sentinel', () => {
  const withSentinel = `head\n# ${PULK_CANONICAL_END_SENTINEL}\ntail\n`
  const withoutSentinel = 'plain content without marker\n'

  assert.equal(
    splicePulkCanonicalContent(withoutSentinel, withSentinel),
    withoutSentinel,
  )
  assert.equal(
    splicePulkCanonicalContent(withSentinel, withoutSentinel),
    withSentinel,
  )
  assert.equal(
    splicePulkCanonicalContent(withoutSentinel, withoutSentinel),
    withoutSentinel,
  )
})

test('splicePulkCanonicalContent preserves target tail byte-for-byte after end sentinel', () => {
  const source = `# v2 head\n# ${PULK_CANONICAL_END_SENTINEL}\n# source default\n`
  const target = `# v1 head\n# ${PULK_CANONICAL_END_SENTINEL}\n# local override\nfoo=bar\n`

  assert.equal(
    splicePulkCanonicalContent(source, target),
    `# v2 head\n# ${PULK_CANONICAL_END_SENTINEL}\n# local override\nfoo=bar\n`,
  )

  const emptyTargetTail = `# v1 head\n# ${PULK_CANONICAL_END_SENTINEL}`
  assert.equal(
    splicePulkCanonicalContent(source, emptyTargetTail),
    `# v2 head\n# ${PULK_CANONICAL_END_SENTINEL}`,
  )
})

test('splicePulkCanonicalContent includes closing quote in JSON sentinel boundary and splits on first sentinel', () => {
  const source = `{"ignorePatterns":["a","${PULK_CANONICAL_END_SENTINEL}","${PULK_CANONICAL_END_SENTINEL}"]}`
  const target = `{"ignorePatterns":["old","${PULK_CANONICAL_END_SENTINEL}","local/*","${PULK_CANONICAL_END_SENTINEL}"]}`

  assert.equal(
    splicePulkCanonicalContent(source, target),
    `{"ignorePatterns":["a","${PULK_CANONICAL_END_SENTINEL}","local/*","${PULK_CANONICAL_END_SENTINEL}"]}`,
  )
})

test('splicePulkCanonicalContent grafts source repo seed onto unseeded target tail', () => {
  const jsonSource = `{"ignorePatterns":["a","${PULK_CANONICAL_END_SENTINEL}","<repo>","</repo>"]}`
  const jsonTarget = `{"ignorePatterns":["old","${PULK_CANONICAL_END_SENTINEL}","dist/**"]}`

  assert.equal(
    splicePulkCanonicalContent(jsonSource, jsonTarget),
    `{"ignorePatterns":["a","${PULK_CANONICAL_END_SENTINEL}","<repo>","</repo>","dist/**"]}`,
  )

  const lineSource = `registry=https://example.test/\n# ${PULK_CANONICAL_END_SENTINEL}\n# <repo>\n# </repo>\n`
  const lineTarget = `registry=https://old.test/\n# ${PULK_CANONICAL_END_SENTINEL}\n@scope:registry=https://local.test/\n`

  assert.equal(
    splicePulkCanonicalContent(lineSource, lineTarget),
    `registry=https://example.test/\n# ${PULK_CANONICAL_END_SENTINEL}\n# <repo>\n# </repo>\n@scope:registry=https://local.test/\n`,
  )
})

test('splicePulkCanonicalContent leaves target tail untouched when it already has a repo region', () => {
  const source = `head-new\n# ${PULK_CANONICAL_END_SENTINEL}\n# <repo>\n# </repo>\n`
  const target = `head-old\n# ${PULK_CANONICAL_END_SENTINEL}\n# <repo>\ncustom=1\n# </repo>\n`

  assert.equal(
    splicePulkCanonicalContent(source, target),
    `head-new\n# ${PULK_CANONICAL_END_SENTINEL}\n# <repo>\ncustom=1\n# </repo>\n`,
  )
})

test('splicePulkCanonicalContent yields empty seed when source tail has <repo> without </repo>', () => {
  const source = `head-new\n# ${PULK_CANONICAL_END_SENTINEL}\n# <repo>\n# unclosed\n`
  const target = `head-old\n# ${PULK_CANONICAL_END_SENTINEL}\nlocal=1\n`

  assert.equal(
    splicePulkCanonicalContent(source, target),
    `head-new\n# ${PULK_CANONICAL_END_SENTINEL}\nlocal=1\n`,
  )
})

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  repoBeginMarker,
  repoEndMarker,
} from '../../../../packages/ai/catalog/hooks/pulk/shared/pulk/markers.mts'
import { splicePulkOwnedCutouts } from '../../../../.pulk/scripts/fs/hybrid-cutouts.mts'

test('splicePulkOwnedCutouts replaces pulk region and preserves repo region and unlabelled lines', () => {
  const target = [
    '# <pulk>',
    'old pulk line',
    '# </pulk>',
    repoBeginMarker('hash'),
    'repo line 1',
    repoEndMarker('hash'),
    'trailing custom line',
  ].join('\n')

  const canonical = [
    '# <pulk>',
    '',
    'new pulk line 1',
    'new pulk line 2',
    '',
    '# </pulk>',
  ].join('\n')

  assert.equal(
    splicePulkOwnedCutouts(target, canonical),
    [
      'new pulk line 1',
      'new pulk line 2',
      repoBeginMarker('hash'),
      'repo line 1',
      'trailing custom line',
      repoEndMarker('hash'),
      '',
    ].join('\n'),
  )
})

test('splicePulkOwnedCutouts extracts repo regions when target has no pulk regions', () => {
  const target = [
    'ignored header',
    repoBeginMarker('hash'),
    '',
    'kept repo body',
    '  ',
    repoEndMarker('hash'),
    'ignored footer',
  ].join('\r\n')

  const canonical = [
    'canonical header',
    repoBeginMarker('hash'),
    'placeholder',
    repoEndMarker('hash'),
    'canonical footer',
  ].join('\r\n')

  assert.equal(
    splicePulkOwnedCutouts(target, canonical),
    [
      'canonical header',
      'canonical footer',
      repoBeginMarker('hash'),
      'kept repo body',
      repoEndMarker('hash'),
      '',
    ].join('\n'),
  )
})

test('splicePulkOwnedCutouts treats bare target and bare canonical as repo and pulk bodies', () => {
  const target = '\n  \nplain target line\n\n'
  const canonical = '\n  \nplain canonical line\n  \n'

  assert.equal(
    splicePulkOwnedCutouts(target, canonical),
    [
      'plain canonical line',
      repoBeginMarker('hash'),
      'plain target line',
      repoEndMarker('hash'),
      '',
    ].join('\n'),
  )
})

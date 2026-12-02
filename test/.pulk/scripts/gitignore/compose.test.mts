import assert from 'node:assert/strict'
import test from 'node:test'

import {
  composeGitignore,
  parseGitignoreSections,
} from '../../../../.pulk/scripts/gitignore/compose.mts'

test('parseGitignoreSections defaults unmarked lines to repo when no markers or when pulk region exists', () => {
  const plain = parseGitignoreSections('\n  \nnode_modules/\n\ndist/\n  \n')
  assert.deepEqual(plain, {
    __proto__: null,
    pulk: [],
    pulkAllowlist: [],
    pack: [],
    repo: ['node_modules/', '', 'dist/'],
    denyByDefault: false,
  })

  const legacy = parseGitignoreSections(
    [
      '# <pulk-canonical>',
      '.pulk-cache/',
      '# </pulk-canonical>',
      'coverage/',
      '# <pulk-pack>',
      '.pulk/pack/*',
      '# </pulk-pack>',
      '# <pulk-allowlist>',
      '!.pulk/keep/',
      '# </pulk-allowlist>',
    ].join('\r\n'),
  )
  assert.deepEqual(legacy, {
    __proto__: null,
    pulk: ['.pulk-cache/'],
    pulkAllowlist: ['!.pulk/keep/'],
    pack: ['.pulk/pack/*'],
    repo: ['coverage/'],
    denyByDefault: false,
  })
})

test('parseGitignoreSections defaults unmarked lines to pulk for repo-cutout hybrids and supports unmarkedOwner override', () => {
  const hybrid = parseGitignoreSections(
    [
      '*',
      '!*/',
      '.tmp/',
      '# <repo-canonical>',
      'build/',
      '!*/',
      '# </repo-canonical>',
    ].join('\n'),
  )
  assert.deepEqual(hybrid, {
    __proto__: null,
    pulk: ['.tmp/'],
    pulkAllowlist: [],
    pack: [],
    repo: ['build/'],
    denyByDefault: true,
  })

  const overridden = parseGitignoreSections(
    ['# <repo>', 'build/', '# </repo>', 'custom/'].join('\n'),
    { unmarkedOwner: 'repo' },
  )
  assert.deepEqual(overridden, {
    __proto__: null,
    pulk: [],
    pulkAllowlist: [],
    pack: [],
    repo: ['build/', 'custom/'],
    denyByDefault: false,
  })
})

test('parseGitignoreSections allows nested pulk-allowlist and pulk-pack inside pulk', () => {
  const parsed = parseGitignoreSections(
    [
      '# <pulk>',
      '*',
      '!*/',
      '# <pulk-pack>',
      '/pkg/pulk/*',
      '# </pulk-pack>',
      '# <pulk-allowlist>',
      '!/pkg/',
      '# </pulk-allowlist>',
      '.pulk/tmp/',
      '# </pulk>',
    ].join('\n'),
  )
  assert.deepEqual(parsed, {
    __proto__: null,
    pulk: ['.pulk/tmp/'],
    pulkAllowlist: ['!/pkg/'],
    pack: ['/pkg/pulk/*'],
    repo: [],
    denyByDefault: true,
  })
})

test('parseGitignoreSections rejects unmatched, nested, and unclosed ownership markers', () => {
  assert.throws(
    () => parseGitignoreSections('# </repo>'),
    /unmatched ownership marker/,
  )
  assert.throws(
    () => parseGitignoreSections('# <pulk>\n# </repo>'),
    /unmatched ownership marker/,
  )
  assert.throws(
    () => parseGitignoreSections('# <repo>\n# <pulk>\n# </pulk>\n# </repo>'),
    /nested ownership region/,
  )
  assert.throws(
    () =>
      parseGitignoreSections(
        '# <repo>\n# <pulk-pack>\n# </pulk-pack>\n# </repo>',
      ),
    /nested ownership region/,
  )
  assert.throws(
    () =>
      parseGitignoreSections(
        '# <pulk-pack>\n# <pulk-allowlist>\n# </pulk-allowlist>\n# </pulk-pack>',
      ),
    /nested ownership region/,
  )
  assert.throws(
    () => parseGitignoreSections('# <pulk>\n.tmp/'),
    /unclosed ownership region/,
  )
})

test('composeGitignore preserves target sections when optional overrides are omitted', () => {
  const target = [
    '*',
    '!*/',
    '.pulk/logs/',
    '# <pulk-pack>',
    '/packages/a/pulk/*',
    '# </pulk-pack>',
    '# <repo>',
    'dist/',
    '# </repo>',
    '# <pulk-allowlist>',
    '!/packages/',
    '!/packages/a/',
    '!/packages/a/pulk/',
    '!/packages/a/pulk/README.md',
    '!/unrelated/',
    '!/packages/',
    '# </pulk-allowlist>',
    '',
  ].join('\n')

  const result = composeGitignore({ target })
  assert.equal(
    result,
    [
      '*',
      '!*/',
      '.pulk/logs/',
      '# <pulk-pack>',
      '/packages/a/pulk/*',
      '# </pulk-pack>',
      '# <repo>',
      'dist/',
      '# </repo>',
      '# <pulk-allowlist>',
      '!/packages/',
      '!/packages/a/',
      '!/packages/a/pulk/',
      '/packages/a/pulk/*',
      '!/packages/a/pulk/README.md',
      '!/unrelated/',
      '# </pulk-allowlist>',
      '',
    ].join('\n'),
  )
})

test('composeGitignore applies block overrides, pack directory closures, and denyByDefault precedence', () => {
  const fromEmptyTarget = composeGitignore({
    target: '   \n  ',
    pulkBlock: '*\n!*/\n.pulk/cache/\n',
    repoBlock: '\ncoverage/\n',
    packBlock: [
      '# <pulk-pack>',
      '# comment',
      '',
      '!not-a-root',
      'glob?.txt',
      'bracket[a].txt',
      '/sub/dir/pulk/extra/',
      'other/',
      '# </pulk-pack>',
    ].join('\n'),
    pulkAllowlist: [
      '# <pulk-allowlist>',
      '!/sub/dir/pulk/',
      '/sub/dir/pulk/*',
      '!/sub/dir/pulk/nested/',
      '!/other/',
      '# </pulk-allowlist>',
    ].join('\n'),
  })

  assert.equal(
    fromEmptyTarget,
    [
      '*',
      '!*/',
      '.pulk/cache/',
      '# <pulk-pack>',
      '# comment',
      '',
      '!not-a-root',
      'glob?.txt',
      'bracket[a].txt',
      '/sub/dir/pulk/extra/',
      'other/',
      '# </pulk-pack>',
      '# <repo>',
      'coverage/',
      '# </repo>',
      '# <pulk-allowlist>',
      '!/sub/dir/pulk/',
      '/sub/dir/pulk/*',
      '!/sub/dir/pulk/nested/',
      '/sub/dir/pulk/nested/*',
      '!/other/',
      '/other/*',
      '# </pulk-allowlist>',
      '',
    ].join('\n'),
  )

  const keepTargetDenyFalse = composeGitignore({
    target: '# <repo>\ndist/\n# </repo>\n',
    pulkBlock: '*\n.pulk/cache/\n',
  })
  assert.equal(
    keepTargetDenyFalse,
    ['.pulk/cache/', '# <repo>', 'dist/', '# </repo>', ''].join('\n'),
  )

  const explicitDenyOverride = composeGitignore({
    target: '*\n!*/\n# <repo>\ndist/\n# </repo>\n',
    pulkBlock: '.pulk/cache/',
    denyByDefault: false,
  })
  assert.equal(
    explicitDenyOverride,
    ['.pulk/cache/', '# <repo>', 'dist/', '# </repo>', ''].join('\n'),
  )

  const emptyTargetWithoutPulkDeny = composeGitignore({
    target: '',
  })
  assert.equal(
    emptyTargetWithoutPulkDeny,
    ['# <repo>', '# </repo>', ''].join('\n'),
  )
})

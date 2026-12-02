import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  contentWords,
  findRedundantBullets,
  longestSharedRun,
  parseClaudeMdBullets,
  POINTER_BULLET_BYTES,
  RESTATED_CLAUSE_WORDS,
  SHARED_PHRASE_WORDS,
  VOCABULARY_COVERAGE,
  vocabularyCoverage,
} from '../../../../.pulk/scripts/lib/claude-md-redundancy.mts'

describe('lib/claude-md-redundancy', () => {
  describe('contentWords', () => {
    it('normalizes markdown, strips link targets, and filters short/stop words', () => {
      const md =
        '- **Rule**: Never commit `foo_bar` when [topic](docs/pulk/agents.md/topic.md) already explains every detail about caching!'
      assert.deepEqual(contentWords(md), [
        'rule',
        'commit',
        'topic',
        'already',
        'explains',
        'detail',
        'caching',
      ])
    })
  })

  describe('longestSharedRun', () => {
    it('measures the longest contiguous shared run in order', () => {
      assert.equal(longestSharedRun([], ['alpha']), 0)
      assert.equal(longestSharedRun(['alpha'], []), 0)
      assert.equal(longestSharedRun(['alpha', 'beta'], ['gamma', 'delta']), 0)

      assert.equal(
        longestSharedRun(
          ['alpha', 'beta', 'gamma', 'delta', 'epsilon'],
          ['alpha', 'beta', 'skip', 'alpha', 'beta', 'gamma', 'delta'],
        ),
        4,
      )

      assert.equal(
        longestSharedRun(
          ['alpha', 'beta', 'gamma', 'delta', 'epsilon'],
          ['alpha', 'beta', 'gamma', 'skip', 'delta', 'epsilon'],
        ),
        3,
      )
    })
  })

  describe('vocabularyCoverage', () => {
    it('computes distinct bullet word coverage in the doc', () => {
      assert.equal(vocabularyCoverage([], ['alpha']), 0)
      assert.equal(
        vocabularyCoverage(['alpha', 'alpha', 'beta'], ['alpha', 'gamma']),
        0.5,
      )
      assert.equal(
        vocabularyCoverage(['alpha', 'beta'], ['beta', 'alpha', 'extra']),
        1,
      )
    })
  })

  describe('parseClaudeMdBullets', () => {
    it('extracts top-level bullets linking docs/*.md across CRLF and LF lines', () => {
      const md = [
        '# Heading',
        '- Bullet without a doc link',
        '  - Indented bullet [doc](docs/pulk/agents.md/nested.md)',
        '- First rule [a](docs/pulk/agents.md/first.md) and [b](docs/repo/agents.md/second.md)',
        '- External link [site](https://example.com/guide.md)',
        '- Second rule [c](docs/pulk/agents.md/third.md)',
      ].join('\r\n')

      assert.deepEqual(parseClaudeMdBullets(md), [
        {
          docs: [
            'docs/pulk/agents.md/first.md',
            'docs/repo/agents.md/second.md',
          ],
          line: 4,
          text: '- First rule [a](docs/pulk/agents.md/first.md) and [b](docs/repo/agents.md/second.md)',
        },
        {
          docs: ['docs/pulk/agents.md/third.md'],
          line: 6,
          text: '- Second rule [c](docs/pulk/agents.md/third.md)',
        },
      ])
    })
  })

  describe('findRedundantBullets', () => {
    it('detects shared-phrase and restated-clause candidates while skipping short or non-redundant bullets', () => {
      assert.equal(SHARED_PHRASE_WORDS, 8)
      assert.equal(RESTATED_CLAUSE_WORDS, 6)
      assert.equal(POINTER_BULLET_BYTES, 100)
      assert.equal(VOCABULARY_COVERAGE, 0.9)

      const shortBullet =
        '- Short pointer bullet [alpha](docs/pulk/agents.md/shared.md)'
      assert.ok(Buffer.byteLength(shortBullet, 'utf8') < POINTER_BULLET_BYTES)

      const sharedPhraseBullet =
        '- Always verify manifest checksums before extracting archived toolchains inside isolated worker sandboxes [shared](docs/pulk/agents.md/missing.md) [ok](docs/pulk/agents.md/shared.md)'

      const restatedClauseBullet =
        '- Never bypass certificate validation checks when building automated release [ok](docs/pulk/agents.md/restated.md)'

      const lowCoverageBullet =
        '- Never bypass certificate validation checks when building automated release plus unmatched extras apples oranges bananas [low](docs/pulk/agents.md/restated.md)'

      const shortRunBullet =
        '- Always verify checksums before validate certificates uploads release [short](docs/pulk/agents.md/shortrun.md)'

      const claudeMd = [
        shortBullet,
        sharedPhraseBullet,
        restatedClauseBullet,
        lowCoverageBullet,
        shortRunBullet,
      ].join('\n')

      const docs: Record<string, string> = {
        'docs/pulk/agents.md/shared.md':
          'Always verify manifest checksums before extracting archived toolchains inside isolated worker sandboxes.',
        'docs/pulk/agents.md/restated.md':
          'Guidance: bypass certificate validation checks when building automated release carefully.',
        'docs/pulk/agents.md/shortrun.md':
          'Always verify checksums. Unrelated sentence. Validate certificates uploads release.',
      }

      const candidates = findRedundantBullets(claudeMd, rel => docs[rel])
      assert.deepEqual(candidates, [
        {
          bulletBytes: Buffer.byteLength(sharedPhraseBullet, 'utf8'),
          doc: 'docs/pulk/agents.md/shared.md',
          line: 2,
          signal: 'shared-phrase',
          text: sharedPhraseBullet,
        },
        {
          bulletBytes: Buffer.byteLength(restatedClauseBullet, 'utf8'),
          doc: 'docs/pulk/agents.md/restated.md',
          line: 3,
          signal: 'restated-clause',
          text: restatedClauseBullet,
        },
      ])
    })
  })
})

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import rule from '../../../../../../.config/oxlint-plugin/pulk/no-truncated-lint-disable-reason/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('no-truncated-lint-disable-reason', () => {
  it('flags disable directive reasons ending on a dangling function word', () => {
    new RuleTester().run('no-truncated-lint-disable-reason', rule, {
      valid: [
        {
          code: '// oxlint-disable-next-line pulk/prefer-async-spawn -- hooks+runner\nexecSync("a")\n',
        },
        {
          code: '/**\n * Example: // oxlint-disable-next-line pulk/x -- cut at a\n */\nexport const x = 1\n',
        },
      ],
      invalid: [
        {
          code: '// oxlint-disable-next-line pulk/prefer-async-spawn -- sequential by design: a\nexecSync("a")\n',
          errors: [{ messageId: 'truncatedReason' }],
        },
        {
          code: '// eslint-disable-next-line no-console -- hook + runner need\nconsole.log(1)\n',
          errors: [{ messageId: 'truncatedReason' }],
        },
      ],
    })
  })

  it('returns early on empty source text', () => {
    const reports: unknown[] = []
    const listener = rule.create({
      sourceCode: { getText: () => '' },
      report(arg: unknown) {
        reports.push(arg)
      },
    } as never)
    listener.Program?.({ type: 'Program' } as never)
    assert.equal(reports.length, 0)
  })
})

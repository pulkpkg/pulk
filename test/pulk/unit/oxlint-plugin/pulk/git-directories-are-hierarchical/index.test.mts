import { describe, it } from 'node:test'

import rule from '../../../../../../.config/oxlint-plugin/pulk/git-directories-are-hierarchical/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('git-directories-are-hierarchical', () => {
  it('flags hyphenated git module directories and git/admin paths', () => {
    new RuleTester().run('git-directories-are-hierarchical', rule, {
      valid: [
        {
          code: 'export const ok = true\n',
          filename: 'scripts/pulk/git/branch/list.mts',
        },
        {
          code: 'export const ok = true\n',
          filename: 'scripts/pulk/github/admin/push.mts',
        },
        {
          code: 'export const ok = true\n',
          filename: 'scripts/pulk/other-dir/file.mts',
        },
        {
          code: 'export const ok = true\n',
          filename:
            '.config/oxlint-plugin/pulk/scripts/pulk/git/branch-list/index.mts',
        },
      ],
      invalid: [
        {
          code: 'export const bad = true\n',
          filename: 'scripts/pulk/git/branch-list/index.mts',
          errors: [{ messageId: 'gitDirectoryIsHyphenated' }],
        },
        {
          code: 'export const bad = true\n',
          filename: 'scripts/pulk/git/admin/push.mts',
          errors: [{ messageId: 'gitAdminIsGitHubOwned' }],
        },
      ],
    })
  })
})

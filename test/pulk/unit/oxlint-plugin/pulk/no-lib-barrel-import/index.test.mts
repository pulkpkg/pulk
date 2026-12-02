import { describe, it } from 'node:test'

import rule from '../../../../../../.config/oxlint-plugin/pulk/no-lib-barrel-import/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('no-lib-barrel-import', () => {
  it('flags directory-level barrel imports of Pulk modules and SDK subpaths', () => {
    new RuleTester().run('no-lib-barrel-import', rule, {
      valid: [
        { code: "import { run } from './scripts/pulk/git/push.mts'\n" },
        { code: "import { Client } from '@pulk/sdk'\n" },
        { code: "import { stub } from '@pulk/sdk/testing'\n" },
        { code: "import { sub } from '@pulk/sdk/client/sub'\n" },
        { code: 'export const localValue = 1\n' },
        { code: "export { run } from './scripts/pulk/git/push.mts'\n" },
      ],
      invalid: [
        {
          code: "import { push } from './scripts/pulk/git'\n",
          errors: [{ messageId: 'barrelImport' }],
        },
        {
          code: "export * from '@pulk/sdk/client'\n",
          errors: [{ messageId: 'barrelImport' }],
        },
        {
          code: "export { push } from './scripts/pulk/git'\n",
          errors: [{ messageId: 'barrelImport' }],
        },
      ],
    })
  })
})

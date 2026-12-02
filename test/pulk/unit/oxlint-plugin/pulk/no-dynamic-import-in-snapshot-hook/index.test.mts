import { describe, it } from 'node:test'

import rule from '../../../../../../.config/oxlint-plugin/pulk/no-dynamic-import-in-snapshot-hook/index.mts'
import { RuleTester } from '../../shared/rule-tester.mts'

describe('no-dynamic-import-in-snapshot-hook', () => {
  it('flags dynamic import() in .claude/hooks/ unless excluded or bypassed', () => {
    new RuleTester().run('no-dynamic-import-in-snapshot-hook', rule, {
      valid: [
        {
          code: "export async function load() { return import('node:fs') }\n",
          filename: 'scripts/other.mts',
        },
        {
          code: "/* @dispatch-snapshot-exclude */\nexport async function load() { return import('pkg') }\n",
          filename: '.claude/hooks/pulk/sample/index.mts',
        },
        {
          code: "// oxlint-disable-next-line pulk/no-dynamic-import-in-snapshot-hook -- intentional\nexport async function load() { return import('node:fs') }\n",
          filename: '.claude/hooks/pulk/sample/index.mts',
        },
        {
          code: "export async function load() { return import('node:fs') }\n",
          filename: '.config/oxlint-plugin/pulk/sample/index.mts',
        },
      ],
      invalid: [
        {
          code: "export async function load() { return import('node:fs') }\n",
          filename: '.claude/hooks/pulk/sample/index.mts',
          errors: [{ messageId: 'dynamicImportInSnapshotHook' }],
        },
      ],
    })
  })
})

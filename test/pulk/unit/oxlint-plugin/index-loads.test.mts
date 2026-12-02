import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'node:test'

import plugin from '../../../../.config/oxlint-plugin/index.mts'
import { assertPluginLoads } from '../../../../.pulk/scripts/lib/oxlint-plugin-loads.mts'

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../..')

describe('oxlint-plugin end-to-end loading', () => {
  it('loads the full pulk oxlint plugin with regjsparser and registers every rule directory', async () => {
    assert.equal(plugin.meta.name, 'pulk')
    const result = await assertPluginLoads(REPO_ROOT)
    assert.equal(result.status, 'ok', result.error)
    assert.ok(result.registered > 100)
    assert.equal(result.registered, result.expected)
    assert.ok('no-dynamic-codegen' in plugin.rules)
    assert.ok('require-regex-comment' in plugin.rules)
  })
})

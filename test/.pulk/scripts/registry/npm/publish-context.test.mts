import assert from 'node:assert/strict'
import test from 'node:test'

import { resolveNpmPublishContext } from '../../../../../.pulk/scripts/registry/npm/publish-context.mts'

test('resolveNpmPublishContext strips scope and platform-binary suffixes', () => {
  assert.deepEqual(
    resolveNpmPublishContext({
      versionSource: { name: '@pulk/cli.rs.node-darwin-arm64' },
    }),
    {
      packageName: '@pulk/cli.rs.node-darwin-arm64',
      taskName: 'Cli publish',
    },
  )

  assert.deepEqual(
    resolveNpmPublishContext({
      versionSource: { name: '@scope/tool.exe' },
    }),
    {
      packageName: '@scope/tool.exe',
      taskName: 'Tool publish',
    },
  )

  assert.deepEqual(
    resolveNpmPublishContext({
      versionSource: { name: 'my-pkg.go.wasm.v1' },
    }),
    {
      packageName: 'my-pkg.go.wasm.v1',
      taskName: 'My-pkg publish',
    },
  )
})

test('resolveNpmPublishContext capitalizes unscoped package names', () => {
  assert.deepEqual(
    resolveNpmPublishContext({
      versionSource: { name: 'pulk' },
    }),
    {
      packageName: 'pulk',
      taskName: 'Pulk publish',
    },
  )

  assert.deepEqual(
    resolveNpmPublishContext({
      versionSource: { name: '' },
    }),
    {
      packageName: '',
      taskName: ' publish',
    },
  )
})

import { describe, expect, it } from 'vitest'

import { expandNapiFamilyForTargets } from '../../../../../../../../.pulk/scripts/registry/npm/napi-family.mts'

const NAPI_TARGETS_DEFAULT = [
  'darwin-arm64',
  'darwin-x64',
  'linux-arm64-gnu',
  'linux-x64-gnu',
  'win32-x64-msvc',
]

describe('expandNapiFamily', () => {
  it('expands a scoped meta-selector into the meta + 5 pulk-default platform packages', () => {
    const family = expandNapiFamilyForTargets(
      '@example/pulk-jar',
      NAPI_TARGETS_DEFAULT,
    )
    expect(family).toEqual([
      '@example/pulk-jar',
      '@example/pulk-jar.node-darwin-arm64',
      '@example/pulk-jar.node-darwin-x64',
      '@example/pulk-jar.node-linux-arm64-gnu',
      '@example/pulk-jar.node-linux-x64-gnu',
      '@example/pulk-jar.node-win32-x64-msvc',
    ])
  })

  it('expands an unscoped meta-selector the same way', () => {
    const family = expandNapiFamilyForTargets('pulk-native', NAPI_TARGETS_DEFAULT)
    expect(family?.[0]).toBe('pulk-native')
    expect(family).toHaveLength(6)
    expect(
      family?.every((n, i) => i === 0 || n.startsWith('pulk-native.node-')),
    ).toBe(true)
  })

  it('refuses a name that already carries a .node platform token', () => {
    expect(
      expandNapiFamilyForTargets(
        '@example/pulk-jar.node-darwin-arm64',
        NAPI_TARGETS_DEFAULT,
      ),
    ).toBe(undefined)
  })

  it('refuses .exe and .wasm implementation names', () => {
    expect(
      expandNapiFamilyForTargets(
        '@example/cli.exe.darwin-arm64',
        NAPI_TARGETS_DEFAULT,
      ),
    ).toBe(undefined)
    expect(
      expandNapiFamilyForTargets(
        '@pulk-ai/acorn.wasm',
        NAPI_TARGETS_DEFAULT,
      ),
    ).toBe(undefined)
  })

  it('allows dots that are part of the base name rather than a target token', () => {
    const family = expandNapiFamilyForTargets(
      '@example/node.js-helper',
      NAPI_TARGETS_DEFAULT,
    )
    expect(family?.[0]).toBe('@example/node.js-helper')
    expect(family).toHaveLength(6)
  })
})

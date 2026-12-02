import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  buildAttestationSubject,
  buildBinaryPathInTail,
  buildTailPackageName,
  EMPTY_ALLOWLIST,
  findAllowlistEntry,
} from '../../../../.pulk/scripts/util/source-allowlist.mts'

import type { SourceAllowlistEntry } from '../../../../.pulk/scripts/util/source-allowlist.mts'

function createEntry(
  overrides: Partial<SourceAllowlistEntry> = {},
): SourceAllowlistEntry {
  return {
    attestationSubject: buildAttestationSubject({
      sourceRepo: 'example-org/pulk-tui',
      tagGlob: 'pulk-tui-yoga-*',
      workflowPath: '.github/workflows/build.yml',
    }),
    binaryName: 'yoga',
    familyId: 'pulk-tui-yoga',
    kind: 'napi',
    namePrefix: 'pulk-tui-yoga-',
    sourceRepo: 'example-org/pulk-tui',
    tagPattern: /^pulk-tui-yoga-\d+\.\d+\.\d+(-\S+)?$/,
    targetScope: '@pulk-addon',
    triplets: ['darwin-arm64', 'linux-x64', 'win32-x64'],
    workflowPath: '.github/workflows/build.yml',
    ...overrides,
  }
}

describe('source-allowlist', () => {
  it('exports EMPTY_ALLOWLIST as an empty array', () => {
    assert.deepEqual(EMPTY_ALLOWLIST, [])
    assert.equal(EMPTY_ALLOWLIST.length, 0)
  })

  it('builds canonical attestation subject strings', () => {
    assert.equal(
      buildAttestationSubject({
        sourceRepo: 'example-org/pulk-ai',
        tagGlob: 'acorn-rust-*',
        workflowPath: '.github/workflows/build-rust.yml',
      }),
      'https://github.com/example-org/pulk-ai/.github/workflows/build-rust.yml@refs/tags/acorn-rust-*',
    )
    assert.equal(
      buildAttestationSubject({
        sourceRepo: 'acme/tools',
        tagGlob: 'cli-v*',
        workflowPath: '.github/workflows/release.yaml',
      }),
      'https://github.com/acme/tools/.github/workflows/release.yaml@refs/tags/cli-v*',
    )
  })

  it('finds matching allowlist entries and returns first match or undefined', () => {
    const first = createEntry({
      familyId: 'first-family',
      tagPattern: /^pulk-tui-yoga-\d+\.\d+\.\d+$/,
    })
    const duplicate = createEntry({
      familyId: 'second-family',
      tagPattern: /^pulk-tui-yoga-/,
    })
    const cli = createEntry({
      binaryName: 'acorn',
      familyId: 'pulk-ai-acorn',
      kind: 'cli',
      namePrefix: 'pulk-ai-acorn-',
      sourceRepo: 'example-org/pulk-ai',
      tagPattern: /^acorn-rust-\d{8}-[0-9a-f]+$/,
      targetScope: '@pulk-bin',
      versionScheme: 'date-shortsha',
    })
    const allowlist = [first, duplicate, cli]

    assert.equal(
      findAllowlistEntry(
        EMPTY_ALLOWLIST,
        'example-org/pulk-tui',
        'pulk-tui-yoga-1.0.0',
      ),
      undefined,
    )
    assert.equal(
      findAllowlistEntry(allowlist, 'example-org/pulk-tui', 'pulk-tui-yoga-1.2.3'),
      first,
    )
    assert.equal(
      findAllowlistEntry(allowlist, 'example-org/pulk-tui', 'pulk-tui-yoga-alpha'),
      duplicate,
    )
    assert.equal(
      findAllowlistEntry(
        allowlist,
        'example-org/pulk-ai',
        'acorn-rust-20260101-deadbeef',
      ),
      cli,
    )
    assert.equal(
      findAllowlistEntry(allowlist, 'other-org/pulk-tui', 'pulk-tui-yoga-1.2.3'),
      undefined,
    )
    assert.equal(
      findAllowlistEntry(allowlist, 'example-org/pulk-ai', 'unknown-tag'),
      undefined,
    )
  })

  it('computes tail package names', () => {
    const addon = createEntry()
    const cli = createEntry({
      binaryName: 'acorn',
      familyId: 'pulk-ai-acorn',
      kind: 'cli',
      namePrefix: 'pulk-ai-acorn-',
      targetScope: '@pulk-bin',
    })

    assert.equal(
      buildTailPackageName(addon, 'darwin-arm64'),
      '@pulk-addon/pulk-tui-yoga-darwin-arm64',
    )
    assert.equal(
      buildTailPackageName(cli, 'linux-x64-musl'),
      '@pulk-bin/pulk-ai-acorn-linux-x64-musl',
    )
  })

  it('computes in-tail binary paths for napi and cli entries across platforms', () => {
    const napi = createEntry({ binaryName: 'iocraft', kind: 'napi' })
    const cli = createEntry({ binaryName: 'acorn', kind: 'cli' })

    assert.equal(buildBinaryPathInTail(napi, 'darwin-arm64'), 'iocraft.node')
    assert.equal(buildBinaryPathInTail(napi, 'win32-x64'), 'iocraft.node')
    assert.equal(buildBinaryPathInTail(cli, 'darwin-arm64'), 'bin/acorn')
    assert.equal(buildBinaryPathInTail(cli, 'linux-arm64-musl'), 'bin/acorn')
    assert.equal(buildBinaryPathInTail(cli, 'win32-x64'), 'bin/acorn.exe')
    assert.equal(buildBinaryPathInTail(cli, 'win32-arm64'), 'bin/acorn.exe')
  })
})

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  parseCargoTrustedPublisherMigrationArgs,
  parseNpmTrustedPublisherMigrationArgs,
} from '../../../../.pulk/scripts/registry/trusted-publisher-migration-args.mts'

test('parseCargoTrustedPublisherMigrationArgs parses required flags and optional --apply', () => {
  assert.deepEqual(
    parseCargoTrustedPublisherMigrationArgs([
      '--crate',
      'pulk-core',
      '--from',
      'old-workflow.yml',
      '--to',
      'new-workflow.yml',
    ]),
    {
      apply: false,
      from: 'old-workflow.yml',
      name: 'pulk-core',
      to: 'new-workflow.yml',
    },
  )

  assert.deepEqual(
    parseCargoTrustedPublisherMigrationArgs([
      '--crate',
      'pulk-core',
      '--from',
      'old.yml',
      '--to',
      'new.yml',
      '--apply',
    ]),
    {
      apply: true,
      from: 'old.yml',
      name: 'pulk-core',
      to: 'new.yml',
    },
  )
})

test('parseNpmTrustedPublisherMigrationArgs parses required flags and optional --apply', () => {
  assert.deepEqual(
    parseNpmTrustedPublisherMigrationArgs([
      '--package',
      '@pulk/cli',
      '--from',
      'publish-old.yml',
      '--to',
      'publish-new.yml',
    ]),
    {
      apply: false,
      from: 'publish-old.yml',
      name: '@pulk/cli',
      to: 'publish-new.yml',
    },
  )

  assert.deepEqual(
    parseNpmTrustedPublisherMigrationArgs([
      '--package',
      '@pulk/cli',
      '--from',
      'publish-old.yml',
      '--to',
      'publish-new.yml',
      '--apply',
    ]),
    {
      apply: true,
      from: 'publish-old.yml',
      name: '@pulk/cli',
      to: 'publish-new.yml',
    },
  )
})

test('rejects missing required flags with identity-specific error messages', () => {
  assert.throws(
    () =>
      parseCargoTrustedPublisherMigrationArgs([
        '--from',
        'a.yml',
        '--to',
        'b.yml',
      ]),
    /Specify --crate, --from and --to/,
  )
  assert.throws(
    () =>
      parseCargoTrustedPublisherMigrationArgs([
        '--crate',
        'pulk',
        '--to',
        'b.yml',
      ]),
    /Specify --crate, --from and --to/,
  )
  assert.throws(
    () =>
      parseCargoTrustedPublisherMigrationArgs([
        '--crate',
        'pulk',
        '--from',
        'a.yml',
      ]),
    /Specify --crate, --from and --to/,
  )

  assert.throws(
    () =>
      parseNpmTrustedPublisherMigrationArgs([
        '--from',
        'a.yml',
        '--to',
        'b.yml',
      ]),
    /Specify --package, --from and --to/,
  )
  assert.throws(
    () =>
      parseNpmTrustedPublisherMigrationArgs([
        '--package',
        '@pulk/cli',
        '--to',
        'b.yml',
      ]),
    /Specify --package, --from and --to/,
  )
  assert.throws(
    () =>
      parseNpmTrustedPublisherMigrationArgs([
        '--package',
        '@pulk/cli',
        '--from',
        'a.yml',
      ]),
    /Specify --package, --from and --to/,
  )
})

test('rejects mismatched identity flags, unknown flags, and positional arguments', () => {
  assert.throws(() =>
    parseCargoTrustedPublisherMigrationArgs([
      '--package',
      'pulk',
      '--from',
      'a.yml',
      '--to',
      'b.yml',
    ]),
  )
  assert.throws(() =>
    parseNpmTrustedPublisherMigrationArgs([
      '--crate',
      'pulk',
      '--from',
      'a.yml',
      '--to',
      'b.yml',
    ]),
  )
  assert.throws(() =>
    parseNpmTrustedPublisherMigrationArgs([
      '--package',
      '@pulk/cli',
      '--from',
      'a.yml',
      '--to',
      'b.yml',
      'extra-positional',
    ]),
  )
})

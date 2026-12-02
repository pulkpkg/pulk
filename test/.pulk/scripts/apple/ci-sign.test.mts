import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  JIT_ENTITLEMENTS_PLIST,
  hasValidDeveloperIdSignature,
  isMachOBuffer,
  main,
  parseIdentityHash,
  parseKeychainSearchList,
  readAppleCiConfig,
  signAndNotarizeMacBinaries,
} from '../../../../.pulk/scripts/apple/ci-sign.mts'

function makeMachOBuffer(): Buffer {
  const buf = Buffer.alloc(32)
  buf.writeUInt32LE(0xfeedfacf, 0)
  return buf
}

test('isMachOBuffer detects thin and fat Mach-O headers', () => {
  assert.equal(isMachOBuffer(makeMachOBuffer()), true)
  assert.equal(
    isMachOBuffer(Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 2])),
    true,
  )
  assert.equal(isMachOBuffer(Buffer.from('MZ\x90\x00')), false)
})

test('readAppleCiConfig validates team ID and notary credentials', () => {
  const baseEnv: NodeJS.ProcessEnv = {
    APPLE_TEAM_ID: 'TEAMID1234',
    APPLE_DEVELOPER_ORG_NAME: 'Example Org',
    APPLE_CERTIFICATE_BASE64: Buffer.from('p12').toString('base64'),
    APPLE_P12_PASSWORD: 'secret',
  }
  const cfg = readAppleCiConfig(baseEnv, false)
  assert.equal(
    cfg.identityLabel,
    'Developer ID Application: Example Org (TEAMID1234)',
  )
  assert.throws(() => readAppleCiConfig(baseEnv, true), /Notarization requires/)
  assert.throws(
    () => readAppleCiConfig({ ...baseEnv, APPLE_TEAM_ID: 'bad' }, false),
    /10-character/,
  )
})

test('parseKeychainSearchList and parseIdentityHash parse security output', () => {
  const list = parseKeychainSearchList(
    '    "/Users/runner/Library/Keychains/login.keychain-db"\n',
  )
  assert.deepEqual(list, ['/Users/runner/Library/Keychains/login.keychain-db'])
  const hash = parseIdentityHash(
    '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example Org (TEAMID1234)"\n',
    'Developer ID Application: Example Org (TEAMID1234)',
  )
  assert.equal(hash, '0123456789ABCDEF0123456789ABCDEF01234567')
})

test('signAndNotarizeMacBinaries supports --dry-run and --if-exists', async () => {
  const macho = makeMachOBuffer()
  const res = await signAndNotarizeMacBinaries(
    ['bin-a', 'missing-bin'],
    { ifExists: true, dryRun: true },
    {
      fileExists: p => p.endsWith('bin-a'),
      readFile: () => macho,
    },
  )
  assert.equal(res.dryRun, true)
  assert.equal(res.files.length, 1)
  assert.equal(
    res.files[0]!.sha256,
    createHash('sha256').update(macho).digest('hex'),
  )
  assert.match(JIT_ENTITLEMENTS_PLIST, /com\.apple\.security\.cs\.allow-jit/)
})

test('signAndNotarizeMacBinaries supports --ad-hoc, idempotent skip, and SHA-256 dedup', async () => {
  const macho = makeMachOBuffer()
  const codesignCalls: string[][] = []
  const adhocSigned = await signAndNotarizeMacBinaries(
    ['bin-a'],
    { adHoc: true },
    {
      platform: 'darwin',
      fileExists: () => true,
      readFile: () => macho,
      execute: (cmd, args) => {
        codesignCalls.push([cmd, ...args])
        if (args[0] === '--verify' && !args.includes('--verbose=2')) {
          throw new Error('not signed yet')
        }
        return ''
      },
    },
  )
  assert.equal(adhocSigned.adHoc, true)
  assert.equal(adhocSigned.skippedCount, 0)
  assert.equal(
    codesignCalls.some(c => c.includes('--sign') && c.includes('-')),
    true,
  )

  const adhocSkipped = await signAndNotarizeMacBinaries(
    ['bin-a'],
    { adHoc: true },
    {
      platform: 'darwin',
      fileExists: () => true,
      readFile: () => macho,
      execute: () => '',
    },
  )
  assert.equal(adhocSkipped.skippedCount, 1)

  await assert.rejects(
    () =>
      signAndNotarizeMacBinaries(
        ['bin-a'],
        { adHoc: true, notarize: true },
        { platform: 'darwin', fileExists: () => true, readFile: () => macho },
      ),
    /Cannot combine --ad-hoc with --notarize/,
  )

  assert.equal(
    hasValidDeveloperIdSignature(
      'Authority=Developer ID Application: Example Org (TEAMID1234)\nTimestamp=Dec 28, 2026',
      'Developer ID Application: Example Org (TEAMID1234)',
    ),
    true,
  )
  assert.equal(
    hasValidDeveloperIdSignature(
      'Authority=adhoc',
      'Developer ID Application: Example Org (TEAMID1234)',
    ),
    false,
  )

  const dir = mkdtempSync(path.join(tmpdir(), 'pulk-ci-sign-dedup-'))
  try {
    const fileA = path.join(dir, 'a')
    const fileB = path.join(dir, 'b')
    writeFileSync(fileA, macho)
    writeFileSync(fileB, macho)
    let signCount = 0
    const dedupRes = await signAndNotarizeMacBinaries(
      [fileA, fileB],
      {
        env: {
          APPLE_TEAM_ID: 'TEAMID1234',
          APPLE_DEVELOPER_ORG_NAME: 'Example Org',
          APPLE_CERTIFICATE_BASE64: Buffer.from('p12').toString('base64'),
          APPLE_P12_PASSWORD: 'secret',
        },
      },
      {
        platform: 'darwin',
        isAlreadySigned: () => false,
        execute: (cmd, args) => {
          if (cmd === 'security' && args[0] === 'find-identity') {
            return '  1) 0123456789ABCDEF0123456789ABCDEF01234567 "Developer ID Application: Example Org (TEAMID1234)"\n'
          }
          if (cmd === 'codesign' && args[0] === '--sign') {
            signCount += 1
          }
          return ''
        },
      },
    )
    assert.equal(signCount, 1)
    assert.equal(dedupRes.dedupedCount, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('main --help returns 0', async () => {
  assert.equal(await main(['--help']), 0)
})

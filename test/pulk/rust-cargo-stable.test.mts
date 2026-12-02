import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildCargoUpdateArgs,
  buildPulkCratePinArgs,
  renderMinPublishAgeConfig,
  RUST_UPDATER_TOOLCHAIN,
} from '../../.pulk/scripts/update/cargo.mts'
import {
  extractGlobalMinPublishAge,
  extractIncompatiblePublishAgeDeny,
  findCargoSoakConfigIssues,
} from '../../.pulk/scripts/check/cargo-soak-config-is-current.mts'
import {
  parseRustChannel,
  parseUpdaterToolchain,
} from '../../.pulk/scripts/check/rust-toolchain-pins-are-synced.mts'
import { SOAK_DAYS } from '../../.pulk/scripts/constants/soak.mts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

function read(relative: string): string {
  return readFileSync(path.join(root, relative), 'utf8')
}

test('Cargo updater uses the canonical stable toolchain without nightly flags', () => {
  const canonical = read('template/base/conditional/rust/rust-toolchain.toml')
  const cargo = read('.pulk/scripts/update/cargo.mts')
  const publish = read(
    'template/base/conditional/cargo/.github/workflows/publish-cargo.yml',
  )

  assert.equal(RUST_UPDATER_TOOLCHAIN, '1.101.0')
  assert.match(canonical, /^channel = "1\.101\.0"$/m)
  assert.match(cargo, /RUST_UPDATER_TOOLCHAIN = '1\.101\.0'/)
  assert.equal(parseRustChannel(canonical), '1.101.0')
  assert.equal(parseUpdaterToolchain(cargo), '1.101.0')
  assert.match(publish, /^\s+channel: 1\.101\.0$/m)
  assert.deepEqual(
    buildCargoUpdateArgs({ soakDays: SOAK_DAYS, toolchain: '1.101.0' }),
    ['+1.101.0', 'update'],
  )
  assert.deepEqual(
    buildPulkCratePinArgs({ name: 'pulk_core', version: '2.3.4' }, '1.101.0'),
    ['+1.101.0', 'update', '-p', 'pulk_core', '--precise', '2.3.4'],
  )
  assert.throws(
    () => buildCargoUpdateArgs({ soakDays: 0, toolchain: '1.101.0' }),
    /positive integer day count/,
  )
  assert.doesNotMatch(cargo, /-Zmin-publish-age/)
})

test('Cargo 1.100 config applies the soak as a resolver deny and matches the gate', () => {
  const generated = renderMinPublishAgeConfig(SOAK_DAYS)
  const checkedIn = read('template/base/conditional/cargo/.cargo/config.toml')
  const current = {
    configPresent: true,
    globalMinPublishAgeDays: extractGlobalMinPublishAge(checkedIn),
    hasOwnCargoToml: true,
    hasTrackedLock: true,
    incompatiblePublishAgeDeny: extractIncompatiblePublishAgeDeny(checkedIn),
    soakDays: SOAK_DAYS,
  }

  assert.match(generated, /^global-min-publish-age = "7 days"$/m)
  assert.match(generated, /^incompatible-publish-age = "deny"$/m)
  assert.doesNotMatch(generated, /^\[unstable\]|min-publish-age = true$/m)
  assert.equal(current.globalMinPublishAgeDays, SOAK_DAYS)
  assert.equal(current.incompatiblePublishAgeDeny, true)
  assert.deepEqual(findCargoSoakConfigIssues(current), [])
})

test('Cargo soak gate catches missing policy values and untracked lockfiles', () => {
  const issues = findCargoSoakConfigIssues({
    configPresent: true,
    globalMinPublishAgeDays: undefined,
    hasOwnCargoToml: true,
    hasTrackedLock: false,
    incompatiblePublishAgeDeny: false,
    soakDays: SOAK_DAYS,
  })

  assert.equal(issues.length, 3)
  assert.match(issues[0]!, /global-min-publish-age is \(missing\)/)
  assert.match(issues[1]!, /incompatible-publish-age is false/)
  assert.match(issues[2]!, /no Cargo\.lock is tracked by git/)
  assert.deepEqual(
    findCargoSoakConfigIssues({
      configPresent: false,
      globalMinPublishAgeDays: undefined,
      hasOwnCargoToml: false,
      hasTrackedLock: false,
      incompatiblePublishAgeDeny: undefined,
      soakDays: SOAK_DAYS,
    }),
    [],
  )
})

test('MBX pin is the soak-cleared release with verified SHA-512 platform assets', () => {
  const tools = JSON.parse(read('.pulk/scripts/setup/external-tools.json')) as {
    tools: {
      mbx: {
        version: string
        tag: string
        versionDate: string
        soakBypass?: unknown
        platforms: Record<string, { asset: string; integrity: string }>
      }
    }
  }
  const mbx = tools.tools.mbx

  assert.equal(mbx.version, '2.6.1')
  assert.equal(mbx.tag, 'v2.6.1')
  assert.equal(mbx.versionDate, '2026-12-27')
  assert.deepEqual(mbx.soakBypass, {
    version: '2.6.1',
    published: '2026-12-27',
    removable: '2027-01-03',
  })
  assert.deepEqual(Object.keys(mbx.platforms).toSorted(), [
    'darwin-arm64',
    'linux-arm64-musl',
    'linux-x64-musl',
    'win32-x64',
  ])
  const expectedIntegrity = {
    'darwin-arm64':
      'sha512-2ONh9ASFuHtWjpaGGQBdNKcmnKmWlkbulujfKb9ZP8DLMiARXYJSJQPEPlpkpgTO4aYkXoBC2rFuz+GwrtfBfA==',
    'linux-arm64-musl':
      'sha512-sSKbVaomestH6zMBxzlg2YS8coCQaNETn+vzy6FAp8DBvPbnV9q8VVpx7nY7f0wLVgsfW5OJX2yLWIQjnYm57w==',
    'linux-x64-musl':
      'sha512-WPqDM4KfDE/mfToSuXgP78OYSyT/nhSx1W+9S23yepiDLmMSk30IPi/snlaYclwdrwFNKjYUHV2cA8BJygSvVQ==',
    'win32-x64':
      'sha512-DCAg2SUWdhUQR0qeVV3TSKUAcbcp2VFODw5tlP95zsBzPP8SRJPY+LAd4pf8QNNFbt0YLIZXt7jQk48ig6L4SA==',
  }
  for (const [key, platform] of Object.entries(mbx.platforms)) {
    assert.match(platform.asset, /^mbx-/)
    assert.equal(
      platform.integrity,
      expectedIntegrity[key as keyof typeof expectedIntegrity],
    )
  }
})

test('mold pin is pinned with verified SHA-512 platform assets', () => {
  const tools = JSON.parse(read('.pulk/scripts/setup/external-tools.json')) as {
    tools: {
      mold: {
        version: string
        tag: string
        versionDate: string
        soakBypass?: unknown
        platforms: Record<string, { asset: string; integrity: string }>
      }
    }
  }
  const mold = tools.tools.mold

  assert.equal(mold.version, '3.1.0')
  assert.equal(mold.tag, 'v3.1.0')
  assert.equal(mold.versionDate, '2026-12-24')
  assert.deepEqual(mold.soakBypass, {
    version: '3.1.0',
    published: '2026-12-24',
    removable: '2026-12-31',
  })
  assert.deepEqual(Object.keys(mold.platforms).toSorted(), [
    'linux-arm64',
    'linux-x64',
    'win32-x64',
  ])
  const expectedIntegrity = {
    'linux-arm64':
      'sha512-4+mhUCYnhJArro2tUWs7l0KJ6nLnBQdR7HQzHqTyvgJ90Xa0CAP3UxtX6zFQ7Pba6fQ0cr1kW20Zl2kqZASk9Q==',
    'linux-x64':
      'sha512-eo2NAKtMxmlJLh5GIR6TpOtE+UPBQDJ9gUrHu/sb/p9xa2rVsou4/CPeBhL1HhOS5lTR0rpnGe6dtRACI9aung==',
    'win32-x64':
      'sha512-gyNcNtTAJRMmN2YDk9QHGYBW+L3A+bvuszaK+n33DB+/Xv0JwWwayLXdBecqfFtump8LCt+xK+JWUH0vMYiotQ==',
  }
  for (const [key, platform] of Object.entries(mold.platforms)) {
    assert.match(platform.asset, /^mold-/)
    assert.equal(
      platform.integrity,
      expectedIntegrity[key as keyof typeof expectedIntegrity],
    )
  }
})

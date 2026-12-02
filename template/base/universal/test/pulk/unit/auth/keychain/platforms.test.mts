import { describe, expect, test } from 'vitest'

import {
  deleteWindowsSecret,
  readWindowsSecret,
  windowsKeychainFilePath,
  writeWindowsSecret,
} from '../../../../../../../../.pulk/scripts/auth/keychain/windows.mts'
import {
  deleteLinuxSecret,
  readLinuxSecret,
  writeLinuxSecret,
} from '../../../../../../../../.pulk/scripts/auth/keychain/linux.mts'
import { buildMacOSKeychainWriteCommand } from '../../../../../../../../.pulk/scripts/auth/keychain/write.mts'

describe('macOS keychain storage', () => {
  test('constructs the authorized generic-password command without shell evaluation', () => {
    const command = buildMacOSKeychainWriteCommand(
      {
        account: 'fixture-account',
        service: 'pulk-auth',
        value: 'fixture secret',
      },
      { allowAllApplications: true },
    )

    expect(command).toContain('add-generic-password -U -A')
    expect(command).toContain('-a "fixture-account"')
    expect(command).toContain('-s "pulk-auth"')
    expect(command).toContain('-w "fixture secret"')
  })
})
describe('Linux Secret Service storage', () => {
  test('uses the service and user attributes, and sends the value over stdin', async () => {
    const calls: Array<{ args: readonly string[]; input: string | undefined }> =
      []
    const runtime = {
      run: async (args: readonly string[], input?: string) => {
        calls.push({ args, input })
        return { status: 0, stdout: 'fixture-secret\n' }
      },
    }

    await expect(
      readLinuxSecret('pulk-auth', 'fixture-account', runtime),
    ).resolves.toBe('fixture-secret')
    await writeLinuxSecret(
      'pulk-auth',
      'fixture-account',
      'fixture-secret',
      runtime,
    )
    await expect(
      deleteLinuxSecret('pulk-auth', 'fixture-account', runtime),
    ).resolves.toBe('removed')

    expect(calls[0]?.args).toEqual([
      'lookup',
      'service',
      'pulk-auth',
      'user',
      'fixture-account',
    ])
    expect(calls[1]?.input).toBe('fixture-secret')
    expect(calls[2]?.args[0]).toBe('clear')
  })
})

describe('Windows credential storage', () => {
  test('writes secrets through Credential Manager without placing the value in the command', async () => {
    let capturedScript = ''
    let capturedInput: string | undefined

    await writeWindowsSecret(
      'pulk-auth',
      'fixture-account',
      'fixture-secret',
      {
        runPowerShell: async (script, input) => {
          capturedScript = script
          capturedInput = input
          return { status: 0, stdout: '' }
        },
      },
    )

    expect(capturedScript).toContain("'pulk-auth:fixture-account'")
    expect(capturedScript).not.toContain('fixture-secret')
    expect(capturedInput).toBe('fixture-secret')
  })

  test('uses the CurrentUser DPAPI file when Credential Manager is unavailable', async () => {
    const calls: Array<{ script: string; input: string | undefined }> = []
    let storedPath = ''
    let storedValue = ''
    let call = 0

    await writeWindowsSecret(
      'pulk-auth',
      'fixture-account',
      'fixture-secret',
      {
        appData: 'C:\\Users\\Fixture\\AppData\\Roaming',
        mkdir: async () => undefined,
        writeFile: async (filename, value) => {
          storedPath = filename
          storedValue = String(value)
        },
        runPowerShell: async (script, input) => {
          calls.push({ script, input })
          call += 1
          return call === 1
            ? { status: 1, stdout: '' }
            : { status: 0, stdout: 'encrypted-current-user' }
        },
      },
    )

    expect(storedPath).toBe(
      'C:\\Users\\Fixture\\AppData\\Roaming\\pulk-auth\\fixture-account.enc',
    )
    expect(storedValue).toBe('encrypted-current-user')
    expect(calls[1]?.script).toContain("Protect($bytes, $null, 'CurrentUser')")
    expect(calls[1]?.input).toBe('fixture-secret')
  })

  test('reads and deletes DPAPI fallback entries', async () => {
    const scripts: string[] = []
    const runtime = {
      appData: 'C:\\Fixture',
      readFile: async () => 'encrypted-current-user',
      remove: async () => undefined,
      runPowerShell: async (script: string) => {
        scripts.push(script)
        return scripts.length === 1
          ? { status: 1, stdout: '' }
          : { status: 0, stdout: 'fixture-secret' }
      },
    }

    await expect(
      readWindowsSecret('pulk-auth', 'fixture-account', runtime),
    ).resolves.toBe('fixture-secret')
    await expect(
      deleteWindowsSecret('pulk-auth', 'fixture-account', {
        ...runtime,
        runPowerShell: async () => ({ status: 1, stdout: '' }),
      }),
    ).resolves.toBe('removed')
    expect(scripts[1]).toContain("Unprotect($bytes, $null, 'CurrentUser')")
  })

  test('rejects path-like keychain identifiers', () => {
    expect(() =>
      windowsKeychainFilePath('pulk-auth', '..\\outside', {
        appData: 'C:\\Fixture',
      }),
    ).toThrow('not a valid keychain identifier')
  })
})

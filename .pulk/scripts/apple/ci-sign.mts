#!/usr/bin/env node
/**
 * @file Sign and notarize macOS Mach-O binaries (`.node`, CLI executables,
 *   standalone binaries) using a temporary macOS keychain, Developer ID
 *   Application certificate, and App Store Connect Notary API key.
 */

import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const MACH_O_MAGICS = new Set([
  'FEEDFACE',
  'CEFAEDFE',
  'FEEDFACF',
  'CFFAEDFE',
  'CAFEBABE',
  'BEBAFECA',
])

export const JIT_ENTITLEMENTS_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key>
  <true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key>
  <true/>
  <key>com.apple.security.cs.disable-library-validation</key>
  <true/>
</dict>
</plist>
`

export type AppleSigningState =
  | 'idle'
  | 'keychain'
  | 'signing'
  | 'notarizing'
  | 'verifying'
  | 'done'
  | 'failed'

const APPLE_SIGNING_TRANSITIONS: Readonly<
  Record<AppleSigningState, readonly AppleSigningState[]>
> = Object.freeze({
  idle: ['keychain', 'signing', 'verifying', 'done', 'failed'],
  keychain: ['signing', 'verifying', 'failed'],
  signing: ['notarizing', 'verifying', 'failed'],
  notarizing: ['verifying', 'failed'],
  verifying: ['done', 'failed'],
  done: [],
  failed: [],
})

function transitionState(
  current: AppleSigningState,
  next: AppleSigningState,
): AppleSigningState {
  if (!APPLE_SIGNING_TRANSITIONS[current].includes(next)) {
    throw new Error(`Invalid Apple signing state transition: ${current} -> ${next}`)
  }
  return next
}

export interface AppleCiConfig {
  readonly teamId: string
  readonly identityLabel: string
  readonly certificateBase64: string
  readonly p12Password: string
  readonly ascKeyId?: string | undefined
  readonly ascIssuerId?: string | undefined
  readonly ascKeyP8Base64?: string | undefined
}

export interface SignAppleOptions {
  readonly notarize?: boolean | undefined
  readonly adHoc?: boolean | undefined
  readonly force?: boolean | undefined
  readonly allowJit?: boolean | undefined
  readonly entitlementsPath?: string | undefined
  readonly ifExists?: boolean | undefined
  readonly dryRun?: boolean | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
}

export interface SignAppleResult {
  readonly ok: true
  readonly dryRun: boolean
  readonly adHoc: boolean
  readonly notarized: boolean
  readonly skippedCount: number
  readonly dedupedCount: number
  readonly submissionId?: string | undefined
  readonly files: readonly {
    readonly file: string
    readonly sha256: string
  }[]
}

export interface SignAppleDeps {
  readonly platform?: string | undefined
  readonly execute?: typeof execFileSync | undefined
  readonly fileExists?: ((filePath: string) => boolean) | undefined
  readonly readFile?: ((filePath: string) => Buffer) | undefined
  readonly isAlreadySigned?:
    | ((filePath: string, identityLabel: string) => boolean)
    | undefined
}

export function hasValidDeveloperIdSignature(
  codesignDvOutput: string,
  identityLabel: string,
): boolean {
  return (
    codesignDvOutput.includes(`Authority=${identityLabel}`) &&
    /Timestamp=/u.test(codesignDvOutput)
  )
}

export function isMachOBuffer(bytes: Buffer): boolean {
  if (bytes.length < 4) {
    return false
  }
  const magic = bytes.subarray(0, 4).toString('hex').toUpperCase()
  return MACH_O_MAGICS.has(magic)
}

function requiredEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim()
  if (!value || /[\r\n]/.test(value)) {
    throw new Error(`Missing or invalid ${key}.`)
  }
  return value
}

export function readAppleCiConfig(
  env: NodeJS.ProcessEnv,
  requireNotary = false,
): AppleCiConfig {
  const teamId = requiredEnv(env, 'APPLE_TEAM_ID')
  if (!/^[A-Z0-9]{10}$/u.test(teamId)) {
    throw new Error('APPLE_TEAM_ID must be a 10-character alphanumeric team ID.')
  }
  const orgName = env['APPLE_DEVELOPER_ORG_NAME']?.trim() || 'Example Org'
  const identityLabel =
    env['APPLE_DEVELOPER_ID_IDENTITY']?.trim() ||
    `Developer ID Application: ${orgName} (${teamId})`
  const certificateBase64 = requiredEnv(env, 'APPLE_CERTIFICATE_BASE64')
  const p12Password = env['APPLE_P12_PASSWORD'] ?? ''
  if (!p12Password || /[\r\n]/.test(p12Password)) {
    throw new Error('Missing or invalid APPLE_P12_PASSWORD.')
  }
  const ascKeyId = env['APPLE_ASC_KEY_ID']?.trim()
  const ascIssuerId = env['APPLE_ASC_ISSUER_ID']?.trim()
  const ascKeyP8Base64 = env['APPLE_ASC_KEY_P8_B64']?.trim()
  if (requireNotary && (!ascKeyId || !ascIssuerId || !ascKeyP8Base64)) {
    throw new Error(
      'Notarization requires APPLE_ASC_KEY_ID, APPLE_ASC_ISSUER_ID, and APPLE_ASC_KEY_P8_B64.',
    )
  }
  return {
    teamId,
    identityLabel,
    certificateBase64,
    p12Password,
    ascKeyId,
    ascIssuerId,
    ascKeyP8Base64,
  }
}

export function parseKeychainSearchList(stdout: string): string[] {
  return stdout
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => line.replace(/^"|"$/g, '').replace(/\\(["\\])/g, '$1'))
}

export function parseIdentityHash(stdout: string, label: string): string {
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^\s*\d+\)\s+([A-Fa-f0-9]{40})\s+"([^"\r\n]+)"\s*$/u.exec(
      line,
    )
    if (match && match[2] === label) {
      return match[1]!.toUpperCase()
    }
  }
  throw new Error(`Signing identity not found in keychain: ${label}`)
}

export async function signAndNotarizeMacBinaries(
  candidateFiles: readonly string[],
  options: SignAppleOptions = {},
  deps: SignAppleDeps = {},
): Promise<SignAppleResult> {
  const platform = deps.platform ?? process.platform
  const execute = deps.execute ?? execFileSync
  const fileExists =
    deps.fileExists ??
    ((filePath: string) => existsSync(filePath) && statSync(filePath).isFile())
  const readFile = deps.readFile ?? ((filePath: string) => readFileSync(filePath))
  const env = options.env ?? process.env
  const dryRun = options.dryRun === true
  const wantNotarize = options.notarize === true

  const resolvedCandidates = candidateFiles.map(file => path.resolve(file))
  const files = options.ifExists
    ? resolvedCandidates.filter(file => fileExists(file))
    : resolvedCandidates
  if (files.length === 0) {
    throw new Error('No macOS Mach-O binaries found to sign.')
  }

  for (const file of files) {
    if (!fileExists(file)) {
      throw new Error(`Missing macOS binary: ${file}.`)
    }
    if (!isMachOBuffer(readFile(file))) {
      throw new Error(`Not a valid Mach-O binary: ${file}.`)
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      adHoc: options.adHoc === true,
      notarized: false,
      skippedCount: 0,
      dedupedCount: 0,
      files: files.map(file => ({
        file,
        sha256: createHash('sha256').update(readFile(file)).digest('hex'),
      })),
    }
  }

  if (options.adHoc && wantNotarize) {
    throw new Error('Cannot combine --ad-hoc with --notarize.')
  }

  if (platform !== 'darwin') {
    throw new Error('macOS signing requires darwin.')
  }

  if (options.adHoc) {
    let state: AppleSigningState = 'idle'
    let skippedCount = 0
    const toSign: string[] = []
    for (const file of files) {
      if (!options.force) {
        try {
          execute('codesign', ['--verify', '--deep', '--strict', file], {
            stdio: 'pipe',
            timeout: 30_000,
          })
          skippedCount += 1
          continue
        } catch {}
      }
      toSign.push(file)
    }

    if (toSign.length > 0) {
      state = transitionState(state, 'signing')
      for (const file of toSign) {
        execute(
          'codesign',
          [
            '--sign',
            '-',
            '--force',
            '--timestamp=none',
            ...(options.entitlementsPath
              ? ['--entitlements', options.entitlementsPath]
              : []),
            file,
          ],
          { stdio: 'pipe', timeout: 60_000 },
        )
      }
    }

    state = transitionState(state, 'verifying')
    const signedFiles: Array<{ file: string; sha256: string }> = []
    for (const file of files) {
      execute('codesign', ['--verify', '--deep', '--strict', '--verbose=2', file], {
        stdio: 'pipe',
        timeout: 30_000,
      })
      signedFiles.push({
        file,
        sha256: createHash('sha256').update(readFile(file)).digest('hex'),
      })
    }
    state = transitionState(state, 'done')
    return {
      ok: true,
      dryRun: false,
      adHoc: true,
      notarized: false,
      skippedCount,
      dedupedCount: 0,
      files: signedFiles,
    }
  }

  const config = readAppleCiConfig(env, wantNotarize)
  let state: AppleSigningState = 'idle'
  let skippedCount = 0
  let dedupedCount = 0
  const remaining: string[] = []
  for (const file of files) {
    if (!options.force && !wantNotarize) {
      const already = deps.isAlreadySigned
        ? deps.isAlreadySigned(file, config.identityLabel)
        : (() => {
            try {
              execute('codesign', ['--verify', '--deep', '--strict', file], {
                stdio: 'pipe',
                timeout: 30_000,
              })
              const dvOut = String(
                execute('codesign', ['-dv', '--verbose=2', file], {
                  encoding: 'utf8',
                  stdio: 'pipe',
                  timeout: 30_000,
                }),
              )
              return hasValidDeveloperIdSignature(dvOut, config.identityLabel)
            } catch {
              return false
            }
          })()
      if (already) {
        skippedCount += 1
        continue
      }
    }
    remaining.push(file)
  }

  if (remaining.length === 0) {
    state = transitionState(state, 'verifying')
    const verifiedFiles = files.map(file => ({
      file,
      sha256: createHash('sha256').update(readFile(file)).digest('hex'),
    }))
    state = transitionState(state, 'done')
    return {
      ok: true,
      dryRun: false,
      adHoc: false,
      notarized: false,
      skippedCount,
      dedupedCount: 0,
      files: verifiedFiles,
    }
  }

  const digestGroups = new Map<string, string[]>()
  for (const file of remaining) {
    const digest = createHash('sha256').update(readFile(file)).digest('hex')
    const group = digestGroups.get(digest) ?? []
    group.push(file)
    digestGroups.set(digest, group)
  }
  const primaryFiles = [...digestGroups.values()].map(group => group[0]!)
  const scratchDir = mkdtempSync(path.join(tmpdir(), 'pulk-apple-sign-'))
  chmodSync(scratchDir, 0o700)
  const keychainPath = path.join(
    scratchDir,
    `temporary-${randomBytes(8).toString('hex')}.keychain-db`,
  )
  const keychainPassword = randomBytes(24).toString('base64url')
  let originalKeychains: string[] | undefined

  try {
    state = transitionState(state, 'keychain')
    const listOut = String(
      execute('security', ['list-keychains', '-d', 'user'], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    )
    originalKeychains = parseKeychainSearchList(listOut)

    const p12Path = path.join(scratchDir, 'cert.p12')
    writeFileSync(p12Path, Buffer.from(config.certificateBase64, 'base64'), {
      mode: 0o600,
    })

    execute(
      'security',
      ['create-keychain', '-p', keychainPassword, keychainPath],
      { stdio: 'pipe' },
    )
    execute(
      'security',
      ['unlock-keychain', '-p', keychainPassword, keychainPath],
      { stdio: 'pipe' },
    )
    execute(
      'security',
      [
        'import',
        p12Path,
        '-k',
        keychainPath,
        '-P',
        config.p12Password,
        '-T',
        '/usr/bin/codesign',
      ],
      { stdio: 'pipe' },
    )
    rmSync(p12Path, { force: true })
    execute(
      'security',
      [
        'set-key-partition-list',
        '-S',
        'apple-tool:,apple:,codesign:',
        '-s',
        '-k',
        keychainPassword,
        keychainPath,
      ],
      { stdio: 'pipe' },
    )
    execute(
      'security',
      [
        'list-keychains',
        '-d',
        'user',
        '-s',
        keychainPath,
        ...originalKeychains,
      ],
      { stdio: 'pipe' },
    )

    const findOut = String(
      execute(
        'security',
        ['find-identity', '-v', '-p', 'codesigning', keychainPath],
        { encoding: 'utf8', stdio: 'pipe' },
      ),
    )
    const identityHash = parseIdentityHash(findOut, config.identityLabel)

    let entitlementsFile = options.entitlementsPath
    if (!entitlementsFile && options.allowJit) {
      entitlementsFile = path.join(scratchDir, 'entitlements.plist')
      writeFileSync(entitlementsFile, JIT_ENTITLEMENTS_PLIST, { mode: 0o600 })
    }

    state = transitionState(state, 'signing')
    for (const file of primaryFiles) {
      const args = [
        '--sign',
        identityHash,
        '--force',
        '--timestamp',
        '--options',
        'runtime',
        ...(entitlementsFile ? ['--entitlements', entitlementsFile] : []),
        file,
      ]
      execute('codesign', args, { stdio: 'pipe', timeout: 60_000 })
    }

    let submissionId: string | undefined
    if (wantNotarize) {
      state = transitionState(state, 'notarizing')
      const stageDir = path.join(scratchDir, 'notarize-stage')
      mkdirSync(stageDir, { recursive: true })
      for (let i = 0; i < primaryFiles.length; i += 1) {
        const src = primaryFiles[i]!
        copyFileSync(src, path.join(stageDir, `${i}-${path.basename(src)}`))
      }
      const zipPath = path.join(scratchDir, 'notarize.zip')
      execute('ditto', ['-c', '-k', stageDir, zipPath], {
        stdio: 'pipe',
        timeout: 60_000,
      })
      const p8Path = path.join(scratchDir, 'AuthKey.p8')
      writeFileSync(p8Path, Buffer.from(config.ascKeyP8Base64!, 'base64'), {
        mode: 0o600,
      })
      const notaryOut = String(
        execute(
          'xcrun',
          [
            'notarytool',
            'submit',
            zipPath,
            '--key',
            p8Path,
            '--key-id',
            config.ascKeyId!,
            '--issuer',
            config.ascIssuerId!,
            '--wait',
            '--output-format',
            'json',
          ],
          { encoding: 'utf8', stdio: 'pipe', timeout: 30 * 60_000 },
        ),
      )
      const parsed = JSON.parse(notaryOut) as { status?: string; id?: string }
      if (parsed.status !== 'Accepted' || !parsed.id) {
        throw new Error(`Apple notarization failed: ${notaryOut}`)
      }
      submissionId = parsed.id
    }

    for (const group of digestGroups.values()) {
      const primary = group[0]!
      for (let i = 1; i < group.length; i += 1) {
        copyFileSync(primary, group[i]!)
        dedupedCount += 1
      }
    }

    state = transitionState(state, 'verifying')
    const signedFiles: Array<{ file: string; sha256: string }> = []
    for (const file of files) {
      execute('codesign', ['--verify', '--deep', '--strict', '--verbose=2', file], {
        stdio: 'pipe',
        timeout: 30_000,
      })
      signedFiles.push({
        file,
        sha256: createHash('sha256').update(readFile(file)).digest('hex'),
      })
    }

    state = transitionState(state, 'done')
    return {
      ok: true,
      dryRun: false,
      adHoc: false,
      notarized: Boolean(submissionId),
      skippedCount,
      dedupedCount,
      submissionId,
      files: signedFiles,
    }
  } catch (error) {
    transitionState(state, 'failed')
    throw error
  } finally {
    if (originalKeychains) {
      try {
        execute(
          'security',
          ['list-keychains', '-d', 'user', '-s', ...originalKeychains],
          { stdio: 'pipe' },
        )
      } catch {}
    }
    try {
      execute('security', ['delete-keychain', keychainPath], { stdio: 'pipe' })
    } catch {}
    try {
      rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3 })
    } catch {}
  }
}

export interface ScriptMeta {
  readonly describe: string
  readonly help: string
  readonly json: 'native'
  readonly intents: readonly string[]
  readonly mutates: boolean
  readonly replaces?: readonly string[]
  readonly recipes?: ReadonlyArray<{
    readonly intent: string
    readonly args: readonly string[]
    readonly mutates: boolean
    readonly describe: string
  }>
}

export const SCRIPT_META: ScriptMeta = {
  describe:
    'Sign and notarize macOS Mach-O binaries with Developer ID Application and notarytool',
  help: 'Usage: node .pulk/scripts/apple/ci-sign.mts [--notarize] [--ad-hoc] [--force] [--allow-jit] [--entitlements <plist>] [--if-exists] [--dry-run] [--json] <file...>',
  json: 'native',
  intents: ['sign and notarize macos binaries in ci'],
  mutates: true,
  replaces: ['xcrun notarytool submit'],
  recipes: [
    {
      intent: 'dry-run macos binary signing',
      args: ['--dry-run', '--if-exists', '--json', 'dist/app'],
      mutates: false,
      describe: 'Preview macOS Mach-O signing without invoking codesign',
    },
    {
      intent: 'ad-hoc sign macos binary for local test runs',
      args: ['--ad-hoc', '--if-exists', '--json', 'dist/app'],
      mutates: true,
      describe: 'Ad-hoc sign macOS Mach-O binaries offline without Notary quota',
    },
  ],
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(SCRIPT_META.help)
    return 0
  }

  let notarize = false
  let adHoc = false
  let force = false
  let allowJit = false
  let entitlementsPath: string | undefined
  let ifExists = false
  let dryRun = false
  let json = false
  const files: string[] = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--notarize') {
      notarize = true
    } else if (arg === '--ad-hoc') {
      adHoc = true
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--allow-jit') {
      allowJit = true
    } else if (arg === '--entitlements' && argv[i + 1]) {
      entitlementsPath = argv[i + 1]!
      i += 1
    } else if (arg === '--if-exists') {
      ifExists = true
    } else if (arg === '--dry-run') {
      dryRun = true
    } else if (arg === '--json') {
      json = true
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      files.push(arg)
    }
  }

  if (files.length === 0) {
    console.error(SCRIPT_META.help)
    return 1
  }

  const result = await signAndNotarizeMacBinaries(files, {
    notarize,
    adHoc,
    force,
    allowJit,
    entitlementsPath,
    ifExists,
    dryRun,
  })
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const entry of result.files) {
      const line = `Signed ${path.basename(entry.file)} sha256:${entry.sha256}${result.submissionId ? ` (notary:${result.submissionId})` : ''}`
      console.log(line)
      if (process.env['GITHUB_STEP_SUMMARY']) {
        writeFileSync(process.env['GITHUB_STEP_SUMMARY'], `${line}\n`, {
          flag: 'a',
        })
      }
    }
  }
  return 0
}

/* c8 ignore next -- CLI entry */
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main().then(
    code => {
      process.exitCode = code
    },
    error => {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    },
  )
}

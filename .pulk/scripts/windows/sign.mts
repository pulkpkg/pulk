#!/usr/bin/env node
/**
 * @file Sign Windows PE binaries (`.exe`, `.node`, `.dll`) using Azure Artifact
 *   Signing and GitHub Actions OIDC workload identity. Portable zero-dep
 *   module so Pulk and adopter repos can run it directly in CI.
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { get as httpsGet } from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { inflateRawSync } from 'node:zlib'

export const AZURE_TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com'

export const EXCLUDED_AZURE_CREDENTIALS = [
  'EnvironmentCredential',
  'ManagedIdentityCredential',
  'SharedTokenCacheCredential',
  'VisualStudioCredential',
  'VisualStudioCodeCredential',
  'AzureCliCredential',
  'AzurePowerShellCredential',
  'AzureDeveloperCliCredential',
  'InteractiveBrowserCredential',
] as const

export interface WindowsSigningTool {
  readonly name: 'client' | 'sdk' | 'dotnet'
  readonly algorithm: 'sha256' | 'sha512'
  readonly url: string
  readonly digest: string
}

export const WINDOWS_SIGNING_TOOLS: readonly WindowsSigningTool[] = [
  {
    name: 'client',
    algorithm: 'sha256',
    url: 'https://api.nuget.org/v3-flatcontainer/microsoft.artifactsigning.client/1.0.128/microsoft.artifactsigning.client.1.0.128.nupkg',
    digest: '74bd7d27e6ce1051409c38d9b46bc8df0400ecd643d51ffbf2ac00869061e40b',
  },
  {
    name: 'sdk',
    algorithm: 'sha256',
    url: 'https://api.nuget.org/v3-flatcontainer/microsoft.windows.sdk.buildtools/10.0.26100.4188/microsoft.windows.sdk.buildtools.10.0.26100.4188.nupkg',
    digest: '180deb372659029864c10a0c04787833234d64aacd1d2c0661d2c00295d8e022',
  },
  {
    name: 'dotnet',
    algorithm: 'sha512',
    url: 'https://builds.dotnet.microsoft.com/dotnet/Runtime/8.0.34/dotnet-runtime-8.0.34-win-x64.zip',
    digest:
      'd86d165a29dcdb71df23dd150a3fc5db6386fa55da5cb18c0c22889a0dab5071a3a2d852572e6cebfecf12b489870ac76243ae35665a746ed5b1011e7c68979d',
  },
] as const

export type WindowsSigningState =
  | 'idle'
  | 'tooling'
  | 'signing'
  | 'verifying'
  | 'done'
  | 'failed'

const SIGNING_TRANSITIONS: Readonly<
  Record<WindowsSigningState, readonly WindowsSigningState[]>
> = Object.freeze({
  idle: ['tooling', 'failed'],
  tooling: ['signing', 'verifying', 'failed'],
  signing: ['verifying', 'failed'],
  verifying: ['done', 'failed'],
  done: [],
  failed: [],
})

function transitionState(
  current: WindowsSigningState,
  next: WindowsSigningState,
): WindowsSigningState {
  if (!SIGNING_TRANSITIONS[current].includes(next)) {
    throw new Error(`Invalid signing state transition: ${current} -> ${next}`)
  }
  return next
}

export type PeArch = 'x64' | 'arm64'

export interface AzureSigningConfig {
  readonly tenantId: string
  readonly clientId: string
  readonly endpoint: string
  readonly accountName: string
  readonly certificateProfileName: string
}

export interface SignedFileEvidence {
  readonly status: string
  readonly subject: string
  readonly timestamp: boolean
}

export interface SignWindowsOptions {
  readonly arch?: PeArch | undefined
  readonly subject?: string | undefined
  readonly force?: boolean | undefined
  readonly ifExists?: boolean | undefined
  readonly dryRun?: boolean | undefined
  readonly env?: NodeJS.ProcessEnv | undefined
}

export interface SignWindowsResult {
  readonly ok: true
  readonly dryRun: boolean
  readonly skippedCount: number
  readonly dedupedCount: number
  readonly files: readonly {
    readonly file: string
    readonly arch: PeArch
    readonly sha256: string
  }[]
}

export interface SignWindowsDeps {
  readonly platform?: string | undefined
  readonly request?:
    | ((
        url: URL | string,
        options?: {
          headers?: Record<string, string>
          signal?: AbortSignal
          maxBytes?: number
        },
      ) => Promise<{ status: number; bytes: Buffer }>)
    | undefined
  readonly execute?: typeof execFileSync | undefined
  readonly fileExists?: ((filePath: string) => boolean) | undefined
  readonly readFile?: ((filePath: string) => Buffer) | undefined
  readonly inspect?:
    | ((filePath: string, expectedSubject?: string) => void)
    | undefined
}

const UUID_RE = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i

export const INSPECT_SIGNATURE_PS = String.raw`
$ErrorActionPreference = 'Stop'
$sig = Get-AuthenticodeSignature -LiteralPath $env:SIGN_FILE
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
@{status=[string]$sig.Status; subject=[string]$sig.SignerCertificate.Subject; timestamp=($null -ne $sig.TimeStamperCertificate)} | ConvertTo-Json -Compress
`

export function detectPeArchitecture(bytes: Buffer): PeArch {
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') {
    throw new Error('Invalid Windows PE file: missing MZ header.')
  }
  const offset = bytes.readUInt32LE(0x3c)
  if (
    offset > bytes.length - 6 ||
    bytes.readUInt32LE(offset) !== 0x45_50
  ) {
    throw new Error('Invalid Windows PE file: missing PE signature.')
  }
  const machine = bytes.readUInt16LE(offset + 4)
  if (machine === 0x86_64) {
    return 'x64'
  }
  if (machine === 0xaa_64) {
    return 'arm64'
  }
  throw new Error(
    `Unsupported PE machine architecture: 0x${machine.toString(16)}.`,
  )
}

export function assertPeArchitecture(
  bytes: Buffer,
  expectedArch?: PeArch,
): PeArch {
  const actual = detectPeArchitecture(bytes)
  if (expectedArch && actual !== expectedArch) {
    throw new Error(
      `PE architecture mismatch: expected ${expectedArch}, got ${actual}.`,
    )
  }
  return actual
}

export function hasPeAuthenticodeEntry(bytes: Buffer): boolean {
  if (bytes.length < 64 || bytes.toString('ascii', 0, 2) !== 'MZ') {
    return false
  }
  const peOffset = bytes.readUInt32LE(0x3c)
  if (
    peOffset + 28 > bytes.length ||
    bytes.readUInt32LE(peOffset) !== 0x45_50
  ) {
    return false
  }
  const optOffset = peOffset + 24
  const magic = bytes.readUInt16LE(optOffset)
  let numRvaOffset: number
  let securityDirOffset: number
  if (magic === 0x10b) {
    numRvaOffset = optOffset + 92
    securityDirOffset = optOffset + 128
  } else if (magic === 0x20b) {
    numRvaOffset = optOffset + 108
    securityDirOffset = optOffset + 144
  } else {
    return false
  }
  if (securityDirOffset + 8 > bytes.length) {
    return false
  }
  const numRva = bytes.readUInt32LE(numRvaOffset)
  if (numRva < 5) {
    return false
  }
  const rva = bytes.readUInt32LE(securityDirOffset)
  const size = bytes.readUInt32LE(securityDirOffset + 4)
  return rva > 0 && size > 0
}

function requiredEnv(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key]?.trim()
  if (!value || /[\r\n]/.test(value)) {
    throw new Error(`Missing or invalid ${key}.`)
  }
  return value
}

export function readAzureSigningConfig(
  env: NodeJS.ProcessEnv,
): AzureSigningConfig {
  const tenantId = requiredEnv(env, 'AZURE_TENANT_ID')
  const clientId = requiredEnv(env, 'AZURE_CLIENT_ID')
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(clientId)) {
    throw new Error('Invalid Azure tenant or client UUID.')
  }
  const endpoint = requiredEnv(env, 'AZURE_ARTIFACT_SIGNING_ENDPOINT')
  let parsedEndpoint: URL
  try {
    parsedEndpoint = new URL(endpoint)
  } catch {
    throw new Error('Invalid AZURE_ARTIFACT_SIGNING_ENDPOINT URL.')
  }
  if (
    parsedEndpoint.protocol !== 'https:' ||
    !parsedEndpoint.hostname.endsWith('.codesigning.azure.net')
  ) {
    throw new Error('Unexpected AZURE_ARTIFACT_SIGNING_ENDPOINT host.')
  }
  return {
    tenantId,
    clientId,
    endpoint,
    accountName: requiredEnv(env, 'AZURE_ARTIFACT_SIGNING_ACCOUNT_NAME'),
    certificateProfileName: requiredEnv(
      env,
      'AZURE_ARTIFACT_SIGNING_CERTIFICATE_PROFILE_NAME',
    ),
  }
}

export function buildSigningMetadata(config: AzureSigningConfig) {
  return {
    Endpoint: config.endpoint,
    CodeSigningAccountName: config.accountName,
    CertificateProfileName: config.certificateProfileName,
    ExcludeCredentials: [...EXCLUDED_AZURE_CREDENTIALS],
  }
}

export function buildSignToolArgs(
  file: string,
  dlib: string,
  metadata: string,
): string[] {
  return [
    'sign',
    '/fd',
    'SHA256',
    '/tr',
    AZURE_TIMESTAMP_URL,
    '/td',
    'SHA256',
    '/dlib',
    dlib,
    '/dmdf',
    metadata,
    file,
  ]
}

export function httpsRequest(
  url: URL | string,
  options: {
    headers?: Record<string, string>
    signal?: AbortSignal
    maxBytes?: number
  } = {},
): Promise<{ status: number; bytes: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpsGet(url, options, res => {
      const chunks: Buffer[] = []
      let length = 0
      const limit = options.maxBytes ?? 128 * 1024 * 1024
      res.on('data', (chunk: Buffer) => {
        length += chunk.length
        if (length > limit) {
          res.destroy(new Error('Signing download exceeds size limit.'))
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          bytes: Buffer.concat(chunks),
        }),
      )
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

export async function requestGitHubOidcToken(
  env: NodeJS.ProcessEnv,
  request = httpsRequest,
): Promise<string> {
  const url = new URL(requiredEnv(env, 'ACTIONS_ID_TOKEN_REQUEST_URL'))
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.actions.githubusercontent.com')
  ) {
    throw new Error('Unexpected GitHub OIDC endpoint.')
  }
  url.searchParams.set('audience', 'api://AzureADTokenExchange')
  const response = await request(url, {
    headers: {
      Authorization: `Bearer ${requiredEnv(env, 'ACTIONS_ID_TOKEN_REQUEST_TOKEN')}`,
    },
    signal: AbortSignal.timeout(30_000),
  })
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`GitHub OIDC request failed (${response.status}).`)
  }
  const body = JSON.parse(response.bytes.toString('utf8')) as {
    value?: unknown
  }
  if (
    typeof body.value !== 'string' ||
    !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(body.value)
  ) {
    throw new Error('GitHub returned an invalid identity token.')
  }
  return body.value
}

export function assertSignedEvidence(
  evidence: SignedFileEvidence,
  expectedSubject?: string,
): void {
  if (evidence.status !== 'Valid') {
    throw new Error(`Authenticode verification failed: ${evidence.status}.`)
  }
  if (expectedSubject && evidence.subject !== expectedSubject) {
    throw new Error(
      `Unexpected publisher subject: expected "${expectedSubject}", got "${evidence.subject}".`,
    )
  }
  if (evidence.timestamp !== true) {
    throw new Error('Signed binary has no verified timestamp.')
  }
}

export function inspectSignedFile(
  verifyOutput: string,
  expectedSubject?: string,
): void {
  if (!/Successfully verified:/i.test(verifyOutput)) {
    throw new Error('Authenticode verification failed: missing verified status.')
  }
  if (!/(?:Timestamp:|The signature is timestamped:)/i.test(verifyOutput)) {
    throw new Error('Signed binary has no verified timestamp.')
  }
  if (expectedSubject) {
    const match = /^\s*Issued to:\s*(.+)$/im.exec(verifyOutput)
    const issuedTo = match?.[1]?.trim() ?? ''
    if (!issuedTo || !expectedSubject.includes(issuedTo)) {
      throw new Error(
        `Unexpected publisher subject: expected "${expectedSubject}", got "${issuedTo}".`,
      )
    }
  }
}

export function extractZipBuffer(bytes: Buffer, destinationDir: string): void {
  const rootDir = path.resolve(destinationDir)
  mkdirSync(rootDir, { recursive: true })
  let eocdOffset = -1
  const minOffset = Math.max(0, bytes.length - 65_557)
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Invalid ZIP archive: missing central directory.')
  }
  const entryCount = bytes.readUInt16LE(eocdOffset + 10)
  let offset = bytes.readUInt32LE(eocdOffset + 16)
  for (let i = 0; i < entryCount; i += 1) {
    if (bytes.readUInt32LE(offset) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory entry.')
    }
    const method = bytes.readUInt16LE(offset + 10)
    const compressedSize = bytes.readUInt32LE(offset + 20)
    const nameLen = bytes.readUInt16LE(offset + 28)
    const extraLen = bytes.readUInt16LE(offset + 30)
    const commentLen = bytes.readUInt16LE(offset + 32)
    const localOffset = bytes.readUInt32LE(offset + 42)
    const rawName = bytes
      .subarray(offset + 46, offset + 46 + nameLen)
      .toString('utf8')
    offset += 46 + nameLen + extraLen + commentLen

    const outPath = path.resolve(rootDir, rawName)
    if (outPath !== rootDir && !outPath.startsWith(`${rootDir}${path.sep}`)) {
      throw new Error(`Unsafe ZIP entry path: ${rawName}`)
    }
    if (rawName.endsWith('/')) {
      mkdirSync(outPath, { recursive: true })
      continue
    }
    if (bytes.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local header for ${rawName}`)
    }
    const localNameLen = bytes.readUInt16LE(localOffset + 26)
    const localExtraLen = bytes.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLen + localExtraLen
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize)
    let content: Buffer
    if (method === 0) {
      content = compressed
    } else if (method === 8) {
      content = inflateRawSync(compressed)
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for ${rawName}`)
    }
    mkdirSync(path.dirname(outPath), { recursive: true })
    writeFileSync(outPath, content)
  }
}

async function installTools(
  folder: string,
  request: NonNullable<SignWindowsDeps['request']>,
) {
  for (const tool of WINDOWS_SIGNING_TOOLS) {
    const res = await request(tool.url, { signal: AbortSignal.timeout(120_000) })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Signing tool download failed (${res.status}).`)
    }
    const actualDigest = createHash(tool.algorithm)
      .update(res.bytes)
      .digest('hex')
    if (actualDigest !== tool.digest) {
      throw new Error(`Signing tool checksum mismatch: ${tool.name}.`)
    }
    extractZipBuffer(res.bytes, path.join(folder, tool.name))
  }
  return {
    signtool: path.join(folder, 'sdk/bin/10.0.26100.0/x64/signtool.exe'),
    dlib: path.join(folder, 'client/bin/x64/Azure.CodeSigning.Dlib.dll'),
    dotnet: path.join(folder, 'dotnet'),
  }
}

export async function signWindowsBinaries(
  candidateFiles: readonly string[],
  options: SignWindowsOptions = {},
  deps: SignWindowsDeps = {},
): Promise<SignWindowsResult> {
  const platform = deps.platform ?? process.platform
  const request = deps.request ?? httpsRequest
  const execute = deps.execute ?? execFileSync
  const fileExists =
    deps.fileExists ??
    ((filePath: string) => existsSync(filePath) && statSync(filePath).isFile())
  const readFile = deps.readFile ?? ((filePath: string) => readFileSync(filePath))
  const inspect =
    deps.inspect ??
    ((verifyOutput: string, expectedSubject?: string) =>
      inspectSignedFile(verifyOutput, expectedSubject))
  const env = options.env ?? process.env
  const dryRun = options.dryRun === true

  const resolvedCandidates = candidateFiles.map(file => path.resolve(file))
  const files = options.ifExists
    ? resolvedCandidates.filter(file => fileExists(file))
    : resolvedCandidates
  if (files.length === 0) {
    throw new Error('No Windows PE binaries found to sign.')
  }

  const verifiedInputs: Array<{ file: string; arch: PeArch }> = []
  for (const file of files) {
    if (!fileExists(file)) {
      throw new Error(`Missing Windows PE binary: ${file}.`)
    }
    const arch = assertPeArchitecture(readFile(file), options.arch)
    verifiedInputs.push({ file, arch })
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      skippedCount: 0,
      dedupedCount: 0,
      files: verifiedInputs.map(entry => ({
        ...entry,
        sha256: createHash('sha256').update(readFile(entry.file)).digest('hex'),
      })),
    }
  }

  if (platform !== 'win32') {
    throw new Error('Windows Authenticode signing requires win32.')
  }

  let state: WindowsSigningState = 'idle'
  const config = readAzureSigningConfig(env)
  const expectedSubject =
    options.subject?.trim() || env['AZURE_SIGNING_EXPECTED_SUBJECT']?.trim()
  const folder = mkdtempSync(path.join(tmpdir(), 'pulk-win-sign-'))

  try {
    state = transitionState(state, 'tooling')
    const tools = await installTools(folder, request)
    let skippedCount = 0
    let dedupedCount = 0
    const remaining: Array<{ file: string; arch: PeArch }> = []

    for (const entry of verifiedInputs) {
      if (!options.force && hasPeAuthenticodeEntry(readFile(entry.file))) {
        try {
          const verifyOutput = execute(
            tools.signtool,
            ['verify', '/pa', '/all', '/tw', '/v', entry.file],
            {
              env,
              encoding: 'utf8',
              stdio: 'pipe',
              timeout: 60_000,
            },
          )
          inspect(String(verifyOutput), expectedSubject)
          skippedCount += 1
          continue
        } catch {}
      }
      remaining.push(entry)
    }

    if (remaining.length > 0) {
      const digestGroups = new Map<string, Array<{ file: string; arch: PeArch }>>()
      for (const entry of remaining) {
        const digest = createHash('sha256')
          .update(readFile(entry.file))
          .digest('hex')
        const group = digestGroups.get(digest) ?? []
        group.push(entry)
        digestGroups.set(digest, group)
      }

      const metadataPath = path.join(folder, 'metadata.json')
      const tokenPath = path.join(folder, 'identity.jwt')
      writeFileSync(metadataPath, JSON.stringify(buildSigningMetadata(config)))
      writeFileSync(tokenPath, await requestGitHubOidcToken(env, request), {
        mode: 0o600,
      })

      const signingEnv: NodeJS.ProcessEnv = {
        ...env,
        AZURE_TENANT_ID: config.tenantId,
        AZURE_CLIENT_ID: config.clientId,
        AZURE_FEDERATED_TOKEN_FILE: tokenPath,
        AZURE_AUTHORITY_HOST: 'https://login.microsoftonline.com/',
        DOTNET_ROOT: tools.dotnet,
        DOTNET_ROOT_X64: tools.dotnet,
      }

      state = transitionState(state, 'signing')
      for (const group of digestGroups.values()) {
        const primary = group[0]!
        execute(
          tools.signtool,
          buildSignToolArgs(primary.file, tools.dlib, metadataPath),
          {
            env: signingEnv,
            stdio: 'pipe',
            timeout: 180_000,
          },
        )
        for (let i = 1; i < group.length; i += 1) {
          copyFileSync(primary.file, group[i]!.file)
          dedupedCount += 1
        }
      }
    }

    state = transitionState(state, 'verifying')
    const signedFiles: Array<{ file: string; arch: PeArch; sha256: string }> =
      []
    for (const { file, arch } of verifiedInputs) {
      const verifyOutput = execute(
        tools.signtool,
        ['verify', '/pa', '/all', '/tw', '/v', file],
        {
          env,
          encoding: 'utf8',
          stdio: 'pipe',
          timeout: 60_000,
        },
      )
      inspect(String(verifyOutput), expectedSubject)
      signedFiles.push({
        file,
        arch,
        sha256: createHash('sha256').update(readFile(file)).digest('hex'),
      })
    }
    state = transitionState(state, 'done')
    return {
      ok: true,
      dryRun: false,
      skippedCount,
      dedupedCount,
      files: signedFiles,
    }
  } catch (error) {
    transitionState(state, 'failed')
    throw error
  } finally {
    try {
      rmSync(path.join(folder, 'identity.jwt'), { force: true })
    } catch {}
    try {
      rmSync(folder, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 200,
      })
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
    'Sign Windows PE binaries (.exe, .node, .dll) with Azure Artifact Signing and GitHub OIDC',
  help: 'Usage: node .pulk/scripts/windows/sign.mts [--arch <x64|arm64>] [--subject <dn>] [--force] [--if-exists] [--dry-run] [--json] <file...>',
  json: 'native',
  intents: ['sign windows pe binaries with azure artifact signing'],
  mutates: true,
  replaces: ['signtool sign'],
  recipes: [
    {
      intent: 'dry-run windows pe signing',
      args: ['--dry-run', '--if-exists', '--json', 'dist/app.exe'],
      mutates: false,
      describe: 'Preview Windows PE signing without invoking SignTool',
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

  let arch: PeArch | undefined
  let subject: string | undefined
  let force = false
  let ifExists = false
  let dryRun = false
  let json = false
  const files: string[] = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--arch' && argv[i + 1]) {
      const val = argv[i + 1]!
      if (val !== 'x64' && val !== 'arm64') {
        throw new Error(`Invalid --arch "${val}". Expected x64 or arm64.`)
      }
      arch = val
      i += 1
    } else if (arg === '--subject' && argv[i + 1]) {
      subject = argv[i + 1]!
      i += 1
    } else if (arg === '--force') {
      force = true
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

  const result = await signWindowsBinaries(files, {
    arch,
    subject,
    force,
    ifExists,
    dryRun,
  })
  if (json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    for (const entry of result.files) {
      const line = `Signed ${path.basename(entry.file)} (${entry.arch}) sha256:${entry.sha256}`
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

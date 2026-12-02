/**
 * @file Shared download, hashing, and ORAS GHCR publishing helpers for CI
 *   snapshot workflows.
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'

export const LINUX_ORAS_ASSET = 'oras_1.3.0_linux_amd64.tar.gz'
export const LINUX_ORAS_SHA =
  '6cdc692f929100feb08aa8de584d02f7bcc30ec7d88bc2adc2054d782db57c64'

export function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function sha512SriFile(filePath: string): string {
  const b64 = createHash('sha512')
    .update(readFileSync(filePath))
    .digest('base64')
  return `sha512-${b64}`
}

export function execOrThrow(
  cmd: string,
  args: readonly string[],
  opts: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    input?: string
    capture?: boolean
  } = {},
): string {
  const res = spawnSync(cmd, [...args], {
    cwd: opts.cwd,
    env: opts.env,
    input: opts.input,
    encoding: 'utf8',
    stdio: [
      opts.input !== undefined ? 'pipe' : 'ignore',
      opts.capture ? 'pipe' : 'inherit',
      'pipe',
    ],
  })
  if (res.status !== 0) {
    throw new Error(
      `${cmd} ${args.join(' ')} failed (exit ${res.status ?? 1}): ${(res.stderr ?? '').trim()}`,
    )
  }
  return res.stdout ?? ''
}

export function findFirstFile(
  dir: string,
  targetName: string,
): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      const hit = findFirstFile(full, targetName)
      if (hit) {
        return hit
      }
    } else if (entry.name === targetName) {
      return full
    }
  }
  return undefined
}

export function findFirstDir(
  dir: string,
  targetName: string,
): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.name === targetName) {
      return full
    }
    const hit = findFirstDir(full, targetName)
    if (hit) {
      return hit
    }
  }
  return undefined
}

export async function downloadFile(url: string, dest: string): Promise<void> {
  let lastError: unknown
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch(url)
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} downloading ${url}`)
      }
      const buf = Buffer.from(await res.arrayBuffer())
      writeFileSync(dest, buf)
      return
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

export async function ensureOrasBinary(
  tempDir: string,
  asset = LINUX_ORAS_ASSET,
  expectedSha = LINUX_ORAS_SHA,
): Promise<string> {
  const probe = spawnSync('oras', ['version'], { stdio: 'ignore' })
  if (probe.status === 0) {
    return 'oras'
  }
  const archivePath = path.join(tempDir, asset)
  await downloadFile(
    `https://github.com/oras-project/oras/releases/download/v1.3.0/${asset}`,
    archivePath,
  )
  const actual = sha256File(archivePath)
  if (actual !== expectedSha) {
    throw new Error(
      `ORAS SHA-256 mismatch: expected ${expectedSha}, got ${actual}`,
    )
  }
  if (asset.endsWith('.zip')) {
    execOrThrow('7z', ['x', '-y', asset, 'oras.exe'], { cwd: tempDir })
    return path.join(tempDir, 'oras.exe')
  }
  execOrThrow('tar', ['-xzf', asset, '-C', '.', 'oras'], { cwd: tempDir })
  return path.join(tempDir, 'oras')
}

export function orasLoginAndPush(options: {
  orasBin: string
  tempDir: string
  tag: string
  archive: string
  mediaType: string
  env?: Readonly<Record<string, string | undefined>>
}): { skipped: boolean; tag: string } {
  const env = options.env ?? process.env
  execOrThrow(
    options.orasBin,
    [
      'login',
      'ghcr.io',
      '--username',
      env['GH_ACTOR'] ?? '',
      '--password-stdin',
    ],
    { input: env['GH_TOKEN'] ?? '' },
  )
  const probe = spawnSync(options.orasBin, ['manifest', 'fetch', options.tag], {
    stdio: 'ignore',
  })
  if (probe.status === 0) {
    console.log(`Already published: ${options.tag}`)
    return { skipped: true, tag: options.tag }
  }
  execOrThrow(
    options.orasBin,
    [
      'push',
      '--artifact-type',
      'application/vnd.pulk.security-tool.v1',
      '--annotation',
      'org.opencontainers.image.title=Pulk security tools',
      '--annotation',
      'org.opencontainers.image.description=Pre-built, SHA-256-verified security scanner archives (zizmor, SkillSpector, jactionlint, AgentShield) for Pulk.',
      '--annotation',
      `org.opencontainers.image.revision=${env['GITHUB_SHA'] ?? ''}`,
      options.tag,
      `${options.archive}:${options.mediaType}`,
    ],
    { cwd: options.tempDir },
  )
  return { skipped: false, tag: options.tag }
}

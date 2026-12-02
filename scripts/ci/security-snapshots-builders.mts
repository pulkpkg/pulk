/**
 * @file Builder helpers for SkillSpector and AgentShield security tool
 *   snapshots published to GHCR.
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import {
  downloadFile,
  ensureOrasBinary,
  execOrThrow,
  findFirstDir,
  findFirstFile,
  orasLoginAndPush,
  sha256File,
  sha512SriFile,
} from './oras-helpers.mts'

export async function publishAgentShield(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ skipped: boolean; tag: string }> {
  const tempDir = env['RUNNER_TEMP'] ?? os.tmpdir()
  const repo = env['REPOSITORY'] ?? ''
  const ext = JSON.parse(
    readFileSync('.pulk/scripts/setup/security/external-tools.json', 'utf8'),
  ) as { tools: { agentshield: { version: string } } }
  const version = ext.tools.agentshield.version
  const archive = `agentshield-${version}.tar.gz`
  const work = path.join(tempDir, 'agentshield-pkg')
  mkdirSync(work, { recursive: true })
  execOrThrow('npm', [
    '--prefix',
    work,
    'install',
    '--no-save',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    `ecc-agentshield@${version}`,
  ])
  if (!existsSync(path.join(work, 'node_modules/.bin/agentshield'))) {
    throw new Error('agentshield binary missing after npm install')
  }
  const tarOut = spawnSync(
    'tar',
    [
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-C',
      'agentshield-pkg',
      '-czf',
      archive,
      'node_modules',
    ],
    { cwd: tempDir, env: { ...process.env, GZIP: '-n' }, stdio: 'inherit' },
  )
  if (tarOut.status !== 0) {
    throw new Error(`tar failed (exit ${tarOut.status ?? 1})`)
  }
  const sha = sha256File(path.join(tempDir, archive))
  console.log(`archive=${archive} sha256=${sha}`)
  const orasBin = await ensureOrasBinary(tempDir)
  return orasLoginAndPush({
    orasBin,
    tempDir,
    tag: `${repo}:agentshield-universal-${sha}`,
    archive,
    mediaType: 'application/gzip',
    env,
  })
}

export async function buildSkillspectorSnapshot(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ archive: string; sha256: string }> {
  const tempDir = env['RUNNER_TEMP'] ?? os.tmpdir()
  const platform = env['PLATFORM'] ?? ''
  const archive = env['ARCHIVE'] ?? ''
  const ext = JSON.parse(
    readFileSync('.pulk/scripts/setup/security/external-tools.json', 'utf8'),
  ) as {
    tools: {
      uv: {
        version: string
        tag?: string
        platforms: Record<string, { asset: string; integrity: string }>
      }
    }
  }
  const uv = ext.tools.uv
  let uvBin = 'uv'
  const uvCheck = spawnSync('uv', ['--version'], { encoding: 'utf8' })
  if (
    uvCheck.status !== 0 ||
    !(uvCheck.stdout ?? '').includes(`uv ${uv.version}`)
  ) {
    const platSpec = uv.platforms[platform]
    if (!platSpec) {
      throw new Error(`Unsupported uv platform: ${platform}`)
    }
    const uvArchive = path.join(tempDir, platSpec.asset)
    await downloadFile(
      `https://github.com/astral-sh/uv/releases/download/${uv.tag ?? uv.version}/${platSpec.asset}`,
      uvArchive,
    )
    const actualSri = sha512SriFile(uvArchive)
    if (actualSri !== platSpec.integrity) {
      throw new Error(
        `uv SRI mismatch: expected ${platSpec.integrity}, got ${actualSri}`,
      )
    }
    const uvDir = path.join(tempDir, 'uv-bin')
    mkdirSync(uvDir, { recursive: true })
    if (platSpec.asset.endsWith('.zip')) {
      execOrThrow('7z', ['x', '-y', uvArchive], { cwd: uvDir })
    } else {
      execOrThrow('tar', ['-xzf', platSpec.asset, '-C', 'uv-bin'], {
        cwd: tempDir,
      })
    }
    const found = findFirstFile(
      uvDir,
      platSpec.asset.endsWith('.zip') ? 'uv.exe' : 'uv',
    )
    if (!found) {
      throw new Error('Could not locate extracted uv binary')
    }
    uvBin = found
  }

  const project = '.pulk/scripts/setup/security/skillspector'
  const venv = path.join(tempDir, 'skillspector-venv')
  execOrThrow(
    uvBin,
    ['sync', '--locked', '--python', '3.13', '--project', project],
    {
      env: { ...process.env, UV_PROJECT_ENVIRONMENT: venv },
    },
  )
  const site = findFirstDir(venv, 'site-packages')
  if (!site) {
    throw new Error('Could not locate site-packages in skillspector venv')
  }
  const patchPath = path.resolve(project, 'reuse-text-views.patch')
  execOrThrow('git', ['-C', site, 'apply', '--check', '-p2', patchPath])
  execOrThrow('git', ['-C', site, 'apply', '-p2', patchPath])
  execOrThrow('tar', ['-C', 'skillspector-venv', '-czf', archive, '.'], {
    cwd: tempDir,
  })
  const sha256 = sha256File(path.join(tempDir, archive))
  console.log(`archive=${archive} sha256=${sha256}`)
  return { archive, sha256 }
}

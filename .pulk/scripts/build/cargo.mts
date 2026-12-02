import { readFileSync } from 'node:fs'
import path from 'node:path'
import { normalizePath } from '../paths/normalize.mts'
import {
  getCurrentPlatform,
  installTool,
  pickPlatformEntry,
} from '../external-tools/manager.mts'
import {
  isGhAssetOrigin,
  parseToolsConfig,
} from '../lib/external-tools-schema.mts'
import { resolveSetupToolsManifest } from '../external-tools/shared.mts'
import { getScriptLogger } from '../process/script-output.mts'
import { resolveCargoBlazeInvocation } from './blaze.mts'

export interface CargoBuildInvocation {
  bin: string
  args: string[]
  engine: 'mbx' | 'cargo' | 'blaze'
  env: NodeJS.ProcessEnv
}

export interface CargoBuildConfig {
  repoRoot: string
  env: NodeJS.ProcessEnv
  mode?: 'dev' | 'prod' | undefined
}

function wrapperUsesSccache(env: NodeJS.ProcessEnv): boolean {
  return [
    env['RUSTC_WRAPPER'],
    env['CARGO_BUILD_RUSTC_WRAPPER'],
    env['RUSTC_WORKSPACE_WRAPPER'],
  ].some(value => {
    if (!value) {
      return false
    }
    const normalized = normalizePath(value).replace(/\/+$/u, '')
    const basename = normalized.split('/').at(-1)?.toLowerCase()
    return basename === 'sccache' || basename === 'sccache.exe'
  })
}

function cargoEnvironment(
  env: NodeJS.ProcessEnv,
  engine: 'mbx' | 'cargo',
): NodeJS.ProcessEnv {
  const result = { ...env }
  if (engine === 'mbx') {
    result['MBX_INCREMENTAL'] = '1'
    result['MBX_EAGER_INCREMENTAL'] = '0'
    result['MBX_LEARNED_INCREMENTAL'] = '0'
  }
  if (wrapperUsesSccache(env)) {
    result['SCCACHE_IDLE_TIMEOUT'] ??= '0'
  }
  return result
}

function cargoFallback(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): CargoBuildInvocation {
  return {
    __proto__: null,
    bin: 'cargo',
    args: [...args],
    engine: 'cargo',
    env: cargoEnvironment(env, 'cargo'),
  } as CargoBuildInvocation
}

async function resolveCargoLinkerEnv(
  toolsConfig: ReturnType<typeof parseToolsConfig>,
  platform: ReturnType<typeof getCurrentPlatform>,
  env: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  if (platform === 'win32-x64') {
    if (env['CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER']) {
      return env
    }
    return {
      ...env,
      CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER: 'rust-lld',
    }
  }
  const linuxRustflagsKey =
    platform === 'linux-x64'
      ? 'CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS'
      : platform === 'linux-arm64'
        ? 'CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_RUSTFLAGS'
        : undefined
  if (!linuxRustflagsKey) {
    return env
  }
  const moldTool = toolsConfig.tools['mold']
  if (
    !moldTool ||
    !isGhAssetOrigin(moldTool) ||
    !pickPlatformEntry(moldTool.platforms, platform)
  ) {
    return env
  }
  const installed = await installTool('mold', moldTool)
  if (!installed.success || !installed.binPath) {
    return env
  }
  const moldDir = path.dirname(installed.binPath)
  const currentPath = env['PATH'] ?? ''
  const nextEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: currentPath ? `${moldDir}${path.delimiter}${currentPath}` : moldDir,
  }
  if (!nextEnv[linuxRustflagsKey]) {
    nextEnv[linuxRustflagsKey] =
      `-C link-arg=-fuse-ld=mold -C link-arg=-B${moldDir}`
  }
  return nextEnv
}

export async function resolveCargoBuildInvocation(
  args: readonly string[],
  config: CargoBuildConfig,
): Promise<CargoBuildInvocation> {
  const configPath = resolveSetupToolsManifest(config.repoRoot)
  const raw: unknown = JSON.parse(readFileSync(configPath, 'utf8'))
  const toolsConfig = parseToolsConfig(raw)
  const tool = toolsConfig.tools['mbx']
  if (!tool || !isGhAssetOrigin(tool) || !tool.version) {
    throw new Error(
      'MBX pin is invalid. Where: .pulk/scripts/setup/external-tools.json. Saw no versioned GitHub asset for mbx; wanted one pinned installer entry. Fix: repair the canonical MBX tool entry before building.',
    )
  }

  const platform = getCurrentPlatform()
  const linkerEnv = await resolveCargoLinkerEnv(
    toolsConfig,
    platform,
    config.env,
  )
  if (!pickPlatformEntry(tool.platforms, platform)) {
    getScriptLogger().warn(
      `MBX has no asset for ${platform}; using Cargo fallback.`,
    )
    return cargoFallback(args, linkerEnv)
  }
  const installed = await installTool('mbx', tool)
  if (!installed.success || !installed.binPath) {
    throw new Error(
      `MBX installation failed. Where: ${platform}. Saw ${installed.error ?? 'no executable path'}; wanted the pinned MBX executable. Fix: repair the MBX tool installation before building.`,
    )
  }
  const blaze = await resolveCargoBlazeInvocation(
    args,
    { ...config, env: linkerEnv, mode: config.mode ?? 'dev' },
    installed.binPath,
  )
  if (blaze) {
    return {
      __proto__: null,
      ...blaze,
      env: cargoEnvironment(blaze.env, 'mbx'),
    } as CargoBuildInvocation
  }
  return {
    __proto__: null,
    bin: installed.binPath,
    args: [...args],
    engine: 'mbx',
    env: cargoEnvironment(linkerEnv, 'mbx'),
  } as CargoBuildInvocation
}

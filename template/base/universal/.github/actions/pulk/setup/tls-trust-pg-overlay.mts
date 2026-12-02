import process from 'node:process'
import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { inspectTlsEnvironment } from '../../../../../../../.pulk/scripts/process/tls-policy.mts'
import { isGuardTlsWrapperEnvironment } from '../../../../../../../.pulk/scripts/setup/tls/trust/wrapper.mts'
import { CA_SOURCE_KEYS } from '../../../../../../../.pulk/scripts/setup/tls/trust/bundles.mts'
import {
  createRuntimeTlsTrust,
  reuseRuntimeTlsTrust,
  validateGuardTlsInputBundles,
  TLS_RUNTIME_CA_KEY,
  TLS_RUNTIME_DIRECTORY_KEY,
} from '../../../../../../../.pulk/scripts/setup/tls/trust/runtime-bundles.mts'
import {
  getTlsTrustRootPath,
  TLS_GUARD_BUNDLE_KEYS,
} from '../../../../../../../.pulk/scripts/paths/tls-trust.mts'
import { hasPrivateTlsPermissions } from '../../../../../../../.pulk/scripts/setup/tls/trust/permissions.mts'

const GUARD_BUNDLE_KEYS = TLS_GUARD_BUNDLE_KEYS

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`
}

export function guardTlsBashEnvContents(helperPath: string): string {
  const command = `${shellQuote(process.execPath)} ${shellQuote(helperPath)} --shell`
  return [
    `if ! PULK_TLS_TRUST_EXPORTS="$(${command})"; then`,
    '  exit 1',
    'fi',
    'eval "$PULK_TLS_TRUST_EXPORTS"',
    'unset PULK_TLS_TRUST_EXPORTS',
    '',
  ].join('\n')
}

export async function guardTlsRuntimeDirectoryRoot(
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const runnerTemp = env['RUNNER_TEMP']
  if (!runnerTemp || !path.isAbsolute(runnerTemp)) {
    throw new Error('Pulk Guard requires an absolute RUNNER_TEMP path.')
  }
  const runnerPath = path.resolve(runnerTemp)
  const runnerInfo = await lstat(runnerPath)
  if (
    !runnerInfo.isDirectory() ||
    runnerInfo.isSymbolicLink() ||
    (await realpath(runnerPath)) !== runnerPath
  ) {
    throw new Error('Pulk Guard RUNNER_TEMP is not a real directory.')
  }
  const root = getTlsTrustRootPath(runnerPath)
  const rootInfo = await lstat(root)
  if (
    !rootInfo.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    !hasPrivateTlsPermissions(rootInfo.mode) ||
    (await realpath(root)) !== root
  ) {
    throw new Error('Pulk Guard TLS state directory is not private.')
  }
  return root
}

export function validateGuardTlsRuntimeMarkerPair(
  env: NodeJS.ProcessEnv,
): void {
  if (
    Boolean(env[TLS_RUNTIME_DIRECTORY_KEY]) !== Boolean(env[TLS_RUNTIME_CA_KEY])
  ) {
    throw new Error('TLS runtime trust markers are incomplete; rerun setup.')
  }
}

export function guardTlsEnvironmentLines(config: {
  bundlePaths: Record<string, string>
  emptyDirectoryPath: string
  bash: boolean
  bashEnvPath: string
  statePath: string
  env: NodeJS.ProcessEnv
  nodeOptions?: string | undefined
}): string[] {
  const values = {
    ...Object.fromEntries(
      CA_SOURCE_KEYS.map(key => [
        key,
        config.bash
          ? (config.env[key] ?? config.bundlePaths[key]!)
          : config.bundlePaths[key]!,
      ]),
    ),
    SSL_CERT_DIR: config.emptyDirectoryPath,
    GIT_SSL_CAPATH: config.emptyDirectoryPath,
    ...(config.nodeOptions ? { NODE_OPTIONS: config.nodeOptions } : {}),
    BASH_ENV: config.bashEnvPath,
    PULK_TLS_TRUST_STATE: config.statePath,
    [TLS_RUNTIME_DIRECTORY_KEY]: config.env[TLS_RUNTIME_DIRECTORY_KEY] ?? '',
    [TLS_RUNTIME_CA_KEY]: config.env[TLS_RUNTIME_CA_KEY] ?? '',
    ...(config.bash && config.env[TLS_RUNTIME_DIRECTORY_KEY]
      ? {
          [TLS_RUNTIME_DIRECTORY_KEY]: config.env[TLS_RUNTIME_DIRECTORY_KEY],
          [TLS_RUNTIME_CA_KEY]: config.env[TLS_RUNTIME_CA_KEY] ?? '',
        }
      : {}),
  }
  return Object.entries(values).map(([key, value]) =>
    config.bash ? `export ${key}=${shellQuote(value)}` : `${key}=${value}`,
  )
}

export async function resolveGuardTlsOverlay(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  emptyDirectoryPath: string,
  runtimeDirectoryRoot: string,
): Promise<NodeJS.ProcessEnv> {
  if (!isGuardTlsWrapperEnvironment(env)) {
    return env
  }
  const source = env['NODE_EXTRA_CA_CERTS']
  if (!env[TLS_RUNTIME_DIRECTORY_KEY] && env[TLS_RUNTIME_CA_KEY]) {
    throw new Error(
      'Pulk Guard runtime trust markers are incomplete; restart the wrapped command.',
    )
  }
  const runtimeEnv = env[TLS_RUNTIME_DIRECTORY_KEY]
    ? await reuseRuntimeTlsTrust(env, bundlePaths, {
        allowGuardOverlay: true,
        allowedDirectoryRoot: runtimeDirectoryRoot,
      })
    : undefined
  if (env[TLS_RUNTIME_DIRECTORY_KEY] && !runtimeEnv) {
    throw new Error(
      'Pulk Guard runtime trust changed; restart the wrapped command.',
    )
  }
  if (
    !env[TLS_RUNTIME_DIRECTORY_KEY] &&
    !env[TLS_RUNTIME_CA_KEY] &&
    CA_SOURCE_KEYS.every(key => env[key] === bundlePaths[key]) &&
    env['SSL_CERT_DIR'] === emptyDirectoryPath &&
    env['GIT_SSL_CAPATH'] === emptyDirectoryPath
  ) {
    return env
  }
  if (!source) {
    throw new Error(
      'Pulk Guard CA source is missing; restart the wrapped command.',
    )
  }
  const runtimeCaSource = env[TLS_RUNTIME_CA_KEY]
  const runtimeAlreadyNormalized = Boolean(
    runtimeEnv &&
    source === runtimeEnv['NODE_EXTRA_CA_CERTS'] &&
    CA_SOURCE_KEYS.every(key => env[key] === runtimeEnv[key]),
  )
  if (runtimeAlreadyNormalized) {
    return runtimeEnv!
  }
  if (
    Object.values(bundlePaths).includes(source) ||
    (runtimeCaSource && source !== runtimeCaSource)
  ) {
    throw new Error(
      'Pulk Guard CA source changed after runtime trust setup; restart the wrapped command.',
    )
  }
  const proxyBundle = env['SSL_CERT_FILE']
  if (
    !proxyBundle ||
    proxyBundle === source ||
    Object.values(bundlePaths).includes(proxyBundle)
  ) {
    throw new Error(
      'Pulk Guard CA bundle does not match its filtered source; restart the wrapped command.',
    )
  }
  for (const key of CA_SOURCE_KEYS) {
    if (
      key !== 'NODE_EXTRA_CA_CERTS' &&
      !(GUARD_BUNDLE_KEYS as readonly string[]).includes(key)
    ) {
      if (env[key] !== bundlePaths[key] && env[key] !== runtimeEnv?.[key]) {
        throw new Error(
          `${key} changed during Pulk Guard wrapping; restart the wrapped command.`,
        )
      }
    }
    if (!bundlePaths[key]) {
      throw new Error(`TLS state is missing ${key}; rerun the setup action.`)
    }
  }
  if (!runtimeEnv) {
    await validateGuardTlsInputBundles(env, bundlePaths, source)
  }
  if (
    env['SSL_CERT_DIR'] !== emptyDirectoryPath ||
    env['GIT_SSL_CAPATH'] !== emptyDirectoryPath
  ) {
    throw new Error(
      'TLS CA directories changed during Pulk Guard wrapping; restart the wrapped command.',
    )
  }
  const inspectionEnv = {
    ...env,
    NODE_EXTRA_CA_CERTS: bundlePaths['NODE_EXTRA_CA_CERTS'],
    ...Object.fromEntries(
      GUARD_BUNDLE_KEYS.map(key => [key, bundlePaths[key]]),
    ),
  }
  const inspection = inspectTlsEnvironment(inspectionEnv, {
    platform: process.platform,
    execArgv: process.execArgv,
    controlledSslCertDir: emptyDirectoryPath,
  })
  if (!inspection.ok) {
    throw new Error([...inspection.conflicts, ...inspection.errors].join(' '))
  }
  const normalizedEnv =
    runtimeEnv ??
    (await createRuntimeTlsTrust(env, bundlePaths, source, {
      directoryRoot: runtimeDirectoryRoot,
    }))
  return normalizedEnv
}

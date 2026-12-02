import crypto from 'node:crypto'
import process from 'node:process'
import { lstat, mkdtemp, realpath, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { hasPrivateTlsPermissions } from './permissions.mts'
import { buildTlsBundles, readTlsTrustFile } from './bundles.mts'
import { cleanupRuntimeTlsTrust } from './cleanup.mts'
import { filterTlsCertificates } from '../../../process/tls-policy.mts'
import {
  getTlsRuntimeDirectoryPrefix,
  TLS_GUARD_BUNDLE_KEYS,
} from '../../../paths/tls-trust.mts'
import { isGuardTlsWrapperEnvironment } from './wrapper.mts'

export const TLS_RUNTIME_DIRECTORY_KEY = 'PULK_TLS_TRUST_RUNTIME_DIRECTORY'
export const TLS_RUNTIME_CA_KEY = 'PULK_TLS_TRUST_RUNTIME_CA_SOURCE'

function certificatesMatch(actualPem: string, expectedPem: string): boolean {
  const actual = filterTlsCertificates(actualPem)
  if (actual.rejectedFingerprints.length) {
    return false
  }
  const actualCertificates = [
    ...new Set(actual.certificates.map(tlsCertificateIdentity)),
  ].toSorted()
  const expectedCertificates = [
    ...new Set(
      filterTlsCertificates(expectedPem).certificates.map(
        tlsCertificateIdentity,
      ),
    ),
  ].toSorted()
  return (
    actualCertificates.length === expectedCertificates.length &&
    actualCertificates.every(
      (certificate, index) => certificate === expectedCertificates[index],
    )
  )
}

function tlsCertificateIdentity(pem: string): string {
  return new crypto.X509Certificate(pem).fingerprint256
}

function certificateIdentities(pem: string): string[] {
  return [
    ...new Set(
      filterTlsCertificates(pem).certificates.map(tlsCertificateIdentity),
    ),
  ].toSorted()
}

export async function validateGuardTlsInputBundles(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  caSource: string,
  runtimeBundlePaths: Record<string, string> = {},
): Promise<void> {
  const referencePem = await readGuardTlsReferenceBundle(
    env,
    bundlePaths,
    caSource,
    runtimeBundlePaths,
  )
  const expected = certificateIdentities(referencePem)
  await validateGuardTlsInputBundlePaths(
    env,
    bundlePaths,
    runtimeBundlePaths,
    expected,
  )
}

async function readGuardTlsReferenceBundle(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  caSource: string,
  runtimeBundlePaths: Record<string, string>,
): Promise<string> {
  const referencePath = env['SSL_CERT_FILE']
  if (
    !referencePath ||
    referencePath === caSource ||
    Object.values(bundlePaths).includes(referencePath) ||
    Object.values(runtimeBundlePaths).includes(referencePath)
  ) {
    throw new Error(
      'Pulk Guard CA bundle does not match its filtered source; restart the wrapped command.',
    )
  }
  const referenceInfo = await lstat(referencePath)
  if (
    !referenceInfo.isFile() ||
    referenceInfo.isSymbolicLink() ||
    (process.platform !== 'win32' && (referenceInfo.mode & 0o022) !== 0)
  ) {
    throw new Error(
      'Pulk Guard CA bundle has unsafe permissions or type; restart the wrapped command.',
    )
  }
  const referencePem = await readTlsTrustFile(referencePath)
  const reference = filterTlsCertificates(referencePem)
  const source = filterTlsCertificates(await readTlsTrustFile(caSource))
  if (
    source.certificates.length !== 1 ||
    source.rejectedFingerprints.length ||
    !reference.certificates.some(
      pem =>
        tlsCertificateIdentity(pem) ===
        tlsCertificateIdentity(source.certificates[0]!),
    )
  ) {
    throw new Error(
      'Pulk Guard CA bundle does not contain its allowed source; restart the wrapped command.',
    )
  }
  return referencePem
}

async function validateGuardTlsInputBundlePaths(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  runtimeBundlePaths: Record<string, string>,
  expected: string[],
): Promise<void> {
  for (const key of TLS_GUARD_BUNDLE_KEYS) {
    if (key === 'SSL_CERT_FILE') {
      continue
    }
    const value = env[key]
    if (
      !value ||
      value === bundlePaths[key] ||
      value === runtimeBundlePaths[key]
    ) {
      continue
    }
    if (!(await tlsInputBundleMatches(value, expected))) {
      throw new Error(
        `Pulk Guard ${key} bundle does not match its filtered source; restart the wrapped command.`,
      )
    }
  }
}

async function tlsInputBundleMatches(
  file: string,
  expected: string[],
): Promise<boolean> {
  try {
    const info = await lstat(file)
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      (process.platform !== 'win32' && (info.mode & 0o022) !== 0)
    ) {
      return false
    }
    const actual = certificateIdentities(await readTlsTrustFile(file))
    return (
      actual.length === expected.length &&
      actual.every((value, index) => value === expected[index])
    )
  } catch {
    return false
  }
}

export async function tlsTrustBundleMatches(
  file: string,
  expectedPem: string,
): Promise<boolean> {
  try {
    const info = await lstat(file)
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      !hasPrivateTlsPermissions(info.mode)
    ) {
      return false
    }
    return certificatesMatch(await readTlsTrustFile(file), expectedPem)
  } catch {
    return false
  }
}

async function buildRuntimeTlsBundles(
  caSource: string,
  bundlePaths: Record<string, string>,
  directory: string,
) {
  const ca = filterTlsCertificates(await readTlsTrustFile(caSource))
  if (ca.certificates.length !== 1 || ca.rejectedFingerprints.length) {
    throw new Error(
      'Pulk Guard runtime source must contain one allowed CA certificate.',
    )
  }
  return await buildTlsBundles({
    env: { ...bundlePaths, PG_CA_CERT_PATH: caSource },
    homeDir: os.homedir(),
    state: undefined,
    trustDirectory: directory,
  })
}

export async function createRuntimeTlsTrust(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  caSource: string,
  options: { directoryRoot?: string | undefined } = {},
): Promise<NodeJS.ProcessEnv> {
  const directory = await mkdtemp(
    getTlsRuntimeDirectoryPrefix(options.directoryRoot ?? os.tmpdir()),
  )
  try {
    const built = await buildRuntimeTlsBundles(caSource, bundlePaths, directory)
    for (const [name, file] of Object.entries(built.bundlePaths)) {
      await writeFile(file, built.bundles[name]!, { mode: 0o600, flag: 'wx' })
    }
    return {
      ...env,
      ...built.bundlePaths,
      [TLS_RUNTIME_DIRECTORY_KEY]: directory,
      [TLS_RUNTIME_CA_KEY]: caSource,
    }
  } catch (error) {
    cleanupRuntimeTlsTrust(directory, {
      allowedDirectoryRoot: options.directoryRoot,
    })
    throw error
  }
}

export async function runtimeTlsTrustReady(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  options: { allowedDirectoryRoot?: string | undefined } = {},
): Promise<boolean> {
  const directory = env[TLS_RUNTIME_DIRECTORY_KEY]
  if (!directory) {
    return (
      !env[TLS_RUNTIME_CA_KEY] &&
      Object.entries(bundlePaths).every(([key, file]) => env[key] === file)
    )
  }
  return (await reuseRuntimeTlsTrust(env, bundlePaths, options)) !== undefined
}

export async function reuseRuntimeTlsTrust(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  options: {
    allowGuardOverlay?: boolean | undefined
    allowedDirectoryRoot?: string | undefined
  } = {},
): Promise<NodeJS.ProcessEnv | undefined> {
  const directory = env[TLS_RUNTIME_DIRECTORY_KEY]
  if (!directory) {
    return undefined
  }
  try {
    if (
      !(await runtimeTlsDirectoryIsSafe(directory, {
        allowedDirectoryRoot: options.allowedDirectoryRoot,
      }))
    ) {
      return undefined
    }
    const caSource = env[TLS_RUNTIME_CA_KEY]
    if (!caSource) {
      return undefined
    }
    const built = await buildRuntimeTlsBundles(caSource, bundlePaths, directory)
    const runtimeEnv = { ...env, ...built.bundlePaths }
    const guardOverlayMatches = guardTlsOverlayMatches(
      env,
      bundlePaths,
      caSource,
      built.bundlePaths,
      { allowGuardOverlay: options.allowGuardOverlay },
    )
    if (guardOverlayMatches) {
      await validateGuardTlsInputBundles(
        env,
        bundlePaths,
        caSource,
        built.bundlePaths,
      )
    }
    if (
      !(await runtimeTlsBundlesMatch(env, bundlePaths, built, {
        caSource,
        guardOverlayMatches,
      }))
    ) {
      return undefined
    }
    return runtimeEnv
  } catch {
    return undefined
  }
}

async function runtimeTlsDirectoryIsSafe(
  directory: string,
  options: { allowedDirectoryRoot?: string | undefined } = {},
): Promise<boolean> {
  const opts = { __proto__: null, ...options } as typeof options
  const { allowedDirectoryRoot } = opts
  const info = await lstat(directory)
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    !hasPrivateTlsPermissions(info.mode)
  ) {
    return false
  }
  if (!allowedDirectoryRoot) {
    return true
  }
  const root = path.resolve(allowedDirectoryRoot)
  const directoryPath = path.resolve(directory)
  const rootInfo = await lstat(root)
  return (
    rootInfo.isDirectory() &&
    !rootInfo.isSymbolicLink() &&
    hasPrivateTlsPermissions(rootInfo.mode) &&
    path.dirname(directoryPath) === root &&
    (await realpath(root)) === root &&
    (await realpath(directoryPath)) === directoryPath
  )
}

function guardTlsOverlayMatches(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  caSource: string,
  runtimeBundlePaths: Record<string, string>,
  options: { allowGuardOverlay?: boolean | undefined } = {},
): boolean {
  const opts = { __proto__: null, ...options } as typeof options
  const { allowGuardOverlay } = opts
  const proxyBundlePath = env['SSL_CERT_FILE']
  return Boolean(
    allowGuardOverlay &&
    isGuardTlsWrapperEnvironment(env) &&
    env['NODE_EXTRA_CA_CERTS'] === caSource &&
    proxyBundlePath &&
    proxyBundlePath !== caSource &&
    !Object.values(bundlePaths).includes(proxyBundlePath) &&
    !Object.values(runtimeBundlePaths).includes(proxyBundlePath),
  )
}

async function runtimeTlsBundlesMatch(
  env: NodeJS.ProcessEnv,
  bundlePaths: Record<string, string>,
  built: Awaited<ReturnType<typeof buildRuntimeTlsBundles>>,
  config: {
    caSource: string
    guardOverlayMatches: boolean
  },
): Promise<boolean> {
  const cfg = { __proto__: null, ...config } as typeof config
  const { caSource, guardOverlayMatches } = cfg
  for (const [name, file] of Object.entries(built.bundlePaths)) {
    const fileInfo = await lstat(file)
    const value = env[name]
    const overlayPathMatches = runtimeTlsOverlayPathMatches(
      name,
      value,
      bundlePaths,
      caSource,
      { guardOverlayMatches },
    )
    if (
      (value !== file && !overlayPathMatches) ||
      !fileInfo.isFile() ||
      fileInfo.isSymbolicLink() ||
      !hasPrivateTlsPermissions(fileInfo.mode) ||
      (await readTlsTrustFile(file)) !== built.bundles[name]
    ) {
      return false
    }
  }
  return true
}

function runtimeTlsOverlayPathMatches(
  name: string,
  value: string | undefined,
  bundlePaths: Record<string, string>,
  caSource: string,
  config: { guardOverlayMatches: boolean },
): boolean {
  const cfg = { __proto__: null, ...config } as typeof config
  const { guardOverlayMatches } = cfg
  if (!guardOverlayMatches) {
    return false
  }
  if (name === 'NODE_EXTRA_CA_CERTS') {
    return value === caSource
  }
  return (
    (TLS_GUARD_BUNDLE_KEYS as readonly string[]).includes(name) ||
    value === bundlePaths[name]
  )
}

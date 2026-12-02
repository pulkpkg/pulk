#!/usr/bin/env node
/**
 * @file Unified npm `optionalDependencies` staging and release-plan helper for
 *   Pulk's native binaries:
 *
 *   - `@pulk/guard-<platform>` (for `@pulk/guard` / `pulk-guard`)
 *   - `@pulk/check-<platform>` (for `@pulk/check` / `pulk-scan` +
 *     `pulk-check`)
 *   - `@pulk/cli-exe-<platform>` (for `@pulk/cli` / `pulk`) Supports:
 *   - Staging publishable platform leaf packages with `os`, `cpu`, `libc`, zero
 *     runtime deps, and zero install scripts.
 *   - `--inject-optional-deps` to inject exact version-pinned
 *     `optionalDependencies` into parent workspace manifests at publish time.
 *   - `--plan` to display the full 3-phase publish order across all packages
 *     (24 native leaves + workspace packages + `@pulk/cli`).
 *   - `--require-all` to fail closed if any expected platform binary is missing
 *     or empty (0 bytes) during staging.
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { NPM_PUBLISH_REGISTRY } from '../../.pulk/scripts/constants/npm-registry.mts'
import { REPO_ROOT } from '../../.pulk/scripts/paths.mts'
import { isMainModule } from '../../.pulk/scripts/process/is-main-module.mts'
import { runMain } from '../../.pulk/scripts/process/main/run.mts'
import type { ScriptMeta } from '../../.pulk/scripts/process/main/run.mts'
import {
  getScriptArgs,
  getScriptLogger,
} from '../../.pulk/scripts/process/script-output.mts'

export interface NativePlatformSpec {
  readonly slug: string
  readonly os: readonly string[]
  readonly cpu: readonly string[]
  readonly libc?: readonly string[] | undefined
  readonly rustTarget: string
  readonly ext: '' | '.exe'
}

export interface NativeProductSpec {
  readonly id: 'guard' | 'check' | 'cli'
  readonly scopePrefix: string
  readonly parentManifestRel: string
  readonly descriptionPrefix: string
  readonly binaries: ReadonlyArray<{
    readonly binKey: string
    readonly fileBase: string
  }>
}

export const NATIVE_PLATFORM_SPECS: readonly NativePlatformSpec[] = [
  {
    slug: 'darwin-arm64',
    os: ['darwin'],
    cpu: ['arm64'],
    rustTarget: 'aarch64-apple-darwin',
    ext: '',
  },
  {
    slug: 'darwin-x64',
    os: ['darwin'],
    cpu: ['x64'],
    rustTarget: 'x86_64-apple-darwin',
    ext: '',
  },
  {
    slug: 'linux-arm64',
    os: ['linux'],
    cpu: ['arm64'],
    libc: ['glibc'],
    rustTarget: 'aarch64-unknown-linux-gnu',
    ext: '',
  },
  {
    slug: 'linux-arm64-musl',
    os: ['linux'],
    cpu: ['arm64'],
    libc: ['musl'],
    rustTarget: 'aarch64-unknown-linux-musl',
    ext: '',
  },
  {
    slug: 'linux-x64',
    os: ['linux'],
    cpu: ['x64'],
    libc: ['glibc'],
    rustTarget: 'x86_64-unknown-linux-gnu',
    ext: '',
  },
  {
    slug: 'linux-x64-musl',
    os: ['linux'],
    cpu: ['x64'],
    libc: ['musl'],
    rustTarget: 'x86_64-unknown-linux-musl',
    ext: '',
  },
  {
    slug: 'win32-arm64',
    os: ['win32'],
    cpu: ['arm64'],
    rustTarget: 'aarch64-pc-windows-msvc',
    ext: '.exe',
  },
  {
    slug: 'win32-x64',
    os: ['win32'],
    cpu: ['x64'],
    rustTarget: 'x86_64-pc-windows-msvc',
    ext: '.exe',
  },
]

export const NATIVE_PRODUCT_SPECS: readonly NativeProductSpec[] = [
  {
    id: 'guard',
    scopePrefix: '@pulk/guard',
    parentManifestRel: 'packages/guard/package.json',
    descriptionPrefix: 'Prebuilt native binary for @pulk/guard',
    binaries: [{ binKey: 'pulk-guard', fileBase: 'pulk-guard' }],
  },
  {
    id: 'check',
    scopePrefix: '@pulk/check',
    parentManifestRel: 'packages/check/package.json',
    descriptionPrefix:
      'Prebuilt native scanner and daemon client for @pulk/check',
    binaries: [
      { binKey: 'pulk-check', fileBase: 'pulk-check' },
      { binKey: 'pulk-scan', fileBase: 'pulk-scan' },
    ],
  },
  {
    id: 'cli',
    scopePrefix: '@pulk/cli-exe',
    parentManifestRel: 'package.json',
    descriptionPrefix: 'Prebuilt native CLI binary for @pulk/cli',
    binaries: [{ binKey: 'pulk', fileBase: 'pulk' }],
  },
]

interface ManifestMeta {
  readonly name: string
  readonly version: string
  readonly license?: string | undefined
  readonly repository?: unknown
  readonly engines?: unknown
  readonly dependencies?: Readonly<Record<string, string>> | undefined
  readonly optionalDependencies?: Readonly<Record<string, string>> | undefined
  readonly peerDependencies?: Readonly<Record<string, string>> | undefined
}

function readManifestMeta(manifestAbs: string): ManifestMeta {
  return JSON.parse(readFileSync(manifestAbs, 'utf8')) as ManifestMeta
}

function stageSinglePlatformPackage(config: {
  readonly repoRoot: string
  readonly product: NativeProductSpec
  readonly platform: NativePlatformSpec
  readonly parentMeta: ManifestMeta
  readonly inputDir: string
  readonly outDir: string
}): string | undefined {
  const { inputDir, outDir, parentMeta, platform, product, repoRoot } = config
  const uniqueBases = [...new Set(product.binaries.map(b => b.fileBase))]
  const srcDir = path.join(inputDir, platform.slug)
  const fileNames = uniqueBases.map(base => `${base}${platform.ext}`)
  for (let i = 0, { length } = fileNames; i < length; i += 1) {
    const srcPath = path.join(srcDir, fileNames[i]!)
    if (!existsSync(srcPath) || statSync(srcPath).size === 0) {
      return undefined
    }
  }
  const licenseSrc = path.join(repoRoot, 'LICENSE')
  if (!existsSync(licenseSrc) || statSync(licenseSrc).size === 0) {
    throw new Error(`Missing root LICENSE at "${licenseSrc}".`)
  }
  const pkgDir = path.join(outDir, `${product.id}-${platform.slug}`)
  mkdirSync(pkgDir, { recursive: true })
  for (let i = 0, { length } = fileNames; i < length; i += 1) {
    const fileName = fileNames[i]!
    const dest = path.join(pkgDir, fileName)
    copyFileSync(path.join(srcDir, fileName), dest)
    if (platform.ext === '') {
      chmodSync(dest, 0o755)
    }
  }
  const pkgName = `${product.scopePrefix}-${platform.slug}`
  const pkgDescription = `${product.descriptionPrefix} (${platform.slug})`
  copyFileSync(licenseSrc, path.join(pkgDir, 'LICENSE'))
  writeFileSync(
    path.join(pkgDir, 'README.md'),
    [
      `# ${pkgName}`,
      '',
      `${pkgDescription}.`,
      '',
      `Installed automatically as an optional dependency of \`${parentMeta.name}\`.`,
      '',
    ].join('\n'),
    'utf8',
  )
  // Platform leaf packages hold only the raw executable binary files and
  // platform constraints (`os`/`cpu`/`libc`). Parent packages (`@pulk/guard`,
  // `@pulk/check`) own the `"bin"` CLI wrappers so npm/pnpm never hit `.bin`
  // ownership collisions between parent and optionalDependencies.
  const pkgJson = {
    name: pkgName,
    version: parentMeta.version,
    description: pkgDescription,
    license: parentMeta.license ?? 'MIT',
    repository: parentMeta.repository,
    os: platform.os,
    cpu: platform.cpu,
    ...(platform.libc ? { libc: platform.libc } : {}),
    ...(parentMeta.engines ? { engines: parentMeta.engines } : {}),
    files: fileNames.toSorted(),
    exports: {
      './package.json': './package.json',
    },
    publishConfig: {
      access: 'public',
      provenance: true,
      registry: NPM_PUBLISH_REGISTRY,
    },
  }
  writeFileSync(
    path.join(pkgDir, 'package.json'),
    `${JSON.stringify(pkgJson, null, 2)}\n`,
    'utf8',
  )
  return pkgDir
}

export function stageNativePackages(config: {
  readonly repoRoot?: string | undefined
  readonly inputDir: string
  readonly outDir: string
  readonly products?: ReadonlyArray<'guard' | 'check' | 'cli'> | undefined
  readonly requireAll?: boolean | undefined
}): string[] {
  const repoRoot = config.repoRoot ?? REPO_ROOT
  const selected = config.products
    ? NATIVE_PRODUCT_SPECS.filter(p => config.products!.includes(p.id))
    : NATIVE_PRODUCT_SPECS
  const staged: string[] = []
  const missing: string[] = []
  for (let p = 0, productCount = selected.length; p < productCount; p += 1) {
    const product = selected[p]!
    const parentMeta = readManifestMeta(
      path.join(repoRoot, product.parentManifestRel),
    )
    for (
      let i = 0, platformCount = NATIVE_PLATFORM_SPECS.length;
      i < platformCount;
      i += 1
    ) {
      const platform = NATIVE_PLATFORM_SPECS[i]!
      const dir = stageSinglePlatformPackage({
        repoRoot,
        product,
        platform,
        parentMeta,
        inputDir: config.inputDir,
        outDir: config.outDir,
      })
      if (dir) {
        staged.push(dir)
      } else {
        missing.push(`${product.scopePrefix}-${platform.slug}`)
      }
    }
  }
  if (config.requireAll && missing.length > 0) {
    throw new Error(
      `Missing or empty native binary artifacts for ${missing.length} platform package(s): ${missing.join(', ')}`,
    )
  }
  return staged
}

export function buildOptionalDepsMap(
  scopePrefix: string,
  version: string,
): Record<string, string> {
  const map: Record<string, string> = {}
  for (let i = 0, { length } = NATIVE_PLATFORM_SPECS; i < length; i += 1) {
    const slug = NATIVE_PLATFORM_SPECS[i]!.slug
    map[`${scopePrefix}-${slug}`] = version
  }
  return map
}

export function injectOptionalDependencies(
  repoRoot: string = REPO_ROOT,
): string[] {
  const updated: string[] = []
  for (let i = 0, { length } = NATIVE_PRODUCT_SPECS; i < length; i += 1) {
    const product = NATIVE_PRODUCT_SPECS[i]!
    const manifestPath = path.join(repoRoot, product.parentManifestRel)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
      string,
      unknown
    >
    const rawVersion = manifest['version']
    if (typeof rawVersion !== 'string' || rawVersion.trim() === '') {
      throw new Error(
        `Missing valid version in ${product.parentManifestRel}; cannot pin optionalDependencies.`,
      )
    }
    const existingOptDeps =
      typeof manifest['optionalDependencies'] === 'object' &&
      manifest['optionalDependencies'] !== null &&
      !Array.isArray(manifest['optionalDependencies'])
        ? (manifest['optionalDependencies'] as Record<string, string>)
        : {}
    manifest['optionalDependencies'] = {
      ...existingOptDeps,
      ...buildOptionalDepsMap(product.scopePrefix, rawVersion),
    }
    writeFileSync(
      manifestPath,
      `${JSON.stringify(manifest, null, 2)}\n`,
      'utf8',
    )
    updated.push(product.parentManifestRel)
  }
  return updated
}

export function buildPublishPlan(repoRoot: string = REPO_ROOT): {
  readonly phase1NativeLeaves: readonly string[]
  readonly phase2WorkspacePackages: readonly string[]
  readonly phase3RootCli: string
} {
  const phase1NativeLeaves: string[] = []
  for (
    let p = 0, productCount = NATIVE_PRODUCT_SPECS.length;
    p < productCount;
    p += 1
  ) {
    const product = NATIVE_PRODUCT_SPECS[p]!
    const meta = readManifestMeta(
      path.join(repoRoot, product.parentManifestRel),
    )
    for (
      let i = 0, platformCount = NATIVE_PLATFORM_SPECS.length;
      i < platformCount;
      i += 1
    ) {
      phase1NativeLeaves.push(
        `${product.scopePrefix}-${NATIVE_PLATFORM_SPECS[i]!.slug}@${meta.version}`,
      )
    }
  }
  const manifests = new Map<string, ManifestMeta>()
  const packagesDir = path.join(repoRoot, 'packages')
  for (const dir of readdirSync(packagesDir).toSorted()) {
    const manifestPath = path.join(packagesDir, dir, 'package.json')
    if (!existsSync(manifestPath)) {
      continue
    }
    const meta = readManifestMeta(manifestPath)
    manifests.set(meta.name, meta)
  }
  // Topological sort (Kahn's algorithm with sorted ready set) so workspace
  // dependencies publish strictly before their dependents.
  const dependsOn = new Map<string, Set<string>>()
  for (const [name, meta] of manifests) {
    const edges = new Set<string>()
    for (const section of [
      meta.dependencies,
      meta.optionalDependencies,
      meta.peerDependencies,
    ]) {
      if (!section) {
        continue
      }
      for (const depName of Object.keys(section)) {
        if (depName !== name && manifests.has(depName)) {
          edges.add(depName)
        }
      }
    }
    dependsOn.set(name, edges)
  }
  const phase2WorkspacePackages: string[] = []
  const placed = new Set<string>()
  const allNames = [...manifests.keys()].toSorted()
  while (placed.size < allNames.length) {
    const ready = allNames.filter(
      name =>
        !placed.has(name) &&
        [...dependsOn.get(name)!].every(dep => placed.has(dep)),
    )
    if (ready.length === 0) {
      const remaining = allNames.filter(name => !placed.has(name))
      throw new Error(
        `Cyclic workspace dependency detected among: ${remaining.join(', ')}`,
      )
    }
    for (let i = 0, { length } = ready; i < length; i += 1) {
      const name = ready[i]!
      placed.add(name)
      const meta = manifests.get(name)!
      phase2WorkspacePackages.push(`${meta.name}@${meta.version}`)
    }
  }
  const rootMeta = readManifestMeta(path.join(repoRoot, 'package.json'))
  return {
    phase1NativeLeaves,
    phase2WorkspacePackages,
    phase3RootCli: `${rootMeta.name}@${rootMeta.version}`,
  }
}

export function main(): number {
  const logger = getScriptLogger()
  const args = getScriptArgs()
  if (args.includes('--plan')) {
    const plan = buildPublishPlan(REPO_ROOT)
    logger.info(
      `Phase 1 (${plan.phase1NativeLeaves.length} native optionalDependency leaves):`,
    )
    for (const pkg of plan.phase1NativeLeaves) {
      logger.info(`  ${pkg}`)
    }
    logger.info(
      `Phase 2 (${plan.phase2WorkspacePackages.length} workspace packages):`,
    )
    for (const pkg of plan.phase2WorkspacePackages) {
      logger.info(`  ${pkg}`)
    }
    logger.info(`Phase 3 (root CLI): ${plan.phase3RootCli}`)
    return 0
  }
  if (args.includes('--inject-optional-deps')) {
    const updated = injectOptionalDependencies(REPO_ROOT)
    logger.info(
      `[native-packages] injected optionalDependencies into: ${updated.join(', ')}`,
    )
    return 0
  }
  const inputArg = args.find(a => a.startsWith('--input='))?.slice(8)
  const outArg = args.find(a => a.startsWith('--out='))?.slice(6)
  const inputDir = inputArg
    ? path.resolve(REPO_ROOT, inputArg)
    : path.join(REPO_ROOT, '.cache/pulk/native-artifacts')
  const outDir = outArg
    ? path.resolve(REPO_ROOT, outArg)
    : path.join(REPO_ROOT, '.cache/pulk/npm-native-packages')
  const requireAll = args.includes('--require-all')
  const staged = stageNativePackages({ inputDir, outDir, requireAll })
  logger.info(
    `[native-packages] staged ${staged.length} platform package(s) in ${outDir}`,
  )
  return 0
}

const SCRIPT_META: ScriptMeta = {
  describe:
    'stages @pulk/guard-<platform>, @pulk/check-<platform>, and @pulk/cli-exe-<platform> npm optionalDependency packages and prints the 3-phase Pulk publish plan',
  help: 'Usage: node scripts/publish/native-packages.mts [--plan | --inject-optional-deps | --input=<dir> --out=<dir> [--require-all]]',
  json: 'result',
  intents: [
    'stage native npm packages',
    'print pulk 3-phase publish plan',
    'inject native optionalDependencies',
  ],
  mutates: true,
  recipes: [
    {
      intent: 'print pulk 3-phase native publish plan',
      args: ['--plan'],
      mutates: false,
      describe: 'Print the 3-phase Pulk native and workspace npm publish plan',
    },
  ],
}

if (isMainModule(import.meta.url)) {
  runMain(() => main(), SCRIPT_META)
}

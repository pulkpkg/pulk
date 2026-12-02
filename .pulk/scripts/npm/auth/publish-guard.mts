import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

export const UNPUBLISHABLE_PROTOCOLS = [
  'workspace:',
  'catalog:',
  'link:',
  'file:',
  'portal:',
  'patch:',
] as const

export const PUBLISHED_DEP_SECTIONS = [
  'dependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

const PNPM_REWRITABLE_PROTOCOLS = new Set<string>(['workspace:', 'catalog:'])

export interface UnpublishableProtocolFinding {
  readonly section: string
  readonly dependency: string
  readonly specifier: string
  readonly protocol: string
}

export function findUnpublishableProtocols(
  manifest: Record<string, unknown>,
  options?: { readonly tool?: 'npm' | 'pnpm' | undefined } | undefined,
): UnpublishableProtocolFinding[] {
  const tool = options?.tool ?? 'npm'
  const findings: UnpublishableProtocolFinding[] = []
  for (let s = 0, { length } = PUBLISHED_DEP_SECTIONS; s < length; s += 1) {
    const sectionName = PUBLISHED_DEP_SECTIONS[s]!
    const section = manifest[sectionName]
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      continue
    }
    for (const [dep, rawSpec] of Object.entries(
      section as Record<string, unknown>,
    )) {
      if (typeof rawSpec !== 'string') {
        continue
      }
      const spec = rawSpec.trim()
      const first = spec.charCodeAt(0) | 32
      if (
        first !== 119 &&
        first !== 99 &&
        first !== 108 &&
        first !== 102 &&
        first !== 112
      ) {
        continue
      }
      const lowerSpec = spec.toLowerCase()
      for (
        let p = 0, protoCount = UNPUBLISHABLE_PROTOCOLS.length;
        p < protoCount;
        p += 1
      ) {
        const proto = UNPUBLISHABLE_PROTOCOLS[p]!
        if (!lowerSpec.startsWith(proto)) {
          continue
        }
        if (tool === 'pnpm' && PNPM_REWRITABLE_PROTOCOLS.has(proto)) {
          break
        }
        findings.push({
          section: sectionName,
          dependency: dep,
          specifier: spec,
          protocol: proto,
        })
        break
      }
    }
  }
  return findings
}

export function isTarballPublishTarget(args: readonly string[]): boolean {
  for (let i = 1, { length } = args; i < length; i += 1) {
    const arg = args[i]!
    if (arg.startsWith('-')) {
      continue
    }
    if (arg.endsWith('.tgz') || arg.endsWith('.tar.gz')) {
      return true
    }
  }
  return false
}

export function assertPublishableManifest(
  cwd: string,
  args: readonly string[],
  tool: 'npm' | 'pnpm' = 'npm',
): void {
  if (args[0] !== 'publish' || isTarballPublishTarget(args)) {
    return
  }
  const manifestPath = path.join(cwd, 'package.json')
  if (!existsSync(manifestPath)) {
    return
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<
    string,
    unknown
  >
  const findings = findUnpublishableProtocols(manifest, { tool })
  if (findings.length === 0) {
    return
  }
  const list = findings
    .map(f => `${f.section}.${f.dependency}: "${f.specifier}"`)
    .join(', ')
  throw new Error(
    `Refusing ${tool} publish from ${manifestPath}: unresolved local/workspace protocol(s) (${list}). Use \`pnpm publish\` or replace with an exact published version.`,
  )
}

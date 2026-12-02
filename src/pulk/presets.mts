import { readFileSync } from 'node:fs'
import path from 'node:path'

import { AI_DOMAIN, AI_PRESETS } from '../../packages/ai/presets.mts'
import { CHECK_DOMAIN, CHECK_PRESETS } from '../../packages/check/presets.mts'
import { FMT_DOMAIN, FMT_PRESETS } from '../../packages/lint/fmt/presets.mts'
import { LINT_DOMAIN, LINT_PRESETS } from '../../packages/lint/presets.mts'
import { MCP_DOMAIN, MCP_PRESETS } from '../../packages/ai/mcp/presets.mts'
import { PASTA_DOMAIN, PASTA_PRESETS } from '../../packages/pasta/presets.mts'
import { SEC_DOMAIN, SEC_PRESETS } from '../../packages/sec/presets.mts'
import { SHIP_DOMAIN, SHIP_PRESETS } from '../../packages/ship/presets.mts'

export const DOMAIN_PACKAGES = Object.freeze([
  '@pulk/ai',
  '@pulk/check',
  '@pulk/lint',
  '@pulk/lint',
  '@pulk/ai',
  '@pulk/pasta',
  '@pulk/prim',
  '@pulk/sec',
  '@pulk/ship',
])

const DOMAIN_PRESET_ENTRIES = [
  [AI_DOMAIN, AI_PRESETS],
  [CHECK_DOMAIN, CHECK_PRESETS],
  [FMT_DOMAIN, FMT_PRESETS],
  [LINT_DOMAIN, LINT_PRESETS],
  [MCP_DOMAIN, MCP_PRESETS],
  [PASTA_DOMAIN, PASTA_PRESETS],
  [SEC_DOMAIN, SEC_PRESETS],
  [SHIP_DOMAIN, SHIP_PRESETS],
] as const

export interface DomainPreset {
  readonly id: string
  readonly domain: string
  readonly description: string
  readonly packages: readonly string[]
  readonly [key: string]: unknown
}

const ALL_PRESETS_LIST: DomainPreset[] = []
const PRESETS_BY_DOMAIN = new Map<string, readonly DomainPreset[]>()
const PRESET_BY_ID = new Map<string, DomainPreset>()
const PRESET_ID_BY_OBJECT = new Map<DomainPreset, string>()
const PRESET_PACKAGES_BY_OBJECT = new Map<DomainPreset, readonly string[]>()

for (const [domain, presets] of DOMAIN_PRESET_ENTRIES) {
  const domainPresets: DomainPreset[] = []
  for (const [name, preset] of Object.entries(presets)) {
    const typedPreset = preset as DomainPreset
    const id = `${domain}/${name}`
    domainPresets.push(typedPreset)
    ALL_PRESETS_LIST.push(typedPreset)
    PRESET_BY_ID.set(id, typedPreset)
    PRESET_ID_BY_OBJECT.set(typedPreset, id)
    PRESET_PACKAGES_BY_OBJECT.set(
      typedPreset,
      Reflect.get(typedPreset, 'packages') as readonly string[],
    )
  }
  PRESETS_BY_DOMAIN.set(domain, Object.freeze(domainPresets))
}

const ALL_PRESETS = Object.freeze(ALL_PRESETS_LIST)

export function listDomainPresets(domain?: string): DomainPreset[] {
  if (!domain) {
    return [...ALL_PRESETS]
  }
  return [...(PRESETS_BY_DOMAIN.get(domain) ?? [])]
}

export function getDomainPreset(id: string): DomainPreset | undefined {
  return PRESET_BY_ID.get(id)
}

const DEFAULT_PRESET_VERSION = '0.1.0'

export function readPulkPresetVersion(
  pkgPath = path.resolve(import.meta.dirname, '../../package.json'),
): string {
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      version?: unknown
    }
    return typeof pkg.version === 'string' && pkg.version
      ? pkg.version
      : DEFAULT_PRESET_VERSION
  } catch {
    return DEFAULT_PRESET_VERSION
  }
}

export const PULK_PRESET_VERSION = readPulkPresetVersion()

export const PRESET_SNIPPETS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({
    'ai/claude': ['hook/check'],
    'ai/opencode': ['hook/check'],
    'ai/recommended': ['hook/check'],
    'check/ast-grep': ['repository/commands', 'settings/ast-grep'],
    'check/ci': ['repository/commands', 'action/check'],
    'check/recommended': ['repository/commands', 'hook/check'],
    'fmt/assets': ['repository/commands', 'settings/quality'],
    'fmt/recommended': [
      'repository/commands',
      'settings/editorconfig',
      'settings/quality',
    ],
    'lint/ast-grep': ['repository/commands', 'settings/ast-grep'],
    'lint/recommended': ['repository/commands', 'settings/quality'],
    'lint/strict': [
      'repository/commands',
      'settings/quality',
      'settings/clippy',
      'settings/clang-tidy',
      'settings/golangci',
    ],
    'mcp/recommended': [],
    'pasta/codemods': [],
    'pasta/recommended': [],
    'sec/ci': ['hook/check'],
    'sec/recommended': ['hook/check'],
    'sec/strict': ['hook/check'],
    'ship/brew': ['repository/commands'],
    'ship/cargo': ['repository/commands'],
    'ship/npm': ['repository/commands'],
    'ship/recommended': ['repository/commands'],
  })

const PRESET_SNIPPETS_BY_ID = new Map(Object.entries(PRESET_SNIPPETS))

export function resolvePresetIds(presets: readonly DomainPreset[]): string[] {
  return presets.map(preset => PRESET_ID_BY_OBJECT.get(preset) ?? preset.id)
}

export function resolvePresetSnippets(
  presets: readonly DomainPreset[],
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const preset of presets) {
    const id = PRESET_ID_BY_OBJECT.get(preset) ?? preset.id
    for (const snippet of PRESET_SNIPPETS_BY_ID.get(id) ?? []) {
      if (!seen.has(snippet)) {
        seen.add(snippet)
        out.push(snippet)
      }
    }
  }
  return out
}

export function resolvePresetDevDependencies(
  presets: readonly DomainPreset[],
  version = PULK_PRESET_VERSION,
): Record<string, string> {
  const pkgs = new Set<string>()
  for (const preset of presets) {
    const presetPackages =
      PRESET_PACKAGES_BY_OBJECT.get(preset) ?? preset.packages ?? []
    for (const pkg of presetPackages) {
      pkgs.add(pkg)
    }
  }
  const entries: Array<[string, string]> = []
  for (const pkg of [...pkgs].toSorted()) {
    entries.push([pkg, version])
  }
  return Object.fromEntries(entries)
}

export function resolvePresetSelections(
  ids: readonly string[],
): DomainPreset[] {
  const resolved: DomainPreset[] = []
  const seen = new Set<string>()
  for (const raw of ids) {
    const id = raw.includes('/') ? raw : `${raw}/recommended`
    const preset = PRESET_BY_ID.get(id)
    if (!preset) {
      throw new Error(`Unknown Pulk preset: ${raw}`)
    }
    if (!seen.has(id)) {
      seen.add(id)
      resolved.push(preset)
    }
  }
  return resolved
}

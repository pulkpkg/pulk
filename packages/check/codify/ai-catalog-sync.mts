/**
 * @file Bidirectional disk <-> `packages/ai/catalog/manifest.json` completeness
 *   checkers: verify every asset and shared support file on disk is declared in
 *   `manifest.json` and every declared `source`/`files[]` path exists on disk.
 */

import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'

import type { AiCatalogViolation } from './checks/ai-catalog.mts'
import { collectFiles, toPosix } from './shared.mts'

export const AI_CATALOG_REL = 'packages/ai/catalog/manifest.json'
const AI_CATALOG_DIR_REL = 'packages/ai/catalog'
const SUPPORT_DIRS = new Set(['dist', 'shared', '_shared'])
const FLAT_MARKDOWN_ASSET_DIRS = [
  'agents/pulk',
  'commands/pulk',
  'guidance',
  'rules/pulk',
  'workflows/pulk',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function trimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function sortedDirEntries(dir: string) {
  return existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
        a.name.localeCompare(b.name),
      )
    : []
}

function collectHookDiskSources(catalogRoot: string, out: string[]): void {
  for (const d of sortedDirEntries(path.join(catalogRoot, 'hooks/pulk'))) {
    if (
      !d.isDirectory() ||
      SUPPORT_DIRS.has(d.name) ||
      d.name.startsWith('.')
    ) {
      continue
    }
    const entry = ['index.mts', 'install.mts'].find(f =>
      existsSync(path.join(catalogRoot, 'hooks/pulk', d.name, f)),
    )
    if (entry) {
      out.push(`hooks/pulk/${d.name}/${entry}`)
    }
  }
}

function collectSkillAndFlatDiskSources(
  catalogRoot: string,
  out: string[],
): void {
  for (const d of sortedDirEntries(path.join(catalogRoot, 'skills/pulk'))) {
    if (
      d.isDirectory() &&
      !SUPPORT_DIRS.has(d.name) &&
      !d.name.startsWith('.') &&
      existsSync(path.join(catalogRoot, 'skills/pulk', d.name, 'SKILL.md'))
    ) {
      out.push(`skills/pulk/${d.name}/SKILL.md`)
    }
  }
  for (const relSubdir of FLAT_MARKDOWN_ASSET_DIRS) {
    for (const f of sortedDirEntries(path.join(catalogRoot, relSubdir))) {
      if (f.isFile() && f.name.endsWith('.md') && f.name !== 'README.md') {
        out.push(`${relSubdir}/${f.name}`)
      }
    }
  }
}

function collectExpectedDiskCatalogSources(rootDir: string): string[] {
  const catalogRoot = path.resolve(rootDir, AI_CATALOG_DIR_REL)
  const expected: string[] = []
  collectHookDiskSources(catalogRoot, expected)
  collectSkillAndFlatDiskSources(catalogRoot, expected)
  const hooksSharedDir = path.join(catalogRoot, 'hooks/pulk/shared')
  if (existsSync(hooksSharedDir)) {
    const sharedFiles: string[] = []
    collectFiles(
      catalogRoot,
      hooksSharedDir,
      name => !name.includes('.generated.') && !name.startsWith('.'),
      sharedFiles,
    )
    expected.push(...sharedFiles.map(toPosix).toSorted())
  }
  return expected
}

function verifyDeclaredAssetPaths(
  catalogRoot: string,
  rawAsset: Record<string, unknown>,
  declaredPaths: Set<string>,
  violations: AiCatalogViolation[],
): void {
  const id = trimmedString(rawAsset['id'])
  const source = trimmedString(rawAsset['source'])
  const files = Array.isArray(rawAsset['files'])
    ? rawAsset['files'].map(trimmedString).filter(Boolean)
    : []
  for (const relFile of files) {
    declaredPaths.add(relFile)
  }
  if (!source) {
    return
  }
  declaredPaths.add(source)
  const topDir = source.split('/')[0] ?? ''
  if (!topDir || !existsSync(path.join(catalogRoot, topDir))) {
    return
  }
  if (!existsSync(path.join(catalogRoot, source))) {
    violations.push({
      rule: 'ai-catalog-missing-source',
      target: id || source,
      message: `AI catalog asset "${id || source}" points to missing source "packages/ai/catalog/${source}".`,
    })
  }
  for (const relFile of files) {
    if (!existsSync(path.join(catalogRoot, relFile))) {
      violations.push({
        rule: 'ai-catalog-missing-source',
        target: id || relFile,
        message: `AI catalog asset "${id || source}" lists missing file "packages/ai/catalog/${relFile}".`,
      })
    }
  }
}

export function checkCatalogDiskSync(
  rootDir: string,
  rawManifestText: string,
): AiCatalogViolation[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawManifestText)
  } catch {
    return []
  }
  if (!isRecord(parsed) || !Array.isArray(parsed['assets'])) {
    return []
  }
  const catalogRoot = path.resolve(rootDir, AI_CATALOG_DIR_REL)
  const declaredPaths = new Set<string>()
  const violations: AiCatalogViolation[] = []
  for (const rawAsset of parsed['assets']) {
    if (isRecord(rawAsset)) {
      verifyDeclaredAssetPaths(catalogRoot, rawAsset, declaredPaths, violations)
    }
  }
  for (const expectedSource of collectExpectedDiskCatalogSources(rootDir)) {
    if (!declaredPaths.has(expectedSource)) {
      violations.push({
        rule: 'ai-catalog-unregistered-asset',
        target: `packages/ai/catalog/${expectedSource}`,
        message: `Catalog asset "packages/ai/catalog/${expectedSource}" exists on disk but is not registered in ${AI_CATALOG_REL}.`,
      })
    }
  }
  return violations
}

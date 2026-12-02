export const PASTA_DOMAIN = 'pasta'
export const PASTA_CATALOG_SUBPATH = 'packages/pasta/src'

export const PASTA_PRESETS = Object.freeze({
  codemods: Object.freeze({
    catalogRoot: 'packages/pasta/codemods',
    description: 'Inlinable codemod functions and adaptations',
    domain: PASTA_DOMAIN,
    id: 'pasta/codemods',
    packages: Object.freeze(['@pulk/pasta']),
  }),
  recommended: Object.freeze({
    catalogRoot: PASTA_CATALOG_SUBPATH,
    description:
      'Default zero-dependency copy-pasteable modules (paths, fs, env, promises, primordials)',
    domain: PASTA_DOMAIN,
    id: 'pasta/recommended',
    packages: Object.freeze(['@pulk/pasta']),
  }),
})

export function listPastaPresets() {
  return Object.values(PASTA_PRESETS)
}

export function getPastaPreset(name: string) {
  return Object.hasOwn(PASTA_PRESETS, name)
    ? PASTA_PRESETS[name as keyof typeof PASTA_PRESETS]
    : undefined
}

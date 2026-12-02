export const SHIP_DOMAIN = 'ship'

export const SHIP_PRESETS = Object.freeze({
  brew: Object.freeze({
    description:
      'Homebrew formula rendering and tap publishing from immutable GitHub Release binaries',
    domain: SHIP_DOMAIN,
    ecosystems: Object.freeze(['github-releases', 'homebrew']),
    id: 'ship/brew',
    packages: Object.freeze(['@pulk/ship']),
  }),
  cargo: Object.freeze({
    description:
      'Cargo crate publishing with OIDC trusted publishing and canon checks',
    domain: SHIP_DOMAIN,
    ecosystems: Object.freeze(['cargo']),
    id: 'ship/cargo',
    packages: Object.freeze(['@pulk/ship']),
  }),
  npm: Object.freeze({
    description:
      'npm workspace publishing with provenance, canon versions, staged batch approval, and GitHub Releases',
    domain: SHIP_DOMAIN,
    ecosystems: Object.freeze(['github-releases', 'npm']),
    id: 'ship/npm',
    orgTfaEnforced: true,
    packages: Object.freeze(['@pulk/ship']),
    publishingAccess: 'tfa-always-required',
    stagedBatchApproval: true,
  }),
  recommended: Object.freeze({
    description:
      'Default Pulk shipping: GitHub Releases, npm staged batch approval, Cargo publishing, changelogs, and canon',
    domain: SHIP_DOMAIN,
    ecosystems: Object.freeze(['cargo', 'github-releases', 'npm']),
    id: 'ship/recommended',
    orgTfaEnforced: true,
    packages: Object.freeze(['@pulk/ship']),
    publishingAccess: 'tfa-always-required',
    stagedBatchApproval: true,
  }),
})

export function listShipPresets() {
  return Object.values(SHIP_PRESETS)
}

export function getShipPreset(name: string) {
  return Object.hasOwn(SHIP_PRESETS, name)
    ? SHIP_PRESETS[name as keyof typeof SHIP_PRESETS]
    : undefined
}

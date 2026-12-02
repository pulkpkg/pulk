export const SEC_DOMAIN = 'sec'

export const SEC_PRESETS = Object.freeze({
  ci: Object.freeze({
    description:
      'CI security gates: Pulk Guard action shims, secret scanning, and soak checks',
    domain: SEC_DOMAIN,
    hooks: Object.freeze(['secret-scan']),
    id: 'sec/ci',
    packages: Object.freeze(['@pulk/core-security-scanner', '@pulk/guard']),
    setup: Object.freeze(['setup/pg', 'setup/tls']),
    workflows: Object.freeze(['guard-binaries']),
  }),
  recommended: Object.freeze({
    description:
      'Default Pulk security posture: package-manager scanners, Pulk Guard, and TLS trust',
    domain: SEC_DOMAIN,
    hooks: Object.freeze(['secret-scan', 'soak-guard']),
    id: 'sec/recommended',
    packages: Object.freeze([
      '@pulk/aube-security-scanner',
      '@pulk/bun-security-scanner',
      '@pulk/core-security-scanner',
      '@pulk/guard',
    ]),
    setup: Object.freeze(['setup/security', 'setup/tls', 'setup/pg']),
    workflows: Object.freeze([]),
  }),
  strict: Object.freeze({
    description:
      'Strict supply-chain security: all scanners, Pulk Guard, TLS trust, soak, and attestation',
    domain: SEC_DOMAIN,
    hooks: Object.freeze(['attestation-guard', 'secret-scan', 'soak-guard']),
    id: 'sec/strict',
    packages: Object.freeze([
      '@pulk/aube-security-scanner',
      '@pulk/bun-security-scanner',
      '@pulk/core-security-scanner',
      '@pulk/guard',
    ]),
    setup: Object.freeze(['setup/security', 'setup/tls', 'setup/pg']),
    workflows: Object.freeze(['guard-binaries']),
  }),
})

export function listSecPresets() {
  return Object.values(SEC_PRESETS)
}

export function getSecPreset(name) {
  return Object.hasOwn(SEC_PRESETS, name) ? SEC_PRESETS[name] : undefined
}

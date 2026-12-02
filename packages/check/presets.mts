export const CHECK_DOMAIN = 'check'

export const CHECK_PRESETS = Object.freeze({
  'ast-grep': Object.freeze({
    checks: Object.freeze(['ast-grep-config-is-valid']),
    description: 'ast-grep configuration, rule, and rule-test validation',
    domain: CHECK_DOMAIN,
    id: 'check/ast-grep',
    packages: Object.freeze(['@pulk/check']),
  }),
  ci: Object.freeze({
    checks: Object.freeze([
      'coverage-thresholds-are-ratcheted',
      'workflow-actions-are-locked',
      'workflow-token-is-read-only',
    ]),
    description:
      'CI invariant checks: workflow locks, tokens, and coverage thresholds',
    domain: CHECK_DOMAIN,
    id: 'check/ci',
    packages: Object.freeze(['@pulk/check']),
  }),
  recommended: Object.freeze({
    checks: Object.freeze([
      'check-names',
      'paths-follow-source-domains',
      'pulk-config-matches-schema',
    ]),
    description: 'Default Pulk repository invariant checks',
    domain: CHECK_DOMAIN,
    id: 'check/recommended',
    packages: Object.freeze(['@pulk/check']),
  }),
})

export function listCheckPresets() {
  return Object.values(CHECK_PRESETS)
}

export function getCheckPreset(name: string) {
  return Object.hasOwn(CHECK_PRESETS, name)
    ? CHECK_PRESETS[name as keyof typeof CHECK_PRESETS]
    : undefined
}

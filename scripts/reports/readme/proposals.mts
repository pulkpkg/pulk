/**
 * @file Archetype-aware, 3rd-grade reading level README proposals for Pulk's
 *   initial `0.1.0` packages.
 */

import type {
  PackageManifestInput,
  PackageReadmeArchetype,
} from '../../../packages/check/codify/check-package-readmes.mts'

const DEV_INSTALL_PACKAGES = new Set([
  '@pulk/aube-security-scanner',
  '@pulk/bun-security-scanner',
  '@pulk/claude-security-plugin',
])

const UMBRELLA_PRESET_PACKAGES = new Set(['@pulk/ai', '@pulk/sec'])

const PACKAGE_SUMMARIES: Readonly<Record<string, string>> = {
  '@pulk/ai': 'Share AI rules, hooks, and skills across your repos.',
  '@pulk/aube-security-scanner': 'Scan npm installs for malware in Aube.',
  '@pulk/bom': 'Build CycloneDX and SPDX SBOM files from lockfiles.',
  '@pulk/bun-security-scanner': 'Scan npm installs for malware in Bun.',
  '@pulk/check': 'Run repo checks and native code gates.',
  '@pulk/claude-security-plugin':
    'Add Pulk security hooks and MCP tools to Claude Code.',
  '@pulk/cli':
    'Add quality gates, security checks, and zero-dep tools to your repo.',
  '@pulk/core-security-scanner':
    'Shared malware checks used by Pulk security scanners.',
  '@pulk/fmt': 'Format code and shrink image files.',
  '@pulk/guard': 'Check package downloads for malware with a local proxy.',
  '@pulk/lint': 'Lint code with Oxlint, Clippy, and Markdown rules.',
  '@pulk/mcp': 'Run the Pulk MCP server and package lookup tool.',
  '@pulk/opencode-security-plugin':
    'Block malware installs in OpenCode shell commands.',
  '@pulk/pasta': 'Copy small zero-dep modules into your repo.',
  '@pulk/prim': 'Audit and rewrite JS code to use safe primordials.',
  '@pulk/purl': 'Parse, build, and match Package URLs and version ranges.',
  '@pulk/sec': 'Check packages for malware and guard installs.',
  '@pulk/security-patches': 'Share static pnpm patch rules across Pulk repos.',
  '@pulk/ship': 'Pack and publish npm, Cargo, Brew, and Go releases.',
}

const ARCHETYPE_USAGE_SNIPPETS: Readonly<Record<string, readonly string[]>> = {
  '@pulk/cli': ['```sh', 'npx pulk guide', 'npx pulk setup', '```'],
  '@pulk/bom': [
    '```sh',
    'npx pulk-bom . --format cyclonedx --output sbom.cdx.json',
    '```',
  ],
  '@pulk/purl': [
    '```ts',
    "import { PackageURL } from '@pulk/purl'",
    '',
    "const purl = PackageURL.fromString('pkg:npm/%40pulk/purl@0.1.0')",
    'console.log(purl.name, purl.version)',
    '```',
  ],
  '@pulk/prim': ['```sh', 'npx pulk-prim lint --target . --dir src', '```'],
  '@pulk/guard': ['```sh', 'npx pulk-guard --help', '```'],
  '@pulk/aube-security-scanner': [
    'Requires Aube 2.9.0 or newer. Add this to `package.json`:',
    '',
    '```json',
    '{',
    '  "engines": {',
    '    "aube": ">=2.9.0"',
    '  }',
    '}',
    '```',
    '',
    'Add this to `aube-workspace.yaml`:',
    '',
    '```yaml',
    'engineStrict: true',
    'securityScanner: "@pulk/aube-security-scanner"',
    '```',
  ],
  '@pulk/bun-security-scanner': [
    'Requires Bun 1.4.4 or newer. Add this to `bunfig.toml`:',
    '',
    '```toml',
    '[install.security]',
    'scanner = "@pulk/bun-security-scanner"',
    '```',
  ],
  '@pulk/opencode-security-plugin': [
    'Add the plugin to `opencode.json`. OpenCode installs and loads it on startup.',
    '',
    '```json',
    '{',
    '  "plugin": ["@pulk/opencode-security-plugin"]',
    '}',
    '```',
  ],
  '@pulk/claude-security-plugin': [
    'Load the plugin in Claude Code. Keep `pulk-hook-snapshot` and `pulk-mcp` on your `PATH`.',
    '',
    '```sh',
    'claude --plugin-dir node_modules/@pulk/claude-security-plugin',
    '```',
  ],
  '@pulk/core-security-scanner': [
    '```ts',
    "import { scanner } from '@pulk/core-security-scanner'",
    '```',
  ],
  '@pulk/security-patches': [
    'Pin the package, its hash, and static `include` keys in `pnpm-workspace.yaml`:',
    '',
    '```yaml',
    'configDependencies:',
    "  '@pulk/security-patches': 0.1.0+sha512-<digest>",
    'include:',
    "  '@pulk/security-patches':",
    '    - patchedDependencies',
    '```',
  ],
}

const PRESET_USAGE_LINES: Readonly<Record<string, readonly string[]>> = {
  '@pulk/ai': [
    'Run the AI hook gate:',
    '',
    '```sh',
    'pnpm run check',
    '```',
    '',
    'Presets: `ai/recommended`, `ai/claude`, `ai/opencode`.',
  ],
  '@pulk/check': [
    'Run the check gate in your repo:',
    '',
    '```sh',
    'pnpm run check',
    '```',
    '',
    'Presets: `check/recommended`, `check/ci`, `check/ast-grep`.',
  ],
  '@pulk/fmt': [
    'Run the format gate in your repo:',
    '',
    '```sh',
    'pnpm run format',
    '```',
    '',
    'Presets: `fmt/recommended`, `fmt/assets`.',
  ],
  '@pulk/lint': [
    'Run the lint gate in your repo:',
    '',
    '```sh',
    'pnpm run lint',
    '```',
    '',
    'Presets: `lint/recommended`, `lint/strict`, `lint/ast-grep`.',
  ],
  '@pulk/mcp': [
    'Start the Pulk MCP server:',
    '',
    '```sh',
    'npx pulk-mcp',
    '```',
    '',
    'Presets: `mcp/recommended`.',
  ],
  '@pulk/pasta': [
    'List and inline zero-dep modules:',
    '',
    '```sh',
    'npx pulk codemods',
    '```',
    '',
    'Presets: `pasta/recommended`, `pasta/codemods`.',
  ],
  '@pulk/sec': [
    'Run the security gate in your repo:',
    '',
    '```sh',
    'pnpm run check',
    '```',
    '',
    'Presets: `sec/recommended`, `sec/ci`, `sec/strict`.',
  ],
  '@pulk/ship': [
    'Run the release gate in your repo:',
    '',
    '```sh',
    'pnpm run check:release',
    '```',
    '',
    'Presets: `ship/recommended`, `ship/npm`, `ship/cargo`, `ship/brew`.',
  ],
}

export function buildArchetypeProposedReadme(options: {
  readonly pkg: PackageManifestInput
  readonly archetype: PackageReadmeArchetype
  readonly badgeLine?: string | undefined
}): string {
  const { archetype, badgeLine, pkg } = options
  const parts = [`# ${pkg.name}`]
  if (badgeLine) {
    parts.push('', badgeLine)
  }

  if (archetype === 'native-leaf') {
    parts.push('', 'Native binary for this platform.', '')
    return parts.join('\n')
  }

  const summary = PACKAGE_SUMMARIES[pkg.name] ?? `Use ${pkg.name} in your repo.`
  if (archetype === 'preset') {
    const domain = pkg.name.replace(/^@pulk\//u, '')
    const installProse = UMBRELLA_PRESET_PACKAGES.has(pkg.name)
      ? 'Use the Pulk CLI. It adds pinned dev dependencies and wires the gate.'
      : 'Use the Pulk CLI. It adds this package as a pinned dev dependency and wires the gate.'
    parts.push(
      '',
      summary,
      '',
      '## Install',
      '',
      installProse,
      '',
      '```sh',
      `npx pulk setup --presets ${domain} --apply`,
      '```',
      '',
      '## Usage',
      '',
      ...(PRESET_USAGE_LINES[pkg.name] ?? ['```sh', 'pnpm run check', '```']),
      '',
      '## License',
      '',
      'MIT',
      '',
    )
    return parts.join('\n')
  }

  const installCmd =
    pkg.name === '@pulk/bun-security-scanner'
      ? `bun add -D ${pkg.name}`
      : pkg.name === '@pulk/opencode-security-plugin'
        ? `opencode plugin add ${pkg.name}`
        : pkg.name === '@pulk/security-patches'
          ? `pnpm add --config ${pkg.name}`
          : DEV_INSTALL_PACKAGES.has(pkg.name)
            ? `pnpm add -D ${pkg.name}`
            : `pnpm add ${pkg.name}`

  parts.push('', summary, '', '## Install', '', '```sh', installCmd, '```', '')

  const usageLines = ARCHETYPE_USAGE_SNIPPETS[pkg.name] ?? [
    '```ts',
    `import * as pkg from '${pkg.name}'`,
    '```',
  ]
  parts.push('## Usage', '', ...usageLines, '')

  parts.push('## License', '', 'MIT', '')
  return parts.join('\n')
}

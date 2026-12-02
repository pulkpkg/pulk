/**
 * @file Curated task metadata (`describe` + `intents`) for root
 *   `package.json#scripts` tasks indexed in
 *   `data/actions-registry.generated.json`, plus deterministic derivation for
 *   tasks backed by cataloged CLIs.
 */

import type { ScriptCatalogEntry } from './catalog.mts'

export interface CuratedTaskMeta {
  readonly describe: string
  readonly intents: readonly string[]
}

const NODE_SCRIPT_REF_RE = /\bnode\s+(?:--[^\s]+\s+)*([A-Za-z0-9_./-]+\.mts)\b/u

export const CURATED_TASK_META: Readonly<Record<string, CuratedTaskMeta>> = {
  'agent-detection:check': {
    describe: 'Check agent-detection pin versions for drift',
    intents: ['pnpm agent detection check', 'check agent detection pins'],
  },
  'agent-detection:update': {
    describe: 'Update agent-detection pin versions in place',
    intents: [
      'pnpm agent detection update',
      'apply agent detection pin updates',
    ],
  },
  'bench:pg': {
    describe: 'Run pulk-guard (pg) latency and throughput benchmarks',
    intents: ['pnpm bench pg', 'benchmark pulk guard latency'],
  },
  build: {
    describe: 'Build all repository distribution bundles',
    intents: ['build project', 'build dist'],
  },
  'build:code-is-law': {
    describe: 'Build standalone code-is-law hook and check bundles',
    intents: ['build code-is-law bundles', 'build codify bundles'],
  },
  'build:code-is-law:check': {
    describe: 'Verify standalone code-is-law bundles are up to date',
    intents: ['check code-is-law bundles', 'verify codify bundles'],
  },
  'build:codify': {
    describe: 'Build standalone codify ESM check, scoped, and hook bundles',
    intents: ['pnpm build codify', 'run build codify task'],
  },
  'build:codify:check': {
    describe: 'Verify standalone codify ESM bundles are fresh',
    intents: ['pnpm build codify check', 'verify codify bundle freshness'],
  },
  'build:config-schema': {
    describe: 'Build the Pulk config JSON schema validator',
    intents: ['pnpm build config schema', 'regenerate pulk config schema'],
  },
  'build:packages': {
    describe: 'Compile all publishable @pulk/* workspace packages',
    intents: ['pnpm build packages', 'compile pulk workspace packages'],
  },
  'build:pg-action': {
    describe: 'Bundle the Pulk Guard GitHub Action setup-pg.mjs',
    intents: ['pnpm build pg action', 'bundle setup pg github action'],
  },
  'build:prim': {
    describe: 'Build primitive catalog bundles and regenerate catalog index',
    intents: ['pnpm build prim', 'build primitive catalog task'],
  },
  'check:code-as-law': {
    describe: 'Alias for running all unified code-is-law checks',
    intents: ['check code-as-law'],
  },
  'check:code-is-law': {
    describe: 'Alias for running all unified code-is-law checks',
    intents: ['check code-is-law'],
  },
  'check:codify': {
    describe: 'Run all unified code-is-law checks',
    intents: [
      'check all code-is-law rules',
      'check code-is-law',
      'check codify',
      'codify',
    ],
  },
  'check:font': {
    describe:
      'Scan committed font binaries and inline CSS @font-face data URIs for executable tables and unapproved shaping',
    intents: [
      'pnpm check font',
      'check font security',
      'audit committed fonts',
    ],
  },
  'check:package-artifact': {
    describe: 'Pack and verify @pulk/* package tarballs and CLI bins',
    intents: [
      'pnpm check package artifact',
      'verify packed pulk tarballs task',
    ],
  },
  'check:v8-proof': {
    describe:
      'Verify built bundles pass V8 deopt, IC, Latin-1, and keepNames gates',
    intents: ['pnpm check v8 proof', 'verify bundle v8 deopt proof'],
  },
  cover: {
    describe: 'Run unit tests with coverage report',
    intents: [
      'run full test suite with coverage',
      'run coverage report',
      'coverage report',
      'test coverage',
    ],
  },
  'cover:audit': {
    describe: 'Run 99% coverage suite for scripts/audit and scripts/process',
    intents: ['pnpm cover audit', 'coverage audit scripts task'],
  },
  'cover:badges': {
    describe: 'Generate coverage SVG badges',
    intents: ['pnpm cover badges', 'generate coverage badges task'],
  },
  'cover:badges:check': {
    describe: 'Verify committed coverage SVG badges are up to date',
    intents: ['pnpm cover badges check', 'check coverage badges freshness'],
  },
  'cover:bin': {
    describe: 'Run coverage suite for CLI bin entrypoints',
    intents: ['pnpm cover bin', 'run cli bin coverage'],
  },
  'cover:domains': {
    describe: 'Run domain-level coverage suites across packages',
    intents: ['pnpm cover domains', 'run package domain coverage'],
  },
  'cover:dotpulk': {
    describe: 'Run focused native V8 coverage for .pulk/scripts',
    intents: ['pnpm cover dotpulk', 'run dotpulk scripts coverage'],
  },
  'cover:dotpulk:merge': {
    describe: 'Merge native coverage reports for .pulk/scripts',
    intents: ['pnpm cover dotpulk merge', 'merge dotpulk coverage reports'],
  },
  'cover:dotpulk:merge:check': {
    describe: 'Check merged .pulk/scripts coverage meets thresholds',
    intents: [
      'pnpm cover dotpulk merge check',
      'verify dotpulk merged coverage',
    ],
  },
  'cover:dotpulk:merge:floor': {
    describe: 'Enforce merged .pulk/scripts coverage floor ratchet',
    intents: ['pnpm cover dotpulk merge floor', 'check dotpulk coverage floor'],
  },
  'cover:gate': {
    describe: 'Verify coverage metrics pass repository coverage gate',
    intents: ['pnpm cover gate', 'run repository coverage gate'],
  },
  'cover:hooks': {
    describe: 'Run coverage suite for git and agent hooks',
    intents: ['pnpm cover hooks', 'run hooks coverage task'],
  },
  'cover:inlinables': {
    describe: 'Run coverage suite for pasta inlinable modules',
    intents: ['pnpm cover inlinables', 'run inlinables coverage'],
  },
  'cover:oxlint-plugins': {
    describe: 'Run coverage suite for custom oxlint plugins',
    intents: ['pnpm cover oxlint plugins', 'run oxlint plugins coverage'],
  },
  'cover:pg': {
    describe: 'Run cargo llvm-cov coverage over the Rust pg launcher',
    intents: ['pnpm cover pg', 'run pg launcher rust coverage task'],
  },
  'cover:prim': {
    describe: 'Run coverage suite for primitive catalog scripts',
    intents: ['pnpm cover prim', 'run prim catalog coverage'],
  },
  'cover:pulk-guard': {
    describe: 'Run JS and Rust llvm-cov coverage over packages/guard',
    intents: ['pnpm cover pulk guard', 'run pulk guard coverage task'],
  },
  'cover:rolldown-plugins': {
    describe: 'Run coverage suite for custom rolldown plugins',
    intents: ['pnpm cover rolldown plugins', 'run rolldown plugins coverage'],
  },
  'cover:scanners': {
    describe: 'Run coverage suite for security scanners',
    intents: ['pnpm cover scanners', 'run security scanners coverage'],
  },
  'cover:scripts': {
    describe: 'Run focused native V8 coverage for scripts/',
    intents: ['pnpm cover scripts', 'run scripts native coverage'],
  },
  'cover:scripts:floor': {
    describe: 'Enforce scripts/ line coverage floor',
    intents: ['pnpm cover scripts floor', 'check scripts coverage floor'],
  },
  'cover:scripts:merge': {
    describe: 'Merge native coverage reports for scripts/',
    intents: ['pnpm cover scripts merge', 'merge scripts coverage reports'],
  },
  'cover:scripts:merge:check': {
    describe: 'Verify merged scripts/ coverage meets thresholds',
    intents: [
      'pnpm cover scripts merge check',
      'verify scripts merged coverage',
    ],
  },
  'cover:scripts:merge:floor': {
    describe: 'Enforce merged scripts/ coverage floor ratchet',
    intents: [
      'pnpm cover scripts merge floor',
      'check scripts merged coverage floor',
    ],
  },
  'cover:scripts:native': {
    describe: 'Run native V8 coverage over scripts-only lane',
    intents: ['pnpm cover scripts native', 'run scripts only native coverage'],
  },
  'cover:setup': {
    describe: 'Run coverage suite for setup scripts',
    intents: ['pnpm cover setup', 'run setup scripts coverage'],
  },
  'cover:src': {
    describe: 'Run focused native V8 coverage for src/',
    intents: ['pnpm cover src', 'run src native coverage'],
  },
  'cover:src:merge': {
    describe: 'Merge native coverage reports for src/',
    intents: ['pnpm cover src merge', 'merge src coverage reports'],
  },
  do: {
    describe:
      'Route a natural-language intent to its canonical CLI script or task',
    intents: ['pnpm do', 'route intent via pnpm do'],
  },
  'fix:code-as-law': {
    describe: 'Alias for running all safe mechanical code-is-law autofixers',
    intents: ['fix code-as-law'],
  },
  'fix:code-is-law': {
    describe: 'Alias for running all safe mechanical code-is-law autofixers',
    intents: ['fix code-is-law'],
  },
  'fix:codify': {
    describe: 'Run all safe mechanical code-is-law autofixers',
    intents: ['fix all code-is-law rules', 'fix codify'],
  },
  'ico:create': {
    describe: 'Generate multi-size ICO icon files from source images',
    intents: ['pnpm ico create', 'create ico icon file'],
  },
  'jxl:optimize': {
    describe: 'Optimize JPEG XL (.jxl) image assets',
    intents: ['pnpm jxl optimize', 'optimize jxl image assets'],
  },
  lint: {
    describe: 'Run repository linters (images, SVGs, dogfood lint)',
    intents: ['run lint', 'lint repo'],
  },
  'lint:fix': {
    describe:
      'Autofix lint, formatting, image, and SVG issues deterministically',
    intents: ['autofix lint and formatting', 'fix lint', 'lint fix'],
  },
  'lint:images': {
    describe: 'Optimize and verify raster image assets across repository',
    intents: ['pnpm lint images', 'optimize and lint raster images'],
  },
  'lint:svgs': {
    describe: 'Optimize and verify SVG assets across repository',
    intents: ['pnpm lint svgs', 'optimize and lint svg assets'],
  },
  'logo:check': {
    describe: 'Verify generated Pulk logo assets are up to date',
    intents: ['pnpm logo check', 'check generated logo freshness'],
  },
  'logo:generate': {
    describe: 'Regenerate Pulk logo image assets',
    intents: ['pnpm logo generate', 'regenerate pulk logo assets'],
  },
  mcp: {
    describe: 'Launch the compiled Pulk MCP server binary',
    intents: ['pnpm mcp', 'start pulk mcp server'],
  },
  'overrides:doctor': {
    describe: 'Audit package.json overrides consistency with pastoralist',
    intents: ['pnpm overrides doctor', 'audit package overrides task'],
  },
  'overrides:sync': {
    describe: 'Synchronize package.json overrides and pastoralist appendix',
    intents: ['pnpm overrides sync', 'sync package overrides task'],
  },
  prepare: {
    describe: 'Lifecycle prepare hook building distribution bundles',
    intents: ['pnpm prepare', 'run package prepare build'],
  },
  prepublishOnly: {
    describe: 'Assert publish runs inside CI before npm publish',
    intents: ['pnpm prepublishonly', 'assert ci publish guard'],
  },
  'publish:brew': {
    describe: 'Publish Pulk Homebrew formula via canonical publisher',
    intents: ['pnpm publish brew', 'run homebrew publish task'],
  },
  'publish:brew:setup': {
    describe: 'Initialize Homebrew tap repository configuration',
    intents: ['pnpm publish brew setup', 'run homebrew tap setup task'],
  },
  'publish:cargo': {
    describe: 'Publish Rust crate via Trusted Publishing workflow',
    intents: ['pnpm publish cargo', 'run cargo crate publish task'],
  },
  'publish:npm': {
    describe: 'Publish npm package via release workflow',
    intents: ['publish npm package', 'npm publish'],
  },
  pulk: {
    describe: 'Run the built Pulk CLI binary from dist/bin/pulk.cjs',
    intents: ['pnpm pulk', 'run built pulk cli binary'],
  },
  'quality:inventory': {
    describe: 'Generate coverage and quality inventory report across scripts',
    intents: ['pnpm quality inventory', 'generate quality inventory report'],
  },
  'security:report': {
    describe: 'Generate gitleaks redacted HTML/JSON secrets report',
    intents: ['pnpm security report', 'run security secrets report task'],
  },
  'snapshot:update': {
    describe: 'Update test snapshots deterministically',
    intents: ['pnpm snapshot update', 'update unit test snapshots'],
  },
  test: {
    describe: 'Run repository unit and integration test suites',
    intents: ['check why tests are failing', 'run tests', 'run unit tests'],
  },
  'test:cover:native': {
    describe: 'Run native Node V8 coverage test suite',
    intents: ['pnpm test cover native', 'run native v8 test coverage'],
  },
  'test:dogfood': {
    describe: 'Run Pulk dogfood verification test suite',
    intents: ['pnpm test dogfood', 'run dogfood verification task'],
  },
  'test:fuzz': {
    describe: 'Run property-based fuzz testing round',
    intents: ['pnpm test fuzz', 'run fuzz test task'],
  },
  'test:generate': {
    describe: 'Generate contract-driven tests from pasta definitions',
    intents: ['pnpm test generate', 'generate contract tests'],
  },
  'test:image-appearance': {
    describe: 'Run image optimization and visual appearance unit tests',
    intents: ['pnpm test image appearance', 'run image appearance tests'],
  },
  'test:inlinables': {
    describe: 'Run strict pasta inlinable verification suite',
    intents: ['pnpm test inlinables', 'verify pasta inlinables'],
  },
  'test:inlinables:audit': {
    describe: 'Run strict pasta inlinables audit suite',
    intents: ['pnpm test inlinables audit', 'audit pasta inlinables'],
  },
  'test:inlinables:contracts': {
    describe: 'Run strict pasta inlinable contracts test suite',
    intents: ['pnpm test inlinables contracts', 'verify pasta contracts'],
  },
  'test:npm-workspace': {
    describe: 'Run npm workspace registry integration tests',
    intents: ['pnpm test npm workspace', 'run npm workspace tests'],
  },
  'test:oxlint-rules': {
    describe: 'Run custom oxlint plugin rule unit tests',
    intents: ['pnpm test oxlint rules', 'run oxlint rule tests'],
  },
  'test:pg': {
    describe: 'Run pulk-guard and pg shim/tool unit tests',
    intents: ['pnpm test pg', 'run pg shim unit tests'],
  },
  'test:scanners': {
    describe: 'Run security scanner and pulk-guard unit tests',
    intents: ['pnpm test scanners', 'run security scanner tests'],
  },
  'test:vitest:catalog': {
    describe: 'Run Vitest catalog test suite',
    intents: ['pnpm test vitest catalog', 'run vitest catalog tests'],
  },
  'test:wizard': {
    describe: 'Run interactive CLI wizard test suite',
    intents: ['pnpm test wizard', 'run cli wizard tests'],
  },
  'verify:config-schema': {
    describe: 'Verify committed Pulk config schema matches generator',
    intents: ['pnpm verify config schema', 'verify config schema freshness'],
  },
}

export function resolveTaskMeta(
  name: string,
  script: string,
  cliByPath: ReadonlyMap<string, ScriptCatalogEntry>,
): { describe: string; intents?: readonly string[] } {
  const curated = CURATED_TASK_META[name]
  if (curated) {
    return { describe: curated.describe, intents: curated.intents }
  }
  const refMatch = NODE_SCRIPT_REF_RE.exec(script)
  const linkedCli = refMatch?.[1] ? cliByPath.get(refMatch[1]) : undefined
  if (linkedCli && linkedCli.intents && linkedCli.intents.length > 0) {
    const words = name.replaceAll(':', ' ').replaceAll('-', ' ').trim()
    return {
      describe: linkedCli.describe || String(script),
      intents: [`pnpm ${words}`, `run ${words} task`],
    }
  }
  return { describe: String(script) }
}

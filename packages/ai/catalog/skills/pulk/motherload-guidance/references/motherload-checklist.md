# Motherload Fit and Bundler Checklist

## When to use Motherload

- Use [Motherload](https://github.com/colinhacks/motherload) for static, repository-owned `.toml`, `.yaml`, `.yml`, `.jsonc`, `.json5`, `.csv`, `.tsv`, `.md`, `.txt`, and `.env` files inside bundled apps or packages.
- Motherload emits frozen literal modules at build time, removing parser runtime overhead from Rolldown, Vite, esbuild, webpack, Rspack, Next.js, and edge bundles.
- Use format-specific packages such as `@motherload/toml` or `@motherload/yaml` when a project needs only one or two loaders.

## When not to use Motherload

- **Bare `node *.mts` CLIs and Pulk inlined snippets.** Motherload requires `node --import motherload/register` at runtime in Node, which breaks standalone bare-`node` script execution and zero-dependency snippet contracts.
- **Dynamic paths at runtime.** Scripts that read `Cargo.toml`, `pnpm-workspace.yaml`, or workflows from target repos at runtime should parse files dynamically with `yaml` or `smol-toml`.
- **Comment-preserving YAML edits.** Motherload yields plain data values; keep `yaml` (`parseDocument` and `stringify`) when edits must preserve comments, key order, and spacing.
- **Plain JSON files.** Node, Rolldown, and `resolveJsonModule: true` load `.json` natively without a content mapper.

## Setup and build wiring

- Pin Node 24 or newer and TypeScript 7.1 or newer.
- Add the content mapper entry in tsconfig:

```jsonc
{
  "contentMappers": [{ "package": "motherload" }],
}
```

- Pass `--runExternalCode` when calling `tsc --noEmit` in package scripts and CI.
- Register `motherload/vite` in Rolldown, Vite, or Vitest `plugins` (or `motherload/esbuild`, `motherload/webpack`, `motherload/next`, and `motherload/jest` for those toolchains).

## Editor and supply-chain rules

- Configure editor settings (`js/ts.experimental.useTsgo` and workspace TypeScript SDK path) and grant workspace trust so content mappers run in your IDE.
- Honor the repository's 7-day `minimumReleaseAge` soak policy in `pnpm-workspace.yaml` when adding or updating Motherload packages.

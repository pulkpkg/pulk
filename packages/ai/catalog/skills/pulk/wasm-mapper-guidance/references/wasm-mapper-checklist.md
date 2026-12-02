# Wasm Mapper Fit and Bundler Checklist

## When to use wasm-mapper

- Use [wasm-mapper](https://github.com/remorses/wasm-mapper) for small, repository-owned `.wat` or `.wasm` kernels (byte scanning, hashing, `i64` bit math, or `v128` SIMD loops V8 does not autovectorize) when adding a Rust, C, or Zig toolchain is unnecessary.
- TypeScript reads exported signatures directly from the `.wat` or `.wasm` file, preserving `.wat` parameter names and Go-to-Definition with no hand-written `.d.ts` files.

## When not to use wasm-mapper

- **Bare `node *.mts` CLIs and Pulk inlined snippets.** Running `.wat` in Node requires `node --import wasm-mapper/register`, which breaks standalone bare-`node` script execution and zero-dependency snippet contracts.
- **Large compiled or third-party `.wasm` artifacts.** Use [wasmshake](https://github.com/sudo-kw/wasmshake) for post-link tree-shaking and `.wasm` content mapping; register only one content mapper per file extension.
- **Scalar `f64` loops or unbatched calls.** V8 JITs scalar JavaScript well, and JS-to-Wasm buffer copy overhead can cancel out small gains.
- **Complex logic or OS access.** Prefer Rust, C, or a Node-API `.node` addon when code needs OS APIs, threads, or larger module structure.

## Setup and build wiring

- Pin TypeScript 7.1 or newer for content-mapper type checking. Runtime loaders require Node 22.18 or newer (or Bun); `require()` for `.wat` requires Node 22.24 or 24.8 or newer.
- Add the compiler option and content mapper entry in tsconfig:

```jsonc
{
  "compilerOptions": {
    "rewriteRelativeImportExtensions": true,
  },
  "contentMappers": [{ "package": "wasm-mapper" }],
}
```

- Pass `--runExternalCode` when calling `tsc --noEmit` in package scripts and CI.
- Register `wasm-mapper/vite` in Vite, Vitest, Rollup, or Rolldown `plugins`, use `node --import wasm-mapper/register` or `bun --preload wasm-mapper/register` at runtime, or run `wasm-mapper build src dist` next to `tsc`.

## Kernel parity, editor, and supply-chain rules

- Keep exported functions taking linear-memory offsets and lengths (`v128` values never cross into JS), keep the JS reference for randomized parity tests, and keep the `.wat` kernel only if median copy-inclusive benchmarks beat JS.
- Configure editor settings (`js/ts.experimental.useTsgo` and workspace TypeScript SDK path) and grant workspace trust so content mappers run in your IDE.
- Honor the repository's 7-day `minimumReleaseAge` soak policy in `pnpm-workspace.yaml` when adding or updating `wasm-mapper`.

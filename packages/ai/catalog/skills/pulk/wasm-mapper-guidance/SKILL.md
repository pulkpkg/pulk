---
name: wasm-mapper-guidance
description: Import small hand- or agent-written .wat and .wasm kernels as typed modules with wasm-mapper and TypeScript content mappers.
model: claude-haiku-4-5
effort: low
metadata:
  internal: true
---

# Wasm Mapper Guidance

Use [wasm-mapper](https://github.com/remorses/wasm-mapper) when a bundled TypeScript app or package moves a small SIMD or `i64` hot loop into hand- or agent-written `.wat` or `.wasm` without adding a Rust or C toolchain.

1. Read [wasm-mapper-checklist.md](references/wasm-mapper-checklist.md) first to verify fit.
2. Skip `wasm-mapper` for bare `node *.mts` repository scripts, zero-dependency Pulk snippets, large compiled `.wasm` bundles (use `wasmshake` for post-link shaking), OS or syscall work, or scalar `f64` loops that V8 already compiles well.
3. Require TypeScript 7.1 or newer, set `"rewriteRelativeImportExtensions": true`, and declare `"contentMappers": [{ "package": "wasm-mapper" }]` in your tsconfig file.
4. Wire `wasm-mapper/vite` in Vite, Vitest, Rollup, or Rolldown (or `wasm-mapper/register` / `wasm-mapper build` for Node and Bun) and keep a reference JS implementation for parity tests and copy-inclusive benchmarks.
5. Run type checks with `tsc --noEmit --runExternalCode` and keep the `.wat` kernel only when measured benchmarks beat JS.

## Reference

- [Wasm Mapper fit and bundler checklist](references/wasm-mapper-checklist.md)

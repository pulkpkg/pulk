# WebAssembly capability audit

Ship a baseline module first. Use a newer Wasm feature only when the exact compiled
artifact successfully validates and instantiates on every declared runtime/version, and
when a measured workload benefits. Feature tables change faster than deployed runtimes.

## Capability-gated variants

1. Build a portable baseline (bulk memory/SIMD only where the support policy allows).
2. Compile each feature variant with the intended toolchain and flags.
3. At install/CI time, validate and instantiate the actual bytes on the supported Node,
   browser, and embedding versions-not merely `typeof WebAssembly`.
4. Choose a variant through a small probe, cache the outcome, and retain the baseline
   fallback. Test feature and fallback paths for identical results.

Do not enable a proposal merely because a current Node release supports it. The package may
run on a different Node line, Electron, serverless platform, browser, or Wasm engine.

## Shared memory and workers

Node workers can transfer `ArrayBuffer` instances or share `SharedArrayBuffer` instances.
For threaded Wasm, use a `WebAssembly.Memory` created with `shared: true` and an explicit
maximum, compile the module for threads/atomics, and design synchronization before sharing
data. Shared memory does not make a parser automatically parallel: partition independent
work, use atomics only for necessary coordination, avoid false sharing, and measure
contention and queueing.

Growing Wasm memory can replace its backing buffer view. Recreate cached typed-array views
after growth, bound maximum memory, and define a binary-layout version. Prefer offsets and
lengths over host pointers.

## Interop performance

- Batch exported calls; crossing JS/Wasm for every character or AST node usually dominates.
- Pass bytes and numeric offsets in linear memory; avoid repeatedly encoding strings.
- Reuse initialized modules/instances where isolation permits, but measure startup and
  retained memory separately.
- Use memory64, multiple memories, GC, stack switching, or other late features only with
  a deployed-host matrix and a baseline fallback. Toolchain availability is not host support.

## Binary size and post-link shaking

Use [`wasmshake`](https://github.com/sudo-kw/wasmshake) (`npm i -D wasmshake`) to trim dead code, prune `call_indirect` targets, split cold paths, and emit exact `.d.ts` files without recompiling source.

- Static `wasmshake shake` (or `--static-only`) removes unreachable code. Rust LTO, Go, and `wasm-opt` builds need profile-guided shaking (`wasmshake instrument`, representative trace, `wasmshake shake --profile=trace.json`, or `npx wasmshake auto`) for large size and compile-time wins.
- Use `--on-cold=split` for open-ended or untrusted inputs so cold code loads on first use.
- With `--on-cold=trap`, keep the full baseline module as a fallback and feed production trap stacks to `wasmshake heal` to cover missing paths.
- Run `wasmshake verify-shake` on every shaken output to confirm fail-stop parity (identical output or trap, never a silent wrong answer). Avoid `--gc-data-profile` where wrong results are unacceptable (`verify-shake` rejects it).

## Direct .wat kernels and TypeScript content mappers

Use [`wasm-mapper`](https://github.com/remorses/wasm-mapper) (`skill/pulk/wasm-mapper-guidance`) for small hand- or agent-written `.wat` SIMD (`v128`) or `i64` hot-loop kernels where V8 does not autovectorize, with no Rust or C toolchain required.

- On TypeScript 7.1+, `tsconfig.json` `contentMappers` let `tsc` and editors type-check `.wat` and `.wasm` imports directly against real exports with no hand-written `.d.ts` (`wasm-mapper` supports `.wat` and `.wasm` with `.wat` parameter names and Go-to-Definition; `wasmshake` maps `.wasm` so pruned exports fail with `TS2305`).
- Configure one mapper per extension (`.wat` vs. `.wasm`), and keep scalar `f64` math in JavaScript unless benchmarks show a clear gain.

## Sources

- [WebAssembly feature status](https://webassembly.org/features/)
- [WebAssembly JS API and linear memory](https://webassembly.org/getting-started/js-api/)
- [Node worker threads](https://nodejs.org/api/worker_threads.html)
- [wasmshake](https://github.com/sudo-kw/wasmshake)
- [wasm-mapper](https://github.com/remorses/wasm-mapper)

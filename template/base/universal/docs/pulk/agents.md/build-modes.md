# Compiler build modes

Ordinary compiler builds expose two modes: development and production.
Use `pnpm run build` for development and `pnpm run build:prod` for production.
Compiler entrypoints accept `--dev`, `--debug`, or `--prod` when a caller selects the mode directly.
Debug is a development variant. `--debug` and `--dev --debug` select the same debug mode.
Reject production combined with development or debug. An explicit mode takes precedence over any caller default.

The pulk mode resolver lives in `.pulk/scripts/build/mode.mts`.
Repository adapters select compiler options from the resolved mode.
Keep backend selection, optimization levels, link optimization, and WASM optimization inside those adapters.
Production retains the repository's validated performance optimizations and consumes compatible saved PGO data where supported.
Production WASM builds can use [`wasmshake`](https://github.com/sudo-kw/wasmshake) to strip dead code with saved traces.
Verify shaken modules with `wasmshake verify-shake`, prefer `--on-cold=split` or keep a full fallback for `--on-cold=trap`, and skip `--gc-data-profile` when wrong output is unacceptable.
Development selects the available fast backend and preserves useful debug information.
Debug keeps development optimization and incremental compilation settings.
Adapters enable debug symbols, assertions, and supported runtime checks in debug mode.
Debug does not enable logging or tracing by default.
An adapter can expose `build:debug` or `<compiler-entry>:debug` after it implements debug extras.
Declared debug commands must differ from development and production commands.

Reuse compiler caches and separate output paths by mode and target.
Cache identity includes compiler configuration, toolchain, source inputs, and consumed profiles.
Ordinary production builds do not retrain PGO or write tracked profiles.
Run training, profile retuning, and optimization diagnostics through named maintenance commands.
Deployment target selection remains available to release automation.

Publication jobs set `MBX_REMOTE_URL` to an empty value and do not restore
compiler output from Actions cache. A local cache populated by a remote restore
still contains remote-supplied compiler output. Ordinary optimized CI and
benchmark builds can use remote caches. Follow the upstream
[production release guidance](https://github.com/jdx/mr-boxington/blob/main/docs/github-action.md#production-releases).

## Rust `mbx` & `blaze` disk-bloat guards

- Release and production Rust invocations force `CARGO_INCREMENTAL=0` so unmanaged `CARGO_TARGET_DIR`s do not accumulate multi-GB `incremental/` trees.
- Configure `mbx` global GC budgets (`gc.max_total_size`, `gc.max_size`, `gc.min_free_size`, `gc.rustc_max_age`) and keep the `mbx` Cargo shim current (`mbx setup`).
- Guard `blaze` (which has no automatic GC) with a cache-size cap (`PULK_BLAZE_MAX_CACHE_GB` / repo-prefixed `*_BLAZE_MAX_CACHE_GB`, default `8` GiB) that runs `blaze clean --store` before invoking `blaze`, plus a `PULK_DISABLE_BLAZE=1` / `*_DISABLE_BLAZE=1` opt-out that falls back to `mbx`.
- Provide a `clean:rust` maintenance script that removes unmanaged scratch/target dirs while preserving built production outputs (`prod/*/out`).

Keep machine output through the shared `runMain` contract and admit compilation through the heavy-job runner.

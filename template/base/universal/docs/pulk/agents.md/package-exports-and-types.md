# Package exports and types

Keep each npm package clean, small, and easy to load.

## Single-file bundles

Bundle each npm package into a single file.
Do not emit `_chunk-*` files in `dist/`.

## Matched declaration extensions

Match each type file extension to its bundle format:

| Bundle format | Type file |
| ------------- | --------- |
| `.cjs`        | `.d.cts`  |
| `.mjs`        | `.d.mts`  |
| Types only    | `.d.ts`   |

## WASM export maps

For WASM packages, split `"exports"` by runtime:

- Use `"node"` for sync CJS with inlined bindgen glue next to `*.wasm`.
- Use `"browser"` for pure ESM with zero `node:*` imports.
- Use `./worker/<name>` for worker subpaths.

## Smoke tests and export changes

Smoke-test the built `dist/` files after each build.
Scan the whole repo whenever you remove or rename an export.

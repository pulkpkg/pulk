# Artifact identity and ecosystem names

An artifact identity tracks its name, language, kind, and platform.
Scopes, subpaths, and file extensions stay separate.

The shared contract lives in `.pulk/scripts/naming/artifact.mts`.
The `platform-tails-match-naming-domain.mts` check enforces it on npm manifests.

## npm names

Use `-napi-` for N-API `.node` addons and `-exe-` for standalone executables.
Never use `-node-` in a package name.

Both `-napi-` and `-exe-` use the same 8 clean platform tails:

- `darwin-arm64`
- `darwin-x64`
- `linux-arm64`
- `linux-arm64-musl`
- `linux-x64`
- `linux-x64-musl`
- `win32-arm64`
- `win32-x64`

Never add `-gnu` or `-msvc` suffixes. Use `-musl` only on Linux.

| Kind        | Canonical example               | Platform tail        |
| ----------- | ------------------------------- | -------------------- |
| WebAssembly | `@scope/acorn-wasm`             | None                 |
| NAPI addon  | `@scope/acorn-napi-linux-x64`   | 8 clean tails        |
| Executable  | `@scope/acorn-exe-win32-x64`    | 8 clean tails        |

- Library packages (`@8h/parser`, `@8h/query`) list only `-napi-` packages in `optionalDependencies`.
- Use `-exe-` only for standalone CLI packages, not as `optionalDependencies` on N-API library packages.
- A `-napi-` package ships `.node` only and never `bin/`.
- An `-exe-` package ships `bin/` only and never `.node`.
- A `wasm` package has no platform tail and ships neither `.node` nor `bin/`.

## Cargo bindings

Cargo names and npm artifact names are separate fields.
Declare the Cargo package name and Rust crate name for each Rust family.
Never derive either name by replacing dots or hyphens.

For example, bind `acorn-wasm` to Cargo package `acorn-rs-wasm` and crate `acorn_rs_wasm`.
Cargo package names use lowercase ASCII letters, digits, hyphens, or underscores, up to 64 characters.
Crate names use letters, digits, and underscores and start with a letter.

## Bundles and distribution

A toolchain archive is a bundle, not an executable package.
Perry's public GHCR package uses `public/perry` with `build-<input-hash>` OCI manifests.
GHCR names, tags, and release assets keep their own transport contracts.

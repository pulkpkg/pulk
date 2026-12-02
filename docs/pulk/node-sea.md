# Node Single Executable Applications

Use Node.js `v27.0.0-alpha.0.4.0` for Pulk's Node SEA builds, including production builds. This release notarizes `bin/node` in macOS tarballs. That helps the macOS build and sign flow. See the [Node.js 27.0.0-alpha.0.4.0 release notes](https://nodejs.org/en/blog/release/v27.0.0-alpha.0.4.0).

Build SEA files with Node's built-in `--build-sea` flow. Do not add a separate blob injector. The base Node binary's signature does not carry over to the new binary. Sign and notarize the final SEA after you build it. A notarized base binary is not a notarized final app.

This release says alpha, but Pulk SEA builds use it in production as asked. Pin the runtime to `v27.0.0-alpha.0.4.0` so builds stay the same. Test supported features on the real packaged binary.

Node's [SEA documentation](https://nodejs.org/docs/v27.0.0-alpha.0.4.0/api/single-executable-applications.html) explains the built-in flow and signing rules for each OS.

## Multi-platform CI Matrix (`macos-15-intel` / `darwin-x64`)

When building all four Homebrew targets (`macos-arm64`, `macos-x86_64`, `linux-arm64`, `linux-x86_64`) in GitHub Actions, verify that `actions/setup-node` has a matching `darwin-x64` tarball for your `.node-version` (Node 27 alpha/nightly builds may omit `darwin-x64` on `macos-15-intel`). If `darwin-x64` is unavailable for an alpha, pin the SEA build matrix to stable Node 26 (`node-version: '26'`).

## Immutable Homebrew Tap Publishing (`<owner>/homebrew-tap`)

1. **Tap naming:** Use `<owner>/homebrew-tap` (e.g. `aiahpkg/homebrew-tap`) so users install via `brew install <owner>/tap/<name>`.
2. **Bootstrap & rulesets:** Run `node .pulk/scripts/publish/setup-brew.mts --apply` to create/initialize `<owner>/homebrew-tap` (`Formula/.gitkeep` on `main`), configure append-only `main` and immutable `*-v*` / `v*` tag rulesets, and create the `publish-brew` GitHub Actions environment.
3. **GitHub App access:** Grant your PR/Release GitHub App installation access to `<owner>/homebrew-tap` (`Contents: Read & write`, `Pull requests: Read & write`).
4. **Immutable burn-forward:** `publish-brew.yml` verifies an immutable published GitHub Release, attests `Formula/<name>.rb` with SLSA build provenance, and opens a PR (or pushes in `mode=push`) without `--force`. Never overwrite a published tap version—bump to the next SemVer version instead.

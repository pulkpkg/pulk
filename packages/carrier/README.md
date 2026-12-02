# Carrier

Generic self-loading `.node` carrier crates.

- `pulk-carrier-pack`: packs a stripped `.node` file with zstd, SHA-512, and BLAKE3.
- `pulk-napi-carrier`: native `cdylib` that verifies, extracts to a package-namespaced cache, and loads the addon.

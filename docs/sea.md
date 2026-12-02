# Node SEA guidance

Use Node.js `v27.0.0-alpha.0.4.0` and its built-in SEA flow in prod.

## Why signing is needed

The release tar signs `bin/node` on macOS. When you add an SEA blob, the file bytes change. The old sig no longer works.

## Steps for macOS

1. Build the SEA bin with `node --build-sea`.
2. Strip the old sig if needed.
3. Sign the new bin with your Apple cert.
4. Notarize and staple the bin before release.

See [Binary signing](signing/binary.md) for the secret names.

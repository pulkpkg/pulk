---
name: ata-validator-aot
description: Compile and verify zero-dependency ahead-of-time JSON Schema validators with ata-validator.
model: claude-haiku-4-5
effort: low
metadata:
  internal: true
---

# `ata-validator` AOT Guidance

Use [ata-validator](https://github.com/ata-core/ata-validator) ahead-of-time compilation to validate JSON Schema and TypeBox contracts with zero runtime dependencies and zero `new Function` or `eval` calls.

1. Read [ata-aot-checklist.md](references/ata-aot-checklist.md) before adding a compiled schema validator.
2. Install `ata-validator` as a `devDependency` so production bundles and standalone scripts stay dependency-free.
3. Compile your schema from a committed `.mts` build script into `*.generated.mts` (plus sibling `.d.mts` declarations) using `--strict-schema --no-source`, then format with `oxfmt`.
4. Register generated validators in `.config/script-outputs.json` and check freshness in CI with `ata-validator/build` (`verify.verifyOne`).

## Reference

- [Ahead-of-time schema compilation and CI verification checklist](references/ata-aot-checklist.md)

# Ahead-of-Time Schema Compilation and CI Verification Checklist

## Why compile ahead of time

- Compiled modules contain pure static validation code and import nothing at runtime.
- Static modules execute with no `new Function` or `eval`, so they pass `pulk/no-dynamic-codegen`, strict Content Security Policy, Cloudflare Workers, Vercel Edge, and ahead-of-time runtimes.
- Every compiled module writes a sibling `.d.mts` file carrying narrowed TypeScript types and an `isValid` predicate.

## Schema compilation workflow

- Keep `ata-validator` in `devDependencies` (never in runtime `dependencies` unless you also use its runtime or native buffer engine).
- Drive compilation from a committed `.mts` script rather than ad-hoc shell commands, for example:
  `node_modules/.bin/ata compile src/config.schema.json --output src/config.validator.generated.mts --name Config --strict-schema --no-source`.
- Copy `.d.ts` to `.d.mts` alongside `.generated.mts` when downstream ESM callers import explicit `.mts` paths, then format emitted files with `node_modules/.bin/oxfmt`.
- For directory globs, invoke `ata build 'schemas/*.json' --out-dir src/generated` from your `.mts` script. For TypeScript type-first schemas (`schemaOf<T>()`), use `unplugin-ata` in bundled builds.

## CI verification and codify provenance

- Register generated validators in `.config/script-outputs.json` with `checkArgs` so `codify` verifies byte-for-byte freshness.
- Import `verify` from `ata-validator/build` inside your `--verify` script path and call `verify.verifyOne({ schemaFile, moduleFile, schema, generate: 1000 })` to confirm the generated module matches the source schema across 1,000 generated test inputs.

## Pure JavaScript fallback vs native prebuilds

- On Node, optional per-platform `simdjson` prebuilds speed up raw buffer, NDJSON, and batch JSON validation automatically.
- Set `ATA_NO_NATIVE=1` or install with `--omit=optional` when you need pure JavaScript with identical Draft 2020-12 semantics.

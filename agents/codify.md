# Codify and generated data (aliases: code-is-law, code-as-law)

- Name script-generated files `*.generated.<ext>` where the language allows so humans and agents never hand-edit them.
- Store repo-level, non-packaged data (script catalogs, registry lists, benchmark snapshots, PGO profiles) under `data/`, not `.config/`.
- **Deterministic offline outputs**: name `*.generated.<ext>` and register in `.config/script-outputs.json` with `checkArgs: ["--check"]` so `codify` enforces byte-for-byte freshness in CI.
- **Network- or hardware-measured data snapshots** (e.g., live npm registry lists, benchmark timings, PGO profiles): store under `data/`; use `*.generated.<ext>` (without offline `--check`) when refreshed by a script and never hand-edited, or plain `data/*.json` when used as source input for downstream `*.generated.*` artifacts.
- **Script discovery & intent routing**: before writing ad-hoc shell commands, look up canonical CLIs via `node packages/check/codify/route.mts "<intent>"` (backed by `data/actions-registry.generated.json`) or `node packages/check/codify/catalog.mts --find "<query>"` (backed by `data/scripts-catalog.generated.json`).

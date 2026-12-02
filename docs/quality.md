# Pulk quality and dogfooding

Pulk uses the same code and rules it ships to other repos. `pnpm run test:dogfood` builds a temp repo and checks its code. It runs travelling tests and checks that a second build makes no edits.

## Copy ownership

Pulk gives you standalone copies, not one shared runtime. Each repo owns its tools, hooks, and tests. Code goes in `.pulk/scripts/`. Config goes in `.config/`. Copied code runs on its own.

Local `.pulk` files log copy hashes and guard local edits. Private `~/.pulk` stats help you find useful snippets. Projects never import from `~/.pulk`.

## Commands

- `pnpm test`: unit tests and saved regressions.
- `pnpm run lint`: Oxfmt check, then Oxlint errors and warnings.
- `pnpm run test:dogfood`: core checks plus built-consumer checks.
- `pnpm run test:generate -- 42 64`: build fixed tests with seed 42 and 64 inputs per rule.
- `PULK_FUZZ_SEED=42 PULK_FUZZ_ROUNDS=64 pnpm run test:fuzz`: run a fuzz round and save cases for review.
- `pnpm run cover:inventory`: refresh the method contract list.
- `PULK_PYTHON=/path/to/python3 node --test test/pulk/wizard-pty.test.mts`: run six POSIX terminal setup tests in temp repos.

Oxfmt and Oxlint are pinned dev tools. Pick existing installs with `PULK_OXFMT` and `PULK_OXLINT`. Rolldown tests use `PULK_ROLLDOWN_MODULE`. Missing tools fail clearly.

## Copied quality rules

`packages/lint/settings/oxlintrc.json` and `oxfmtrc.json` are the source for `settings/quality`. Pulk builds its root copies and checks them for drift. Custom plugin rules live in `packages/lint/settings/quality-provenance.json`.

The clean consumer tests quality rules, hashing, JSON reads, child processes, safe delete, and the check hook. Grow the dogfood set as you port each recipe. Never hide failures to make a report pass.

## Catalog helpers

- File cleanup and failed snapshot builds use `packages/pasta/src/safe-delete.mts`.
- Snapshot builds and quality scripts use the catalog subprocess runner.
- MCP storage uses `storage-paths` so private state stays separate from copied tools.
- The built check runner embeds `run-check.cjs` from the catalog.

Safe delete needs a clear root and a relative child path. It blocks root deletes, path traversal, Git paths, and symlinks. Missing files pass, and other errors bubble up.

## Strict execution coverage

Set `PULK_VITEST_DIR` and `PULK_ROLLDOWN_MODULE` to existing installs, then run:

```sh
node scripts/quality/pasta/run.mts --strict
node scripts/quality/pasta/contracts.mts --strict
node scripts/cover/merge.mts --check
```

Strict runs copy source files to a temp dir and turn off ignore notes. The check fails if any line, branch, or func does not run.

`pnpm run cover:native` runs native `.mts` tests in a temp workspace. Only byte-matched copies add to source coverage.

`pnpm run cover` gathers native coverage and writes separate reports for `src/`, `scripts/`, and `.pulk/scripts/`. Run `pnpm run cover:src`, `pnpm run cover:scripts`, or `pnpm run cover:dotpulk` for one scope. Pass `-- --glob '*test name*'` to estimate coverage from matching tests.

## Retention

`src/pulk/catalog/lifecycle.json` marks items as active or archived. Archived items keep their IDs. Buggy code stays archived until fixed.

## Replacement map

`packages/pasta/packages/manifest.json` maps package names to local replacement folders. The build uses that map to stage picked packages in a temp workspace.

## Higher-model advisor

The coding agent handles routine work locally. When a change needs deeper review, it asks a higher-model advisor via `.pulk/advisor-policy.json`. The agent owns the final choice and must prove it with real tests.

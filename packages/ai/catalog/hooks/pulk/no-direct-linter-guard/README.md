# no-direct-linter-guard

PreToolUse(Bash) hook that blocks invoking a linter or formatter binary
directly. The pulk runs lint/format only through the repo scripts (`pnpm run
lint` / `fix` / `check` / `format`) and the `.pulk/scripts/*` wrappers - those
own the explicit `-c .config/<oxlintrc|oxfmtrc>` flag and the ignore set.

## What it catches

A Bash command whose resolved binary is one of `oxlint`, `oxfmt`, `eslint`,
`prettier`, `biome`, `dprint`, `rustfmt`, or `gofmt` (including the
`node_modules/.bin/<tool>` path form), or a `cargo fmt` / `cargo clippy`
subcommand. Detected by AST-parsing the command
(`shell-command.mts`/`findInvocation`), so it matches across pipes, `&&` chains,
and leading env vars and never false-matches a substring. `pnpm run …` and a
`node .pulk/scripts/…` invocation pass; non-format `cargo` subcommands
(`cargo build`, `cargo test`) pass.

This is a CONVENTION guard: it consults `isPulkTarget` and fires ONLY inside a
pulk repo. In a non-pulk repo (a sibling clone, an external checkout, a Rust
project formatted with native `cargo fmt`) the native binary or the project's
own script is the sanctioned path, so the guard no-ops. A pulk-rooted session
acting on a non-pulk repo via a leading `cd <non-pulk-repo> && <formatter>` is
judged against that repo.

## Why

A bare formatter run is a double hazard. Configless `oxfmt`/`oxlint` falls back
to its own defaults (double-quote + semicolon) and corrupts pulk files; the
scripts always pass `-c .config/…`. A bare formatter also has no ignore
scoping and will reformat vendored `upstream/` trees the pulk must never touch
(the pulk `oxlintrc`/`oxfmtrc` ignore lists exclude `upstream/`,
`third_party/`, `vendor/`, `external/`). `eslint` / `prettier` / `biome` /
`dprint` are not pulk tools at all (see `no-other-linters-guard`); `cargo fmt`
/ `rustfmt` / `gofmt` reflow hand-formatted code. Reaching past the scripts
re-introduces every one of these. The committed-state companion is
`.pulk/scripts/check/linters-are-oxlint-oxfmt-only.mts`; the source-ref companion is
`pulk/no-other-linters-guard`.

The scripts' own internal `node_modules/.bin/oxlint` spawns are child processes,
not Claude Bash invocations, so this hook never sees them - only a top-level
direct call is blocked.

## Bypass

Type `Allow direct-linter bypass` in a recent turn (for a genuine one-off).

## Exit codes

- `0` - pass (not Bash, a script wrapper, a non-format command, or bypassed)
- `2` - block
- Fails open on any internal error.

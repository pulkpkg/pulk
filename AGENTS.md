# Agent instructions

- [User replies](agents/responses.md) — Keep replies short, and link PRs instead of bare PR numbers.
- [Code design](agents/architecture.md) — Use clear state machines and few CLI flags.
- [Benchmarks](agents/benchmarking.md) — Check `> 3%` slowdowns, skip reverted runs, and share wins.
- [Docs and layout](agents/docs-and-layout.md) — Keep `AGENTS.md` short and write docs at a 3rd grade level.
- [Canon checks](agents/canon.md) — Keep the four Canon checks in `packages/check/canon/`.
- [Upstream and journals](agents/upstream.md) — Scan weekly upstream PRs, lock perf debt floors, and keep timeless 3rd grade story journals.
- [Codify data](agents/codify.md) — Name generated files `*.generated.<ext>` under `data/`.
- [GHCR links](agents/ghcr.md) — Encode package names with `%2F` and never add `/settings`.
- [Smartfonts](agents/smartfonts.md) — Scan smartfonts and block code tables in font files.
- [Portless](agents/portless.md) — Use one `<repo>.localhost` name per repo, never extra subdomains.
- [HTML reports](agents/reports.md) — Build portless HTML reports with Chrome Modern Web Guidance primitives.
- [npm auth](agents/npm-auth.md) — Run npm login, status, and publish through `.pulk/scripts/npm/auth/run.mts`.

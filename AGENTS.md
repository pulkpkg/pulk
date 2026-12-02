# Agent instructions

- [User-facing responses](agents/responses.md) — Keep replies and tool output concise.
- [Architecture and design](agents/architecture.md) — Use explicit state machines and minimal command flags.
- [Benchmarking and iteration](agents/benchmarking.md) — Treat `> 3%` median regressions as a critical-analysis gate (salvage, justify, or revert), skip re-testing reverted states, and port wins across sibling targets.
- [Documentation and lockstep layout](agents/docs-and-lockstep.md) — Enforce doc placement, readability, `AGENTS.md` indexing, and lockstep rules.
- [Canon (shared truth, coverage reuse, and floor ratchets)](agents/canon.md) — Maintain the 4-pillar Canon engine (`dry`, `parity`, `perf`, `cover`) in `packages/check/repo/canon/{run,cover}.mts` as the single source of truth for Pulk and all adopted repos.
- [Codify and generated data](agents/codify.md) — Name generated outputs `*.generated.<ext>` and store repo-level data under `data/` (aliases: `code-is-law`, `code-as-law`).
- [GitHub Container Registry (GHCR)](agents/ghcr.md) — Build canonical package links with percent-encoded names and never append `/settings`.

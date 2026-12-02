# Canon: four checks for shared truth

Pulk owns the four-part Canon tool (`dry`, `parity`, `perf`, `cover`). Every repo that uses Pulk runs the same checks and lowers its floor budgets over time.

## What Canon checks

1. **DRY (`canon:dry`)**: Shares constants from one place, checks `canon: ignore` notes, and caps them in `data/dry/budget.json`.
2. **Parity (`canon:parity` and `canon:ports`)**: Checks `.pulk/canon/*.json` rows, port limits, and opt-out notes in `data/parity/budget.json`.
3. **Perf (`canon:perf`)**: Checks perf baselines, asm budgets, binary size limits, kernel proofs, and deopt configs.
4. **Cover (`canon:cover`)**: Lowers coverage ignores and copied unit tests, and raises `minLinePct` and `minBranchPct` floors in `data/cover/budget.json`.

## Excusing lines at the DRY floor

Some lines cannot share code across bundles or packages. Mark those lines with a short note:

```ts
// canon: ignore-next(self-contained-package) -- @pulk/ai stays separate from packages/sec/bom/api/goog/deps.mts
export const DEPS_DEV_RATE_LIMIT_PER_MINUTE = 60
```

Use `ignore-start` and `ignore-stop` for a block of lines. Do not nest blocks. Every note needs a clear reason after `--`.

## Where the code lives

- [`packages/check/canon/run.mts`](../packages/check/canon/run.mts): runs all four checks.
- [`packages/check/canon/dry.mts`](../packages/check/canon/dry.mts): scans shared constants across languages.
- [`packages/check/canon/parity.mts`](../packages/check/canon/parity.mts): checks `.pulk/canon/*.json` rows and port limits.
- [`packages/check/canon/report.mts`](../packages/check/canon/report.mts): builds `.pulk/reports/canon.html` (gitignored, served via `portless` with `--serve`).
- [`packages/check/canon/cover.mts`](../packages/check/canon/cover.mts): scans coverage ignores and copied tests.
- [`packages/check/repo/commands.mts`](../packages/check/repo/commands.mts): routes `canon*` and `canon:report`.

In adopter repos, `pulk inline repository/commands --apply` copies Canon into `.pulk/scripts/canon/` and adds `canon*` to `package.json`.

## Data files

Canon budgets live under `data/`:

- `data/dry/budget.json`
- `data/parity/budget.json`
- `data/cover/budget.json`
- `data/asm/budget.json`
- `data/binary/budget.json`
- `data/perf/baselines.json`

## Glossary

- **Proof**: an engine or compiler check on built output (V8 proof, ASM proof). Static checks run at build time; runtime probes run in `canon:perf`.
- **Lint**: fast style and bug checks on source files (`pnpm run lint`).
- **Check**: repo-wide policy gates (`check:docs`, `canon`, `check:codify`, `check:font`).
- **Test**: unit, behavior, and fuzz runs (`pnpm test`).

## Commands

```sh
pnpm run canon
pnpm run canon:dry --verbose
pnpm run canon:dry --ratchet
pnpm run canon:ports
pnpm run canon:cover --ratchet
```

# Canon: four pillars of shared truth

**tl;dr** — Pulk owns the four-pillar Canon engine (`dry`, `parity`, `perf`, `cover`). Every repo that uses Pulk runs the same checks and ratchets its floor budgets down over time.

## What Canon checks

Canon groups four core quality floors under one command:

1. **DRY (`check:canon:dry`)** — Keep shared constants and flags in one place and cap inline ignores in `data/dry/budget.json`.
2. **Parity (`check:canon:parity`)** — Check lockstep matrices, catch dead file paths in opt-out reasons, and cap opt-outs in `data/parity/budget.json`.
3. **Perf (`check:canon:perf`)** — Check perf baselines, assembly budgets, binary size ceilings, kernel proofs, and deopt configs.
4. **Cover (`check:canon:cover`)** — Audit coverage ignores across languages, spot copied per-port unit tests, and cap them in `data/cover/budget.json`.

## Where the code lives

Pulk is the single source of truth for Canon:

- [`packages/check/repo/canon/run.mts`](../packages/check/repo/canon/run.mts) — Orchestrates all four pillars and checks Parity and Perf floors.
- [`packages/check/repo/canon/cover.mts`](../packages/check/repo/canon/cover.mts) — Scans coverage ignores and duplicated per-port unit tests.
- [`packages/check/repo/commands.mts`](../packages/check/repo/commands.mts) — Routes `check:canon` and `check:canon:{dry,parity,perf,cover}`.

When a repo runs `pulk inline repository/commands --apply`, Pulk installs both Canon modules into `.pulk/scripts/repository/canon/`, adds the `check:canon*` scripts to `package.json`, and creates a starter `.config/canon.json`.

## Zero-hyphen data layout

Every Canon budget and floor file lives under `data/` with clean folder names:

- `data/dry/budget.json`
- `data/parity/budget.json`
- `data/cover/budget.json`
- `data/asm/budget.json`
- `data/binary/budget.json`
- `data/perf/baselines.json`

## Commands

```sh
# Run all configured Canon pillars
pnpm run check:canon

# Run one pillar at a time
pnpm run check:canon:dry
pnpm run check:canon:parity
pnpm run check:canon:perf
pnpm run check:canon:cover

# Ratchet a budget downward after a floor-breaker win
pnpm run check:canon:parity --ratchet
pnpm run check:canon:cover --ratchet
```

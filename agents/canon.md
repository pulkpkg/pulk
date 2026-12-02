# Canon (shared truth, coverage reuse, and floor ratchets)

- Pulk owns the canonical 4-pillar Canon engine (`dry`, `parity`, `perf`, `cover`) in [`packages/check/repo/canon/run.mts`](../packages/check/repo/canon/run.mts) and [`packages/check/repo/canon/cover.mts`](../packages/check/repo/canon/cover.mts), routed via [`packages/check/repo/commands.mts`](../packages/check/repo/commands.mts).
- Adopting `repository/commands` wires `check:canon` and `check:canon:{dry,parity,perf,cover}` plus starter `.config/canon.json` via [`src/pulk/repo-scripts.mts`](../src/pulk/repo-scripts.mts).
- Keep zero-hyphen data budget paths (`data/{dry,parity,cover}/budget.json`, `data/asm/budget.json`, `data/binary/budget.json`, `data/perf/baselines.json`).
- Reuse shared cross-port unit tests instead of duplicating tests across ports, and ratchet floor budgets downward only (`--ratchet`).
- Read the full guide in [`docs/canon.md`](../docs/canon.md) and the universal member doctrine in [`template/base/universal/docs/pulk/agents.md/canon.md`](../template/base/universal/docs/pulk/agents.md/canon.md).

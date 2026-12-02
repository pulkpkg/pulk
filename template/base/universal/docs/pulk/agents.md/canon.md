# Canon: four pillars of shared truth

Canon enforces four monotonic floor pillars across every Pulk-managed
repository (`dry`, `parity`, `perf`, `cover`) plus the `ports` sub-check from
one shared engine under `.pulk/scripts/repository/canon/{run,dry,parity,report,cover}.mts`
(source of truth: Pulk `packages/check/canon/{run,dry,parity,report,cover}.mts`).

## The four pillars

- **DRY (`canon:dry`)** - Keep shared constants, flags, and wire tags in
  one generated source. Allow inline `// canon: ignore*(<rule>) -- <reason>`
  notes only at true floor boundaries, with downward-only ceilings in
  `data/dry/budget.json`.
- **Parity (`canon:parity` and `canon:ports`)** - Validate
  `.pulk/canon.json` or `.pulk/canon/*.json`, verify declarative
  `port_capabilities` and port sync, verify cited repo paths inside opt-out
  reasons, and ratchet `data/parity/budget.json` (`maxOptOuts`) downward.
- **Perf (`canon:perf`)** - Validate zero-hyphen perf floor manifests
  (`data/perf/baselines.json`, `data/asm/budget.json`,
  `data/binary/budget.json`, `data/asm/proofs.generated.json`,
  `.config/deopt.json`) and configured live verification commands.
- **Cover (`canon:cover`)** - Audit coverage ignore pragmas (`c8`, `v8`,
  `istanbul`, `LCOV_EXCL_*`, `GCOVR_EXCL_*`, Rust `coverage(off)`), catch
  pairing errors and broken citations, require shared cross-port unit-test
  suites instead of duplicated per-port tests, and ratchet
  `data/cover/budget.json` downward.

## Rules

- Configure pillars in `.config/canon.json` (`schemaVersion: 1`, `pillars`).
- Keep zero-hyphen data budget paths: `data/{dry,parity,cover}/budget.json`,
  `data/asm/budget.json`, `data/binary/budget.json`, `data/perf/baselines.json`.
- Never hand-edit budget ceilings upward. After removing ignores, opt-outs, or
  duplicated port tests, run `--ratchet` to lower the floor permanently.
- Edit Canon engine code only in Pulk (`packages/check/canon/`), never in
  consumer copies under `.pulk/scripts/repository/canon/`.

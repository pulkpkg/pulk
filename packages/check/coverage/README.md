# Cumulative coverage

Save unit, integration, and E2E runs as separate receipts. Merge passing runs for the **same OS, arch, Node version, and source bytes**, then check the threshold.

Pin `c8@12.0.0` and `istanbul-lib-coverage@3.2.2`. Set `include`, `exclude`, `platformExclude`, and `threshold` (99) or `minLinePct` and `minBranchPct` in `.config/coverage.json`. Never exclude error handling to meet a goal.

```sh
node .config/coverage/collect.mts --run=attempt-1 --suite=unit --shard=1 -- node --test test/unit/*.test.mts
node .config/coverage/collect.mts --run=attempt-1 --suite=integration --shard=1 -- node --test test/integration/*.test.mts
node .config/coverage/gate.mts coverage-plan.json
node .config/coverage/gate.mts coverage-plan.json --ratchet
```

When measured line or branch coverage beats the floor, the gate prints a `Floor breaker!` hint. Pass `--ratchet` to raise `minLinePct` and `minBranchPct` in `.config/coverage.json`.

Each receipt lives at `.cache/coverage/<platform>-<arch>/<run>/<suite>/<shard>/receipt.json`. A retry needs a new run name. List expected receipts in a plan:

```json
{
  "receipts": [
    ".cache/coverage/linux-x64/attempt-1/unit/1/receipt.json",
    ".cache/coverage/linux-x64/attempt-1/integration/1/receipt.json"
  ],
  "expected": ["attempt-1/unit/1", "attempt-1/integration/1"]
}
```

Bad hashes, failed tests, or mixed platforms fail the gate. The combined report and SVG badges write to `.cache/coverage/<platform>-<arch>/combined/`. Keep native C++ coverage separate; JS coverage does not measure native code.

## Inline GitHub Actions

Add `workflow/native-coverage` with `pulk inline workflow/native-coverage --apply`. It adds `.github/workflows/ci.yml` and the coverage gate. Review existing workflows before replacing them.

The workflow uses inline `run` steps, Git, and the repo's pinned tools. It has no `uses:` actions. Required scripts are `check` and `test:integration`. Results print in job logs and the job summary.

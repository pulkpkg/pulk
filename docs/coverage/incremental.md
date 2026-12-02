# Incremental coverage plan

Reuse costly test proof only when all inputs match. Reports show which suites ran now and which came from a locked receipt.

## Existing tools

- `scripts/cover/native.mts` runs native suites, maps V8 runs to source lines, and writes staged files.
- `scripts/cover/merge.mts` checks source snapshots and merges native and locked runs. It keeps `src`, `scripts`, and `.pulk/scripts` separate.
- `packages/check/coverage` handles locked receipts, merging, and gate checks.
- `.pulk/scripts/cover/shard/inventory.mts`, `shards.mts`, and `shard/gate.mts` check `HEAD`, file lists, run lists, and report hashes for shards.

## Rollout steps

1. **Inventory suite proof.** Save one `coverage-final.json` and receipt per suite or shard. Keep zero-hit lines in the total.
2. **Hash all inputs.** Key receipts by source, `dist`, source maps, tests, fixtures, config, tool versions, OS, arch, and env vars.
3. **Validate locked receipts.** Write to a staging folder, then rename in one step. Failed runs never overwrite good receipts.
4. **Reuse shard receipts.** Reuse a shard receipt only when all lists, runtime, and hashes match. Pass `--force-fresh` to `cover:shard` to rerun.
5. **Merge native receipts.** Check counter shapes, source-map shapes, and provider ID before merging. Union hit spots, never rates.
6. **Report provenance.** Show `executed` or `reused`, commit, time, cache key, and miss reason.
7. **Prove equivalence.** Test cold, warm, and `--force-fresh` runs. Match test sets, source spots, and gate results.

## Focused coverage loop

Start from a full report for the scope you edit. Fix reachable zero-hit code and small branches first.

For native source loops, pass `-- --glob '*<test name>*'` to `pnpm run cover:src`, `pnpm run cover:scripts`, or `pnpm run cover:dotpulk`. Focused runs write to `.cache/pulk/coverage/focused-native/` and never replace full reports. When estimated line coverage hits 99%, the tool reruns the full suite.

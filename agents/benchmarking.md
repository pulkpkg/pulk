# Benchmarking and iteration

- Run benchmarks one at a time in isolation on the same hardware, ISA, and runtime. Compare tracked medians against `data/perf-baselines.json` via `.pulk/scripts/bench/regression.mts` (default threshold `3%`).
- Treat a **`> 3%` median regression** as a critical-analysis gate, not an automatic full revert. Run one source-directed investigation (profile, disassembly, allocations, branches, or harness audit) to see if you can salvage and improve the optimization before reverting.
- Resolve a `> 3%` slowdown by salvaging the change back within `3%`, documenting a mandatory correctness or security exception (or accepted tradeoff), or reverting cleanly.
- Keep useful changes that stay within `<= 3%` when there is no consistent regression. Never repeat unchanged benchmark runs hoping noise disappears.
- When you revert a failed optimization or experiment back to a previously measured state, do not re-benchmark or re-test the reverted state — move directly to the next hypothesis.
- When an optimization wins on one target or hot path, audit sibling targets (`x86_64`, `aarch64`, `wasm32`) and sibling hot paths (other scanners, other bindings) to port the same win before moving on.

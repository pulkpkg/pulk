# Benchmarks

- Treat a `> 3%` median slowdown as a stop sign. Fix it, explain it, or revert it.
- Do not re-run a commit you just reverted. Use the saved baseline instead.
- Share speed wins across sibling targets when they use the same pattern.

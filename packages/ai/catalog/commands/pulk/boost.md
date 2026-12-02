---
description: Drive shared-constants DRY floor consolidation and measured multi-port performance wins (Go -> C++ -> Blood -> Rust -> all targets), excusing irreducible floor lines and ratcheting Canon budgets downward.
---

Run the `optimizing-performance` skill with Canon DRY floor enforcement:

1. **Measure the shared DRY floor first** - run `pnpm run canon:dry --verbose` (or `node .pulk/scripts/repository/canon/run.mts --only=dry --verbose`) to inspect per-language and per-scope floor proximity, generated shared constants, and unexcused duplicates.
2. **Consolidate shared constants & tables** - emit shared constants, byte-class bitmask tables, and wire tags from one `data/` source into `*.generated.*` modules per language, or extract intra-language shared constant modules.
3. **Excuse only true floor boundaries** - when a constant or line cannot be shared further because of language rules, standalone bundle isolation, self-contained workspace packages, or mutable runtime state (such as stateful `/g` regexes), annotate it inline with `// canon: ignore-next(<rule>) -- <reason>` (or `// canon: ignore-start(<rule>) -- <reason>` ... `// canon: ignore-stop`) and ratchet `data/dry/budget.json` downward via `pnpm run canon:dry --ratchet`.
4. **Prioritize bottlenecks and cross-pollinate fastest layouts**:
   - **Go first** - eliminate heap escapes, `string([]byte)` copies, and bounds checks on 256-byte lookup tables (`table[b&0xff]`), pre-size contiguous slices, and use `golang.org/x/sys/cpu` Plan 9 SIMD for hot byte scans.
   - **C++ second** - replace per-token/per-node allocations, pointer chasing, and virtual calls with `std::string_view` spans, flat `uint32_t` index arenas, `constexpr` 256-byte bitmask tables, and runtime-dispatched SSE2/AVX2/NEON scan kernels.
   - **Port Blood wins to Rust and all sibling ports** - wherever Blood's flat AOT value layout, branchless bitmask dispatch, or fused single-pass scan beats Rust or C++, port that exact table and data layout to Rust and then across every sibling port.

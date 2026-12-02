# Fork-bomb and resource-exhaustion guards

Scripts and test harnesses must never spawn unbounded process trees or saturate host CPU, RAM, and disk I/O.

## Structural rules

- Never pass the current module (`import.meta.url`, `import.meta.filename`, `__filename`, or `process.argv[1]`) to `fork()`, `spawn()`, `execFile()`, or `new Worker()`. Combining a parent pool and a worker in one file with an `isMainModule` entrypoint creates an exponential fork bomb if the worker branch falls through. Put worker logic in a dedicated `*.worker.mts` file with no CLI entrypoint, or run sequentially in-process.
- Never run shell fork bombs, background-spawning shell loops (`while ...; do ... & done`), or unbounded parallel launchers (`xargs -P 0`, `xargs -P 9+`, `parallel -j 0`).
- Never size Node.js test or script worker pools to full core counts (`os.availableParallelism()` or `os.cpus().length` with caps `>= 8`). Multiple Node runtimes plus native addon thread pools multiply threads (`N processes * M native threads`) and lock up the host.

## Runtime circuit breakers

Import `.pulk/scripts/process/fork-guard.mts` in test harnesses and process pools:

- Call `assertForkDepth()` at startup and build child environments through `createChildForkEnv()` so `PULK_FORK_DEPTH` aborts nested child spawning immediately at depth `> 1`.
- Bound concurrency with `clampSafeWorkerCount()` (default `2`, ceiling `4`), or prefer single-process streaming (`opendir` async iteration with periodic `setImmediate` yields).
- Call `lowerCurrentProcessPriority()` (`PRIORITY_LOW`) and `assertRssBelowMb()` so background suites yield to interactive UI and abort cleanly before swap exhaustion.

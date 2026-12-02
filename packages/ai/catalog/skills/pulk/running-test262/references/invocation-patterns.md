# Invocation patterns

### Multi-lane (recommended for cross-lane parity checks)

From `packages/acorn`:

| Mode                    | Command                                                                          |
| ----------------------- | -------------------------------------------------------------------------------- |
| All 4 lanes, full suite | `node test/test262-compare.mts`                                                  |
| Subset of lanes         | `node test/test262-compare.mts --lane rust,go`                                   |
| Single category         | `node test/test262-compare.mts --include 'language/expressions/await'`           |
| Single test path        | `node test/test262-compare.mts test/language/statements/class/private-method.js` |

Lanes: `rust`, `go`, `cpp`, `typescript`. Flags forward to each per-lane runner.

### Single-lane

Run `node scripts/test262.mts` inside `packages/acorn/lang/<rust|go|cpp|typescript>`, or `node test/scripts/test262-temporal-runner.mts` inside `native-cli/packages/temporal-infra`.

### Single-case debug

Pass the test path positionally:

```bash
# Single lane
node scripts/test262.mts test/language/expressions/await/await-in-nested-function.js

# All lanes
node test/test262-compare.mts test/language/expressions/await/await-in-nested-function.js
```

### Targeted filtering

| Flag                         | Example                                                        |
| ---------------------------- | -------------------------------------------------------------- |
| `--include` (path regex)     | `node scripts/test262.mts --include 'export'`                  |
| `--exclude` (path regex)     | `node scripts/test262.mts --exclude 'surrogate'`               |
| `--category` (feature group) | `node scripts/test262.mts --category module`                   |
| Combined                     | `node scripts/test262.mts --include 'class' --exclude 'async'` |

### Vitest-integrated mode

Each repo also wires a vitest test that wraps the runner. Useful for CI integration and selective re-runs:

```bash
pnpm exec vitest run test/unit/test262.test.mts             # pulk-ai acorn
pnpm exec vitest run test/unit/test262-temporal.test.mts    # native-cli temporal
```

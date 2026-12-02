# Upstream watch and ranked backlog

Pulk tracks upstream repos and submodules each week.
It scans three lenses: `perf`, `features`, and `issues`.
It ranks each PR and saves one clean backlog file.

## What it does

- Reads `.config/upstream.json` and `.gitmodules` to find tracked repos.
- Splits long date spans into 30-day windows so GitHub searches stay full.
- Saves all items, submodule pins, and weekly cursors in `data/upstream/backlog.json`.
- Keeps your picks across runs: `untried`, `adopted`, `adapted`, `beaten`, `rejected`, and `not-applicable`.
- Supports `--reclassify` to re-score saved items and `--curate-file=<path>` for batch status edits.
- Locks untried perf counts in `data/upstream/budget.json` so debt only drops.
- Builds an interactive HTML report with filters and cursors at `.pulk/reports/upstream.html`.
- Builds a perf audit report with floor checks at `.pulk/reports/upstream/perf.html`.

## Commands

```sh
node .pulk/scripts/repository/commands.mts upstream:watch
node .pulk/scripts/repository/commands.mts upstream:check
node .pulk/scripts/repository/commands.mts upstream:report
node .pulk/scripts/repository/commands.mts upstream:perf-report
```

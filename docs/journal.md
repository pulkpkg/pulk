# Timeless story journal

Pulk checks speed journals for plain 3rd-grade text and zero dates.
It turns one JSON file into a clear story with chapters and an HTML page.

## What it checks

- Blocks dates, clock times, and stage tags like `Round 1` or `Wave 2`.
- Checks grade `<= 3.9` and lines `<= 22` words.
- Checks chapter IDs and `owner/repo#num` PR links.
- Splits each part into kept wins, cut tries, and next picks.
- Pulls open perf PRs from `data/upstream/backlog.json`.
- Builds a filterable HTML page at `.pulk/reports/journal.html`.

## Commands

```sh
node .pulk/scripts/repository/commands.mts journal:render
node .pulk/scripts/repository/commands.mts journal:check
node .pulk/scripts/repository/commands.mts journal:report
```

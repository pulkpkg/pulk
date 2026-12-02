# pulk-drift-guard

PreToolUse guard. Blocks an Edit / MultiEdit / Write to a **root copy** of a
byte-controlled pulk path, a `template/base/universal` mirror / optional entry, that
**would drift** from its resolved template source, pointing at
`template/base/universal/<path>` + the re-sync instead.

## Why

A pulk-controlled file is distributed to every member by two channels - the
GitHub-Release bundle and the commit sync - and both read the SAME canonical
source, `template/base/universal/<path>`. Editing the root copy drifts it from that source:
the next sync overwrites the edit, or the pulk ships a root copy that
silently disagrees with `template/base/universal` - the incident that shipped a stale
`release-github.yml` / `publish-npm.yml`. Full rationale:
[`pulk-controlled-drift`](../../../../../template/base/universal/docs/pulk/agents.md/pulk-controlled-drift.md).

## Scope

- Fires only when the post-edit text would actually DIFFER from the resolved
  template winner - an idempotent edit is never blocked.
- Never fires on a path under `template/` (the canonical source), on an
  EXPECTED / PRESET / native-handler path (content varies per repo), or in a
  member repo (no `template/base/universal` → that is no-pulk-fork-guard's job).
- Convention-scoped (`isPulkTarget`): stands down in a non-pulk clone.
- Belt scan:
  `.pulk/scripts/check/pulk-controlled-files-are-classified.mts` asserts
  every `template/base/universal` file is classified into a channel (Assertion A) and
  reports drifted root copies (Assertion B).

## Bypass

`Allow pulk-drift bypass` - rare; e.g. an intentional root-copy edit you
will fold back into `template/base/universal` in the same change.

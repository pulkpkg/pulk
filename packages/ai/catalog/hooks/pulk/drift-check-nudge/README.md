# drift-check-nudge

Stop hook that nudges when an assistant turn edits a pulk-canonical surface (CLAUDE.md, hooks/, external-tools.json, .github/actions/, lockstep.json, cache-versions.json, .gitmodules) without mentioning a sync / drift check / sync.

## Why

Pulk repos drift fast when one repo bumps a shared resource and the others aren't updated. CLAUDE.md's "Drift watch" rule requires: edit in repo A, reconcile in repos B/C/D in the same PR or open a `chore(pulk): sync …` follow-up.

## What it catches

Assistant turn that:

1. Mentions a drift surface - `external-tools.json`, `template/CLAUDE.md`, `template/.claude/hooks/`, `.github/actions/`, `lockstep.json`, `setup-and-install`, `cache-versions.json`, `.gitmodules`.
2. AND uses an edit verb (`updated`, `edited`, `bumped`, `added`, `removed`, `landed`, etc.).
3. AND does NOT mention `sync` / `sync` / `drift` / `pulk` / `other repos` / `downstream` / `chore(pulk)` / `re-sync`.

## Test

```sh
pnpm test
```

# Source provenance

Pulk tracks where copied files come from.

- `.pulk/snippets.lock.json` stores file hashes for copied files.
- `packages/pasta/packages/manifest.json` maps pkg names to local folders.
- `data/bundles/jouet/` stores pinned Jouet files and hashes.

Run `pulk inspect --json` to view lock state with no edits.

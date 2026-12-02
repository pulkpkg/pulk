# Built layout and copies

The built CLI, MCP server, and catalog live in `dist/`.

## Built bundle

Run `pnpm run build` to build `dist/`. It writes:

- `dist/bin/pulk.mts` (CLI entry)
- `dist/src/pulk/mcp/server.mts` (MCP server)
- `dist/src/pulk/catalog/` (runtime catalog)

The build bundles dev deps, so runtime commands need no extra install.

## Copied files in a repo

When you run `pulk setup` or `pulk inline`, Pulk copies files into your repo:

- `.pulk/scripts/`: runnable tools and checks.
- `.pulk/config.json`: your saved picks.
- `.pulk/snippets.lock.json`: file hashes to catch local edits.
- `.config/`: tool config files.

You own the copied files. Pulk never edits them on its own.

## Private user state

Pulk stores local caches and snapshots in `~/.pulk/` (or `PULK_HOME`). Projects never import from `~/.pulk/`.

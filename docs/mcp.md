# Pulk MCP server

The Pulk MCP server gives agents fast read-only tools.

## Start the server

Build `dist/` first, then run:

```sh
pnpm run build
node dist/src/pulk/mcp/server.mts
```

You can also run `pnpm run mcp`.

## Core tools

- `discover_contexts`: list repo roots with no edits.
- `catalog`: list tools, hooks, and settings.
- `inspect`: show lock state and hashes.
- `plan`: show what `setup` or `inline` will write.

## Storage

The MCP server shares its cache with the CLI. State lives in `~/.pulk/`. Read-only tools make no edits.

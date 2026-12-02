# @pulk/claude-security-plugin

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/claude-security-plugin.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

Add Pulk security hooks and MCP tools to Claude Code.

## Install

```sh
pnpm add -D @pulk/claude-security-plugin
```

## Usage

Load the plugin in Claude Code. Keep `pulk-hook-snapshot` and `pulk-mcp` on your `PATH`.

```sh
claude --plugin-dir node_modules/@pulk/claude-security-plugin
```

## License

MIT

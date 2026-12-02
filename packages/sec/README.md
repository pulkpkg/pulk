# @pulk/sec

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/sec.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

One security pack for Bun, Aube, OpenCode, Claude Code, and JS apps.

## Install

Use the Pulk CLI. It adds this pack as a pinned dev dep and wires the gate.

```sh
npx pulk setup --presets sec --apply
```

## Usage

- **Bun** (`bunfig.toml`): `scanner = "@pulk/sec"`
- **Aube** (`aube-workspace.yaml`): `scanner: "@pulk/sec"`
- **OpenCode** (`opencode.json`): `"plugin": ["@pulk/sec"]`
- **Claude Code**: `claude --plugin-dir node_modules/@pulk/sec`

Subpaths: `@pulk/sec/presets`, `@pulk/sec/scanners`, `@pulk/sec/opencode`, `@pulk/sec/pg`.

## License

MIT

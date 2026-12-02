# @pulk/lint

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/badges/lint.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

Lint code with Oxlint, Clippy, and Markdown rules.

## Install

Use the Pulk CLI. It adds this package as a pinned dev dependency and wires the gate.

```sh
npx pulk setup --presets lint --apply
```

## Usage

Run the lint gate in your repo:

```sh
pnpm run lint
```

Presets: `lint/recommended`, `lint/strict`, `lint/ast-grep`.

## License

MIT

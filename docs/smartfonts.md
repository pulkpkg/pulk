# Smartfonts

Smartfonts can run code inside a font file when an app draws text. Pulk scans font files and blocks bad font tables.

## Why Pulk checks fonts

Some font files hold code tables:

- Graphite: `Feat`, `Glat`, `Gloc`, `Silf`, `Sill`
- Apple AAT: `mort`, `morx`

`check:font` flags these tables if policy blocks them.

## Where the checks live

- `packages/check/font/`: TypeScript font check (`pnpm run check:font`).
- `packages/guard/src/font_inspector/`: Rust font check used by `@pulk/guard`.

## Run the check

```sh
pnpm run check:font
```

Keep font files clean and free of code tables.

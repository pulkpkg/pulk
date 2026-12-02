# ast-grep rules

Pulk uses `ast-grep` (`sg`) with `sgconfig.yml` to catch risky code patterns.

## Run ast-grep

```sh
pnpm run lint
```

`pnpm run lint` runs `oxfmt`, `oxlint`, and `ast-grep` checks.

## Rule layout

- `sgconfig.yml`: points to rule and test folders.
- Rules check TypeScript and JavaScript files in `src/`, `packages/`, `scripts/`, and `.pulk/scripts/`.
- Each rule has a clear ID, message, and test cases.

## Add or edit a rule

1. Add or edit the YAML rule file.
2. Add matching valid and invalid test cases.
3. Run `pnpm run lint` to verify all rules pass.

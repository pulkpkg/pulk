# Smartfonts

- Inspect font files in `packages/check/font/` and `packages/guard/src/font_inspector/`.
- Block executable font tables such as `Feat`, `Glat`, `Gloc`, `Silf`, `Sill`, and `mort`/`morx` when policy forbids them.
- Run `pnpm run check:font` after any font rule change.

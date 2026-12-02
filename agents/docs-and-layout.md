# Docs and layout

- Keep `AGENTS.md` as a short bullet list that links to `agents/*.md`. Do not put code blocks, tables, or long text in `AGENTS.md`.
- Put docs under `docs/`, `agents/`, or `skills/`. Never put `.md` files in `.pulk/` (except `.pulk/scripts/setup/disabled-ca-dir/README.md`).
- Store Canon parity data in `.pulk/canon.json` or `.pulk/canon/*.json`.
- Write local [HTML reports](reports.md) under `.cache/pulk/reports/` or `.pulk/reports/` and serve them on `<repo>.localhost` with `portless`.
- Write docs at a **3rd grade reading level** (Flesch-Kincaid `<= 3.9`, sentences `<= 28` words). Use active voice, present tense, and plain words. Skip dates, phase tags, Latin short forms, and hype words.
- Keep `docs/` paths free of hyphens and avoid redundant `docs/<repo>/` folders; `data/codify/layout.json` ratchets hyphenated `scripts/` paths and single-file subdirs.
- Run `node packages/check/repo/commands.mts check:docs` to check placement, links, and reading level.
- Run `packages/check/codify/checks/package-readmes.mts` to check package READMEs.

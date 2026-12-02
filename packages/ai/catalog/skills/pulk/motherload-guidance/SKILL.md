---
name: motherload-guidance
description: Import static data files as typed modules in bundled apps with Motherload and TypeScript content mappers.
model: claude-haiku-4-5
effort: low
metadata:
  internal: true
---

# Motherload Guidance

Use [Motherload](https://github.com/colinhacks/motherload) when a bundled TypeScript app or package imports static non-JSON data files as typed literals.

1. Read [motherload-checklist.md](references/motherload-checklist.md) first to verify fit.
2. Skip Motherload for bare `node *.mts` repository scripts, zero-dependency Pulk snippets, dynamic file paths, comment-preserving YAML edits, or plain `.json` imports.
3. Require Node 24 or newer and TypeScript 7.1 or newer, then declare `"contentMappers": [{ "package": "motherload" }]` in your tsconfig file.
4. Add `motherload/vite` (or the matching bundler plugin) so the bundle ships plain JavaScript literals with zero runtime parser weight.
5. Run type checks with `tsc --noEmit --runExternalCode` and verify the built bundle runs cleanly in CI.

## Reference

- [Motherload fit and bundler checklist](references/motherload-checklist.md)

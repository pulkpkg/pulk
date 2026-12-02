---
name: reylo-guidance
description: Build and verify SQL-first typed queries with Reylo and TypeScript content mappers.
model: claude-haiku-4-5
effort: low
metadata:
  internal: true
---

# Reylo Guidance

Use [Reylo](https://reylo.dev/) when you need SQL-first typed queries verified against a live or local database engine instead of an ORM query builder.

1. Read [reylo-checklist.md](references/reylo-checklist.md) before wiring a new database query layer.
2. Pick PostgreSQL, SQLite, or MySQL, then pin matching `reylo` and `@reylosql/<dialect>` package versions together with `typescript` 7.1 or newer.
3. Keep `schema.sql` as the single schema source of truth, store parameterized queries in `.sql` files, and exclude `.reylo/` build caches from Git.
4. Wire `reylo/register` at runtime from `.mts` files and `reylo/vite` in Vite, Vitest, or Rolldown builds.
5. Check query types in CI with `tsc --noEmit --runExternalCode` and test query behavior and transaction rollback with synthetic databases.

## Reference

- [Reylo setup and verification checklist](references/reylo-checklist.md)

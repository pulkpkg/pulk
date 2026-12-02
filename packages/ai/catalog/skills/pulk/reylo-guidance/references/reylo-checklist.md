# Reylo Setup and Verification Checklist

## When to use Reylo

- Use [Reylo](https://reylo.dev/) when raw SQL matches your problem better than a hand-written ORM builder.
- Reylo prepares queries against a real database engine so TypeScript infers parameter types, nullability, row shapes, and cardinality (`one`, `many`, `maybeOne`) without code generation.
- For existing Pulk services built on Drizzle and Postgres, keep Drizzle unless you migrate the store intentionally.

## TypeScript 7.1 content mappers

- Declare Reylo in `contentMappers` inside a dedicated `.config/` or query-scoped tsconfig file.
- Pass `--runExternalCode` when running `tsc --noEmit` so the compiler loads the content mapper.
- Pin matching versions of `reylo`, `@reylosql/<dialect>` (for example, `@reylosql/sqlite`), and `typescript` 7.1 or newer together.

## Schema and `.reylo/` hygiene

- Keep `schema.sql` as the single source of truth shared by runtime initialization and build-time query checks.
- If your pinned `reylo` version does not read `schema:` from `.reylo.yaml`, run a committed `.mts` preparation script to build `.reylo/schema.sqlite` atomically from `schema.sql` using a content hash.
- Add `.reylo/` to `.gitignore` so local schema databases and caches never commit to Git.

## Runtime and test wiring

- Register `reylo/register` in your `.mts` application entrypoint before importing query modules.
- Run Node scripts from files rather than inline `node` eval commands; early `reylo` releases fail in loader workers when `--input-type=module` is inherited.
- Add `reylo/vite` to your Vite, Vitest, and Rolldown plugin lists so `.sql` imports resolve during bundles and tests.
- Keep native driver connections such as `node:sqlite` and synchronous transaction wrappers (`runSync`) intact.
- Gate CI on both the query type check (`tsc --noEmit --runExternalCode`) and synthetic in-memory tests covering inserts, updates, and rollbacks.

## Query security

- Put static parameterized SQL inside `.sql` query files only.
- Never splice untrusted strings into SQL text or bypass prepared parameters.

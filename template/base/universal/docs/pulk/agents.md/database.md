# Database & ORM

When a Pulk repo needs a database, use **PostgreSQL**, **Drizzle ORM**, and the `postgres` JavaScript driver on Node.js. Pin the runtime and driver for each application, and use the same runtime in production and tooling.

## The choices, and why

- **Postgres, not SQLite/MySQL/Mongo.** `depot` standardized on Postgres; Pulk follows so schemas, migrations, and operational knowledge transfer across repos.
- **Drizzle ORM or Reylo, not Prisma/Kysely/TypeORM.** Drizzle is TypeScript-first, ships its schema as code (no separate DSL), and has a thin runtime. depot uses `drizzle-orm/pg-core` for table definitions and the typed query builder. When a project benefits from raw SQL verified by a real database engine (PostgreSQL, SQLite, or MySQL), use **[Reylo](https://reylo.dev/)** with TypeScript 7.1 content mappers (`tsc --noEmit --runExternalCode`) and follow `skill/pulk/reylo-guidance`.
- **`postgres` as the driver.** Use `drizzle-orm/postgres-js` with the `postgres` npm package. Keep the driver choice explicit in `db.mts`; avoid runtime-specific built-in SQL APIs.
- **`pglite` for tests.** `@electric-sql/pglite` + `drizzle-orm/pglite` give an in-process Postgres with no external server, so CI and unit tests run the real dialect without a container. depot's test-helpers wire this.

## Layout (per data-owning package)

```text
packages/<pkg>/
  .config/drizzle.config.mts     # drizzle-kit config (NOT root drizzle.config.ts)
  schema/
    index.mts                    # re-exports every table + relations
    <domain>.mts                 # pg-core table defs, one file per domain
  db.mts                         # createDb() factory: driver + pooled client + schema bind
  migrations/                    # drizzle-kit generated .sql (NOT .mts)
```

All TypeScript files are `.mts` per the pulk `.mts`-runner rule: config, schema, and `db.mts`. drizzle-kit's esbuild-based loader reads `.mts` for both the config and the `schema:` target (verified, drizzle-kit 0.31.9). The one exception is `migrations/`: drizzle-kit _generates_ those as plain `.sql` DDL files (+ a `meta/` snapshot dir), not TypeScript. They're generated data artifacts, like a lockfile, so the `.mts` rule does not apply; never hand-rename a migration to `.mts`.

- **`.config/drizzle.config.mts`**, not a root `drizzle.config.ts`. Per the pulk `.config/` placement + `.mts`-runner rules. drizzle-kit reads it via `--config .config/drizzle.config.mts`. <!-- docs-refs-ignore: convention path for drizzle-using member repos -->
- **`schema/` directory**, one file per domain, with an `index.mts` barrel that `db.mts` binds. Don't inline tables in `db.mts`.
- **`db.mts` is the single client factory.** One `createDb(options)` that takes pool config as typed options (no `process.env` reads inside it) plus a `createDbFromEnv()` that reads the DB URL env var. the `db.mts` in `depot/packages/store/` is the reference shape (depot predates the pulk `.mts` convention; new repos use `.mts`).

## .config/drizzle.config.mts

Generic, repo-agnostic: no table definitions, no repo-specific schema
paths or database name. Copy verbatim; the only thing a repo supplies is
its `DATABASE_URL`.

<details>
<summary><b>Detail</b> - the worked steps (2 snippets)</summary>

```ts
import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  dialect: 'postgresql',
  // Paths are resolved relative to the directory drizzle-kit runs in
  // (process cwd = package root), NOT the config file's location. So
  // `./schema` / `./migrations` stay package-root-relative even though
  // the config itself lives under `.config/`.
  schema: './schema/index.mts',
  out: './migrations',
  dbCredentials: {
    // The application reads POSTGRES_URL first, then DATABASE_URL, and
    // passes the selected URL explicitly to drizzle-kit.
    url: process.env['POSTGRES_URL'] ?? process.env['DATABASE_URL']!,
  },
})
```

drizzle-kit accepts the `.mts` extension and an explicit `--config` path
(verified with drizzle-kit 0.31.9: its esbuild-based loader bundles
`.config/drizzle.config.mts` and runs). Invoke from the package root so <!-- docs-refs-ignore: convention path for drizzle-using member repos -->
the cwd-relative `schema` / `out` paths resolve:

```bash
pnpm exec drizzle-kit generate --config .config/drizzle.config.mts
pnpm exec drizzle-kit migrate  --config .config/drizzle.config.mts
```

Wire those as `db:generate` / `db:migrate` package scripts so callers
never retype the `--config` path.

</details>

## Driver wiring

Node.js:

```ts
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'

const client = postgres(url, { max: poolSize, connect_timeout, idle_timeout })
export const db = drizzle(client, { schema })
```

Use this driver consistently across local development, tooling, and production so `db.mts` has one implementation path.

## Env var precedence

Use one URL environment variable, with an explicit precedence:

1. An explicit `url` argument to `createDb`.
2. `POSTGRES_URL`, preferred when a service connects to multiple data stores.
3. `DATABASE_URL`, for hosts that provide the conventional single-database variable.

`createDbFromEnv()` reads those variables and passes the URL explicitly. Do not assume libpq's `PG*` variables are assembled into a URL by the Node driver.

## Validation: TypeBox and `ata-validator` AOT, not the ORM

Drizzle and Reylo cover the database boundary (table shape, SQL parameters, and query types). For data crossing a _wire_ boundary (API requests, config files, and IPC payloads), define schemas with **`@sinclair/typebox`** (or JSON Schema) and compile static validators ahead of time with **`ata-validator`** (`ata compile --strict-schema --no-source`). AOT-compiled `*.generated.mts` validators ship zero runtime dependencies and zero `new Function` or `eval` calls, and CI checks schema parity with `ata-validator/build` (`skill/pulk/ata-validator-aot`). Don't reach for zod, valibot, or runtime codegen validators. The two layers complement each other: TypeBox and `ata-validator` guard the wire boundary, while Drizzle or Reylo types the database boundary.

## When NOT to add a database

Most pulk repos are libraries, parsers, or CLIs with no persistent state; they need no database at all. Don't add Drizzle/Postgres speculatively. The stack applies only when a repo genuinely persists relational state - a service, a registry API, an events store. A cache or a flat-file index is not a database need.

## Reference implementation

`depot/packages/store/` is the canonical worked example: `db.ts` (pooled postgres-js client with typed pool options), `schema/` (pg-core tables), `drizzle.config.ts` (being migrated to `.config/drizzle.config.mts` per pulk convention) <!-- docs-refs-ignore: convention path for drizzle-using member repos -->, and pglite-backed test-helpers. `depot/packages/events-store/` shows a second data domain with the same shape.

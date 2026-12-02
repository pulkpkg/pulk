/*
 * @file TypeBox schema for the per-pulk-repo pulk config consumed
 *   by `commit-sync`. The config lives at
 *   `.config/repo/pulk.json` (the segregated member surface —
 *   see `findPulkConfig` in `paths.mts`). Each pulk repo
 *   (pulk-lib, pulk-cli, ultrathink, …) ships this config declaring its
 *   `layout` + `native` axes plus any per-repo opt-ins. The runner reads it to
 *   decide which optional files the repo is expected to ship and which it must
 *   not ship. Source-of-truth flow:
 *
 *   - This TypeBox source → `Static<typeof PulkConfigSchema>` for
 *     typed reads in the runner.
 *   - `pulk-emit-schema.mts` writes
 *     `.config/repo/pulk-schema.json` (draft 2020-12) next to the
 *     per-repo config.
 *   - The per-repo config references the JSON Schema via its `$schema` field for
 *     IDE autocompletion. Byte-identical across the pulk via
 *     commit-sync's IDENTICAL_FILES.
 */

import { Type } from '@sinclair/typebox'

import { AppleSchema } from '../pulk-schema/apple.mts'
import {
  BuildSchema,
  RepoSchema,
  SecondarySchema,
} from '../pulk-schema/build.mts'
import { BuildStubsSchema } from '../pulk-schema/build-stubs.mts'
import { CapabilitiesSchema } from '../pulk-schema/capabilities.mts'
import {
  ClaudeSchema,
  GithubSchema,
  WorkflowsSchema,
  WorkspaceSchema,
} from '../pulk-schema/ci.mts'
import { DesignSchema } from '../pulk-schema/design.mts'
import { DockerSchema } from '../pulk-schema/docker.mts'
import { DocsSchema } from '../pulk-schema/docs.mts'
import { GhcrSchema } from '../pulk-schema/ghcr.mts'
import { NapiSchema } from '../pulk-schema/napi.mts'
import { CredentialsSchema } from '../pulk-schema/credentials.mts'
import {
  PathsAllowlistEntrySchema,
  ReleaseSchema,
} from '../pulk-schema/policy.mts'
import {
  CoverageSchema,
  CoverSchema,
  VitestSchema,
} from '../pulk-schema/testing.mts'
import {
  AiSchema,
  HooksSchema,
  LintSchema,
  LockstepSchema,
  ScriptsSchema,
  ViteSchema,
} from '../pulk-schema/tooling.mts'

import type { Static } from '@sinclair/typebox'

// ---------------------------------------------------------------------------
// Top-level config.
// ---------------------------------------------------------------------------

export const PulkConfigSchema = Type.Object(
  {
    $schema: Type.Optional(
      Type.String({
        description:
          'JSON Schema reference for editor autocompletion. Conventionally `./pulk-schema.json` — both the config and its schema live side-by-side in `.config/`.',
      }),
    ),
    schemaVersion: Type.Literal(1, {
      description:
        'Schema version. Bump on breaking changes; readers gate on it.',
    }),
    repoName: Type.String({
      pattern: '^[a-z0-9][a-z0-9-]*$',
      description:
        'Canonical repo basename (e.g. `pulk-lib`, `ultrathink`). Used for shape-independent exemptions like the oxlint `pulk-lib` carve-out.',
    }),
    repo: RepoSchema,
    build: BuildSchema,
    secondaries: Type.Optional(
      Type.Array(SecondarySchema, {
        description:
          'Additional publish channels beyond the primary `build` — e.g. a Rust crate (crates-registry/rust) that also ships a `.node` addon to npm carries `{from:npm-registry, type:addon}`. Each channel gets its own publish workflow.',
      }),
    ),
    ai: Type.Optional(AiSchema),
    credentials: Type.Optional(CredentialsSchema),
    apple: Type.Optional(AppleSchema),
    buildStubs: Type.Optional(BuildStubsSchema),
    capabilities: Type.Optional(CapabilitiesSchema),
    claude: Type.Optional(ClaudeSchema),
    cover: Type.Optional(CoverSchema),
    coverage: Type.Optional(CoverageSchema),
    design: Type.Optional(DesignSchema),
    docker: Type.Optional(DockerSchema),
    docs: Type.Optional(DocsSchema),
    github: Type.Optional(GithubSchema),
    ghcr: Type.Optional(GhcrSchema),
    hooks: Type.Optional(HooksSchema),
    lint: Type.Optional(LintSchema),
    lockstep: Type.Optional(LockstepSchema),
    napi: Type.Optional(NapiSchema),
    pathsAllowlist: Type.Optional(
      Type.Array(PathsAllowlistEntrySchema, {
        description:
          'Exemptions for the path-hygiene gate (.pulk/scripts/check/paths-are-canonical.mts). Each entry needs a `reason`; prefer narrow entries (rule + file + snippet_hash + pattern) over blanket file-level exempts.',
      }),
    ),
    release: Type.Optional(ReleaseSchema),
    scripts: Type.Optional(ScriptsSchema),
    vite: Type.Optional(ViteSchema),
    vitest: Type.Optional(VitestSchema),
    workflows: Type.Optional(WorkflowsSchema),
    workspace: Type.Optional(WorkspaceSchema),
  },
  {
    description:
      'Per-repo pulk config, at `.config/repo/pulk.json` (the segregated member surface).',
  },
)

export type PulkConfig = Static<typeof PulkConfigSchema>
export type Capabilities = Static<typeof CapabilitiesSchema>
export type Repo = Static<typeof RepoSchema>
export type BuildConfig = Static<typeof BuildSchema>
export type Secondary = Static<typeof SecondarySchema>
export type Vite = Static<typeof ViteSchema>
export type Vitest = Static<typeof VitestSchema>
export type Coverage = Static<typeof CoverageSchema>

# Pulk

<p align="center">
  <picture>
    <img src="assets/logo.svg" height="72" alt="Pulk" />
  </picture>
</p>

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/coverage.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

Pulk is an opinionated dev toolkit. It carries agent rules and repo habits between projects without forcing a new layout. Its active catalog holds tools, hooks, build plugins, actions, and settings. Pulk copies picked files so your project owns them.

Pick parts from the [catalog](src/pulk/catalog/manifest.json). Check their deps and readiness before you apply them. The built CLI and MCP share one catalog cache via a per-user daemon. Built project files stay separate. Private `~/.pulk/` storage holds local state and caches.

The [compiled distribution](docs/architecture.md) holds the CLI, MCP server, and runtime catalog in `dist/`. Template files ship only when a reviewed list entry maps them to a picked project setup. Source files with no mapping do not install.

## Repository toolkit

Build the standalone bundle with Node.js 26+ and pnpm. Runtime commands run the built files in `dist/`. The build bundles dev deps and needs no runtime package install:

```sh
pnpm run build
node dist/bin/pulk.mts
node dist/bin/pulk.mts guide --root /path/to/repo
node dist/bin/pulk.mts setup --root /path/to/repo
node dist/bin/pulk.mts catalog
node dist/bin/pulk.mts contexts --root /path/to/repo --json
node dist/bin/pulk.mts inline utility/arrays/unique action/check --root /path/to/repo --dry-run
node dist/bin/pulk.mts inline utility/arrays/unique action/check --root /path/to/repo --apply
node dist/bin/pulk.mts inline action/debug settings/rustfmt settings/clippy settings/clang-format settings/clang-tidy settings/golangci --root /path/to/repo --dry-run
node dist/bin/pulk.mts agents --root /path/to/repo --apply
node dist/bin/pulk.mts migrate-settings --root /path/to/repo --source /path/to/settings.json --dry-run --json
node dist/bin/pulk.mts migrate-settings --root /path/to/repo --source /path/to/settings.json --apply
node dist/bin/pulk.mts daemon start
node dist/bin/pulk.mts daemon status
node dist/bin/pulk.mts daemon stop
```

If your repo has `package.json`, setup also adds the [standard repository commands](packages/check/repo/README.md): `check`, `fix`, `lint`, `format`, `test`, `fuzz`, `coverage`, and `update`. It also adds lint and format variants. Old scripts and versions stay intact. The preview shows manifest edits; run `pnpm install` next. Recipes live in the editable `.config/repository-commands.json`.

`update` runs configured dep, tool, and Pulk refresh steps. Each step needs a gate, an apply command, and a check. Setup reuses the shared updater when present. If missing, it names the missing policy config and skips ungated updates. Fuzzing also needs real repo checks instead of a dummy passing test.

Existing adopters can preview the commands with:

```sh
node dist/bin/pulk.mts inline repository/commands --root /path/to/repo --dry-run
```

`pulk agents` exports plain, agent-neutral Markdown rules from `~/.pulk/AGENTS.md` (or `PULK_HOME/AGENTS.md`) into your project's `.pulk/AGENTS.md`. Extra details in `~/.pulk/docs/agents.md/` copy to `.pulk/docs/agents.md/`. If your project has a root `AGENTS.md`, the command adds a small pointer there. It does not create that file. Make the personal source yourself, or pass `--source`. Pulk never turns on rules on its own or edits user-level agent settings. Preview first. Hash-checked blocks keep other project notes safe and stop overwrites of locally edited Pulk files.

`pulk migrate-settings --source <file>` copies the checked, active parts of an old settings JSON file into `.pulk/config.json`. Preview first; unsupported fields show by path and are skipped. Apply refuses to overwrite a Pulk config, so resolve old settings by hand instead of counting on fallback rules.

With no flags in a human terminal, Pulk opens a task menu. `pulk guide` opens that menu right away; `pulk guide --json` lists its tasks. `pulk setup` opens the setup wizard. It offers tools, GitHub Actions (with the debug action), and hooks. It also offers editor and language settings for Rust, C++, and Go, plus optional [Jouet](https://jouet.jdx.dev/) setup. It shows readiness and a file preview before it writes. Agent runs and non-interactive terminals print help instead of prompts. The visual setup screen uses OpenTUI with the Solid reconciler on Node 26.4+ and terminals at least 80×24. Arrow keys preview, Enter toggles a pick, and “Review changes” moves to the file preview. Smaller terminals show text prompts; set `PULK_PLAIN=1` to pick text prompts. Picked tools do not prove full agent setup.

Run `pnpm test:wizard` for key tests with node-pty and Termless captures at three terminal sizes. The header mascot turns into a visitor at times, with random waits and effects. Set `PULK_WIZARD_ANIMATIONS=0` to turn it off; `yes`/`no`, `y`/`n`, and `true`/`false` also work in any case. Screenshot tests turn animations off. Static SVG snapshots and key walkthroughs live in `test/snapshots/termless/`. Captures use your terminal size (or `COLUMNS`/`LINES`, with a 100×30 CI fallback) plus fixed check sizes. Trailing blank rows get cropped without resizing the live terminal. Animations share one height across all frames; footers, colored cells, and cursors stay intact. Run `pnpm snapshot:update` to save intentional edits to static SVG snapshots. Shared capture and PTY helpers live in the `testing-terminal-interfaces` Pulk skill.

For non-interactive setup, pass explicit picks:

```sh
node dist/bin/pulk.mts setup --root /path/to/repo --snippets utility/run,settings/editorconfig,hook/check --agent codex --snapshot --apply
```

<details>
<summary>Ownership, local storage, and hook builds</summary>

- Built files belong to the repo. `.pulk/config.json` saves your picks; `.pulk/snippets.lock.json` saves source and output hashes. Running unchanged picks again does nothing. Local edits trigger clashes before writes. There is no force-overwrite flag.
- `pulk inspect` and `pulk plan` are read-only. Normal catalog builds work offline. Jouet setup uses the pinned, verified downloader.
- `pulk contexts` lists npm, Rust, Go, and C++ files, workspace roots, and nested Git repos without editing project files. Use `discover_contexts` in MCP for the same read-only list. Pulk never guesses an unclear repo shape or multi-repo setup.
- `pulk install --apply` writes `~/.pulk/bin/pulk`; add that folder to `PATH`. The wrapper points to this checkout's `dist/`, which must stay in place. Pass `--home` or set `PULK_HOME` to move machine storage.
- CLI catalog calls and MCP share the lazy per-user daemon and its cached catalog. It stays up until `pulk daemon stop`.
- `pulk snapshot --apply` builds and checks a V8 snapshot in `~/.pulk/snapshots/`, keyed by runtime and source bytes. Its output prints the Mise run args. Run them with an event and its args, for example `mise exec node@<version> -- node --snapshot-blob=<path> -- check scripts/check.mjs`. Rebuild after you edit hook code. It does not turn on Git or agent hooks on its own.
- For Node Single Executable Applications (SEA), use Node.js `v27.0.0-alpha.0.4.0` and its built-in SEA flow in production. This release notarizes `bin/node` in macOS tarballs, but adding an SEA payload changes the binary. Sign and notarize the finished binary. See [Node SEA guidance](docs/pulk/node-sea.md).
- Snapshot builds and checks both run through Mise with the exact Node version used to build the blob.
- Setup state lives in `.pulk/setup-progress.json`. A failed optional step marks `paused`; rerun the same command to retry. Global agent settings never change.

</details>

## Rolldown snippets and catalog audit

The [interactive catalog audit](docs/catalog-audit.html) checks value, portability, deps, single methods, and test proof. It splits import or build checks from behavior tests and logs confirmed bugs.

The [Rolldown plugin shelf](packages/pasta/rolldown/README.md) holds exact aliases, unreachable checks, digest-pinned overrides, size budgets, and build reports. Each promoted plugin copies its tests next to its code:

```sh
node dist/bin/pulk.mts inline rolldown/unreachable rolldown/build-report --root /path/to/repo --apply
```

<details>
<summary>Audit evidence and reproduction</summary>

Saved proof lives in `docs/audit/`. The audit checked all 381 selectable utility imports under tight Node permissions and bundled all 131 catalogued replacements. It also ran 997 adapted utility behavior tests and 30 Pulk and plugin checks. This is not behavior coverage for every old method. The explorer flags missing proof and known bugs.

Run `pnpm test` for Pulk CLI and built utility tests. Utility test suites are listed in `test/config/`. Package replacement suites and missing cases are logged in `test/packages/manifest.json`.

</details>

## Module replacements

`packages/pasta/packages/` holds local replacements for 139 dep packages. Pick replacements to inline them into a repo:

```sh
node dist/bin/pulk.mts inline package/hasown package/array-flatten --root /path/to/repo --apply
```

Use the generated plugin in that repository's Rolldown configuration:

```js
import { pulkReplacements } from './scripts/pulk/build/rolldown.mjs'

export default {
  input: 'src/index.mjs',
  plugins: [pulkReplacements({ packages: ['hasown', 'array-flatten'] })],
}
```

<details>
<summary>Replacement selection, reachability, and stubs</summary>

The plugin maps picked imports to copied registry files, including subpaths and import/require export rules. Keep picked imports out of Rolldown's `external` list. The catalog lists registry entries whose source packages sit in this copy; the full copied set is ready for more work. Some replacements still have external deps or runtime needs. Copying source does not mean every package is standalone or matches every old version.

Rolldown runs reachability checks and tree shaking. Pulk keeps each replacement's side-effect flag and writes `pulk-reachability.json` with replacement and rendered-module proof. It does not mark all app code side-effect-free.

For a dep behind a turned-off feature, an explicit check can supply a temp stub:

```js
pulkReplacements({
  packages: ['hasown'],
  unreachable: {
    'optional-feature': {
      exports: ['default', 'start'],
      reason: 'Feature disabled by this build configuration',
    },
  },
})
```

The build fails if the stub survives tree shaking. Stubs cannot quietly replace live behavior. This is a build check, not full proof about dynamic runs. Each replacement needs more match work and its own tests before wide auto-use.

</details>

## Codemods

`packages/pasta/codemods/source/` holds TypeScript codemod inputs kept with Pulk's utility catalog. `packages/pasta/codemods/functions/` holds standalone function snippets ready to paste into code.

```sh
node dist/bin/pulk.mts codemods
# Put this marker in a JavaScript/TypeScript file: // pulk:inline array-unique
node dist/bin/pulk.mts codemod array-unique --file src/example.mjs --root /path/to/repo --dry-run
node dist/bin/pulk.mts codemod array-unique --file src/example.mjs --root /path/to/repo --apply
```

These codemods paste functions at a clear marker. They do not rewrite imports or rename clashing names on their own. For a tool with deps, run `pulk inline utility/<path>` to build its module and helpers, then import the local file.

<details>
<summary>Catalog maintenance and validation</summary>

Catalog entries declare output files and deps in `src/pulk/catalog/manifest.json`. All picked outputs show in the plan. Add new actions, settings, or hook handlers there; hook handlers merge into one runner. Utility code and package replacements live right in Pulk's catalog.

Maintainers rebuild standalone snippets with `PULK_ROLLDOWN_MODULE=/path/to/rolldown/dist/index.mjs node scripts/catalog/index/codemods.mts` and package picks with `node scripts/catalog/index/replacements.mts`.

Agent checks use session signals from [`@vercel/detect-agent` 1.2.7](https://www.npmjs.com/package/@vercel/detect-agent/v/1.2.7). `utility/detect-agent` is ready to inline. Unknown `AI_AGENT` names still count as agent sessions; saved install paths and secrets do not. `pulk inspect --json` prints the detected family and signal name without leaking session IDs. Detection shapes display only, never rights.

Optique 1.3.6 is a dev dep bundled into `dist/`. The built runtime has no external package imports.

Run `node --test test/pulk/*.test.mjs`. To run real Rolldown tests, set `PULK_ROLLDOWN_MODULE` to an installed Rolldown `dist/index.mjs`. Tests check previews, conflict guards, symlinks, dep builds, and function pasting. They also check hook exit codes, replacement lookup, dead-code removal, and reachable-stub errors. Tests have not run on every copied source file yet.

</details>

## What is here

- `catalog/`: Pulk-owned tools, exact-name package replacements, codemods, readiness, and build data.
- `src/pulk/` and `bin/`: CLI and MCP build inputs.
- `dist/`: built standalone CLI, MCP server, and runtime catalog files.
- `template/inventory.json`: labels for reviewed template outputs; source folders alone are never install rules.
- `settings/`: a sample schema and config; no provider reconciler runs yet.
- `bundles/agent-workflow/jouet/`: pinned upstream Jouet runtime data and explicit install scopes.
- `scripts/setup/jouet.mts`: check and install the picked Jouet release into a target repo.
- `scripts/publish/jouet-bundle.mts`: check upstream release archives and build an OCI package for optional publish.

## Install Jouet in a repository

From this checkout, preview or install repo-shared hooks in a target Git repo:

```sh
node scripts/setup/jouet.mts --agent codex --root /path/to/repo --dry-run
node scripts/setup/jouet.mts --agent codex --root /path/to/repo
```

The installer downloads the pinned v0.0.3 archive and Packslip bundle. It checks the signed release claim and archive hash, and stages Jouet hook edits outside the target before applying them. It supports Claude, Codex, Copilot, Cursor, and Gemini. It needs Node.js 26+, Git, and `tar`; global agent settings never change. The repo's `.pulk/tools.lock.json` logs the release and all platform archive hashes. Jouet v0.0.3 does not support x86_64 macOS.

## Publish the Jouet bundle

Preview or build the full verified bundle locally:

```sh
node scripts/publish/jouet-bundle.mts --dry-run --json
node scripts/publish/jouet-bundle.mts --output /tmp/pulk-jouet-bundle
```

To publish, install ORAS 1.3+ and log in to GHCR with a package-write token, then run:

```sh
node scripts/publish/jouet-bundle.mts --push --json
```

The publisher checks the signed release statement before reading its artifact data. It checks every platform archive and tags the OCI package with a hash of the bundle index. The default target is `ghcr.io/pulkpkg/pulk`; `--push` is needed for any registry write. A new personal GHCR package defaults to private. CLI-published packages may need their repo link and access rules checked in GitHub after first push.

The [Jouet bundle workflow](.github/workflows/jouet-bundle.yml) runs only when a bundle file, publisher, or vendored Packslip verifier/license changes. Pull requests build and attach a review file with read-only rights. Merges to `main` check and build the bundle, then publish it to GHCR using the workflow's short-lived `GITHUB_TOKEN`. The package keeps this private repo's view and access rules. No registry write runs from a pull request.

## Distribution and ownership

Catalog builds copy picked source and needed helpers into the target project. The project owns the result; source edits in Pulk do not quietly update old copies. Pulk logs selection and output hashes so later explicit runs catch local edits before writing.

Pinned packages can carry optional tools like Jouet. They do not create shared file ownership, a central project list, or a central runtime. The archived template tree is not a publishable Pulk feature.

### Local secret review

Run `pnpm security:report` with Gitleaks installed. It scans tracked and eligible untracked files and opens a self-contained HTML report in your browser. Pass `--no-open` to write the report without opening a browser. Reports stay in ignored `.pulk/reports/` and hide secret values. Reviewed non-secret matches live in `scripts/quality/secret/review.json`, tied to the file, rule, and matching line hash. New or changed matches exit with status 1 for review. Ignored files and past Git history stay outside the scan.

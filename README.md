# Pulk

<p align="center">
  <picture>
    <img src="assets/logo.svg" height="72" alt="Pulk" />
  </picture>
</p>

<picture><img src="https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/coverage.svg?v=4b7ce6d0e5bf" height="20" alt="Coverage" /></picture>

Pulk is a dev toolkit. It moves agent rules and repo tools from one repo to the next. You own each file Pulk puts in your repo.

Pick parts from the [catalog](src/pulk/catalog/manifest.json). Check their deps before you apply them. The CLI and MCP server share one cache via a local daemon. Private `~/.pulk/` holds local state and caches.

The [built dist](docs/architecture.md) holds the CLI, MCP server, and catalog in `dist/`.

## Repository toolkit

Build the bundle with Node.js 26+ and pnpm. The build bundles dev deps, so runtime needs no install:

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

If your repo has `package.json`, setup adds the [repo commands](packages/check/repo/README.md): `check`, `fix`, `lint`, `format`, `test`, `fuzz`, `coverage`, and `update`. Existing scripts stay safe. Run `pnpm install` next. Recipes live in `.config/repository-commands.json`.

Preview repo commands with:

```sh
node dist/bin/pulk.mts inline repository/commands --root /path/to/repo --dry-run
```

`pulk agents` copies plain rules from `~/.pulk/AGENTS.md` into `.pulk/AGENTS.md`. Extra docs in `~/.pulk/docs/agents.md/` copy to `.pulk/docs/agents.md/`. If your repo has `AGENTS.md`, it adds a short link. It never edits global agent settings.

`pulk setup` opens a task menu in a human terminal. It offers tools, GitHub Actions, hooks, and language settings for Rust, C++, and Go. It also offers [Jouet](https://jouet.jdx.dev/) setup. Set `PULK_PLAIN=1` for text prompts.

Run `pnpm test:wizard` for terminal UI tests. Set `PULK_WIZARD_ANIMATIONS=0` to turn off animations. Run `pnpm test:wizard:update` to update SVG snapshots in `test/snapshots/termless/`.

For non-interactive setup, pass picks directly:

```sh
node dist/bin/pulk.mts setup --root /path/to/repo --snippets utility/run,settings/editorconfig,hook/check --agent codex --snapshot --apply
```

<details>
<summary>Ownership, local storage, and hook builds</summary>

- Copied files belong to your repo. `.pulk/config.json` saves your picks. `.pulk/snippets.lock.json` saves file hashes.
- `pulk inspect` and `pulk plan` are read-only.
- `pulk contexts` lists npm, Rust, Go, and C++ roots without editing files.
- `pulk install --apply` writes `~/.pulk/bin/pulk`. Add that folder to `PATH`.
- `pulk snapshot --apply` builds a V8 hook snapshot in `~/.pulk/snapshots/`. Run it with Mise and the same Node version.
- For Node SEA, use Node.js `v27.0.0-alpha.0.4.0`. Sign and notarize the final binary. See [Node SEA guidance](docs/sea.md).

</details>

## Rolldown plugins and catalog

The [catalog audit](docs/catalog/audit.html) checks code, deps, and tests.

The [Rolldown plugin shelf](packages/pasta/rolldown/README.md) holds plugins for aliases, dead-code checks, size budgets, and build reports:

```sh
node dist/bin/pulk.mts inline rolldown/unreachable rolldown/build-report --root /path/to/repo --apply
```

Run `pnpm test` for Pulk CLI and utility tests.

## Module replacements

`packages/pasta/packages/` holds local replacements for 139 packages. Inline them into a repo with:

```sh
node dist/bin/pulk.mts inline package/hasown package/array-flatten --root /path/to/repo --apply
```

Use the generated plugin in your Rolldown config:

```js
import { pulkReplacements } from './scripts/audit/pulk/build/rolldown.mjs'

export default {
  input: 'src/index.mjs',
  plugins: [pulkReplacements({ packages: ['hasown', 'array-flatten'] })],
}
```

## Codemods

`packages/pasta/codemods/source/` holds TypeScript codemod inputs. `packages/pasta/codemods/functions/` holds standalone snippets:

```sh
node dist/bin/pulk.mts codemods
# Put this marker in a JS/TS file: // pulk:inline array-unique
node dist/bin/pulk.mts codemod array-unique --file src/example.mjs --root /path/to/repo --dry-run
node dist/bin/pulk.mts codemod array-unique --file src/example.mjs --root /path/to/repo --apply
```

Run `pnpm test` or `node --test test/pulk/*.test.mts` to run Pulk tests. Set `PULK_ROLLDOWN_MODULE` to a Rolldown `dist/index.mjs` to run Rolldown tests.

## What is here

- `src/pulk/` and `bin/`: CLI and MCP build inputs.
- `dist/`: built CLI, MCP server, and runtime catalog.
- `packages/pasta/`: package replacements and codemods.
- `data/bundles/jouet/`: pinned Jouet runtime data.
- `scripts/setup/jouet.mts`: install Jouet in a target repo.
- `scripts/publish/jouet-bundle.mts`: build or push the Jouet OCI bundle.

## Install Jouet in a repository

Preview or install repo hooks in a target Git repo:

```sh
node scripts/setup/jouet.mts --agent codex --root /path/to/repo --dry-run
node scripts/setup/jouet.mts --agent codex --root /path/to/repo
```

The installer checks the signed release and archive hashes. It supports Claude, Codex, Copilot, Cursor, and Gemini. It needs Node.js 26+, Git, and `tar`.

## Publish the Jouet bundle

Preview, build, or push the OCI bundle:

```sh
node scripts/publish/jouet-bundle.mts --dry-run --json
node scripts/publish/jouet-bundle.mts --output /tmp/pulk-jouet-bundle
node scripts/publish/jouet-bundle.mts --push --json
```

The [Jouet bundle workflow](.github/workflows/jouet-bundle.yml) builds on pull requests and pushes to GHCR on `main`.

### Local secret review

Run `pnpm check:secrets` with Gitleaks installed. It scans tracked files and opens an HTML report. Pass `--no-open` to skip opening a browser. Reviewed matches live in `scripts/quality/secret/review.json`.

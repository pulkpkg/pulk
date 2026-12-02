# Repository commands

Pulk setup adds this pack for repos with `package.json`. Existing repos can add it with `pulk inline repository/commands --apply`. Preview first with `--dry-run`. Run `pnpm install`, then `pnpm run check`.

| Command                                         | Default behavior                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------------- |
| `check`                                         | Run format, lint, and tests; stop on the first fail.                             |
| `fix`                                           | Format files, then apply lint fixes.                                             |
| `lint` / `lint:fix`                             | Check code / apply fixes.                                                        |
| `format` / `format:check`                       | Write format / check format.                                                     |
| `test`                                          | Run `test`, Vitest, or Node tests.                                               |
| `fuzz`                                          | Run `test:fuzz` or tests under `test/fuzz/`.                                     |
| `coverage`                                      | Run `check`, integration, and E2E scripts, then gate.                            |
| `canon` / `canon:{dry,parity,ports,perf,cover}` | Run Canon floor checks from `.config/canon.json` (`--ratchet` lowers ceilings).  |
| `check:docs`                                    | Check doc placement, links, 3rd grade level (`<= 3.9`), and style.               |
| `check:deopt` / `check:deopt:{js,rs,go,cpp}`    | Run opt-in deopt checks from `.config/deopt.json` (`--strict` enforces budgets). |
| `canon:report`                                  | Build `.pulk/reports/canon.html` (gitignored; `--serve` uses `portless`).        |
| `update`                                        | Gate, apply, and verify configured updates.                                      |

Existing script names and tool versions stay safe. ESLint, Prettier, and Vitest stay active when declared; otherwise defaults use Oxlint, Oxfmt, c8, and Istanbul.

Edit `.config/repository-commands.json` to change repo args or commands. Recipes run without a shell, so skip pipes and redirects. Empty test or fuzz globs fail instead of passing.

`pnpm run update --dry-run` runs only update gates. Each entry in `updateStages` has `gate`, `apply`, and `verify` arrays. All gates must pass before any update starts.

## Scoped lint and format

`lint`, `lint:fix`, `format`, and `format:check` scan changed and new files by default. Pass `--staged` for staged files or `--all` for all tracked files.

`fileTools` routes each file to its language tool. `check` and `fix` forward scope only to lint and format steps.

## Checks, releases, and publishing

`check` is the normal test gate. `check:publish` and `check:release` are opt-in checks:

- **Publish:** checks `.config/publish.json` (like `{"registry":"npm","manifest":"dist/package.json"}`).
- **Release:** checks `.config/release.json` (like `{"tag":"v1.0.0","assets":["artifacts/package.tgz"]}`).

Neither check uploads, publishes, or creates tags. Missing config fails clearly.

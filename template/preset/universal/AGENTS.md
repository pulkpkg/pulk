# AGENTS.md

Act as principal-level engineer. This file is a thin index - every rule's detail lives in `docs/{pulk,repo}/agents.md/<topic>.md`; pulk bullets are canonical (edit only in `template/`, then sync), repo bullets are host-owned. (`.claude/hooks/pulk/{claude-md-size-guard,claude-md-section-size-guard,claude-md-defer-detail-nudge,claude-md-rule-add-guard}/`)

<!-- <pulk> -->

## 📚 Pulk

- Identify users by git credentials; use "you/your" directly; shorthand phrases have fixed meanings. [`vocabulary`](docs/pulk/agents.md/vocabulary.md)
- Multiple Claude sessions may target one checkout --never run a git command that mutates state outside the file you just edited. [`parallel-claude-sessions`](docs/pulk/agents.md/parallel-claude-sessions.md)
- Local main is canonical --origin ahead by own/bot squash commits ≠ newer truth. [`parallel-claude-sessions`](docs/pulk/agents.md/parallel-claude-sessions.md)
- Active-edits ledger coordinates concurrent actors --a path another live actor wrote within 5 min is blocked, as are open-ended wait promises while one is present. [`parallel-claude-sessions`](docs/pulk/agents.md/parallel-claude-sessions.md)
- Primary checkout stays on the default branch --branch work goes in a `git worktree`. [`parallel-claude-sessions`](docs/pulk/agents.md/parallel-claude-sessions.md)
- Companion sessions are quick checks, blocked past a 1-min budget; a session the marker's harness cannot parent is never one. Bypass: `Allow agent-long-session bypass`. [`parallel-claude-sessions`](docs/pulk/agents.md/parallel-claude-sessions.md)
- Never hard-code `main` in scripts - resolve the default branch via `git symbolic-ref`, fall back `main` → `master`. [`default-branch-resolution`](docs/pulk/agents.md/default-branch-resolution.md)
- Never write a real customer/company name, private repo, Linear ref, or Slack thread into any public/committed surface --fictional slugs only. [`public-surface-hygiene`](docs/pulk/agents.md/public-surface-hygiene.md) [`pull-request-target`](docs/pulk/agents.md/pull-request-target.md)
- Root `README.md` follows the pulk skeleton - 5 level-2 sections in order, every member, no exemption. [`public-surface-hygiene`](docs/pulk/agents.md/public-surface-hygiene.md)
- Conventional Commits `<type>(<scope>): <description>`, lowercase, NO AI attribution --in commits AND every GitHub prose surface AND external MCP surfaces (Linear, Slack). [`commit-cadence-format`](docs/pulk/agents.md/commit-cadence-format.md)
- Run human-facing prose through the `prose` skill before it lands. (`.claude/hooks/pulk/anti-prose-guard/`) [`prose-style-and-doctrine`](docs/pulk/agents.md/prose-style-and-doctrine.md)
- PR review comments use the pulk comment format - severity-sorted `<details>` `<abbr>` circles, `Suggestion 💡:` labels, junior-dev sentences, dup-PR scan. [`pr-review-comments`](docs/pulk/agents.md/pr-review-comments.md)
- Some pulk repos squash the default branch on a cadence - commits are ephemeral, so land fast and don't fuss. [`history-rewrites`](docs/pulk/agents.md/history-rewrites.md)
- The `squash-history` opt-in tracks the release boundary --a member MUST drop it at its first npm/crates release, because a squash orphans every commit its provenance and SHA-pinning consumers resolve. [`squash-until-release`](docs/pulk/agents.md/squash-until-release.md)
- `pulk-main-protection` blocks force-push and `pulk-tag-protection` blocks `v*` tag deletes --take the temporary self-exemption via `.pulk/scripts/grant-ruleset-bypass.mts`, `--tags` for the tag ruleset, never a hand-run `gh api`. [`history-rewrites`](docs/pulk/agents.md/history-rewrites.md)
- Bump order: (0) the USER names X.Y.Z, NEVER the agent (`--dry-run` fine); (1) pre-bump wave. [`version-bumps`](docs/pulk/agents.md/version-bumps.md)
- Never hand-create a version-bump PR. The npm publish workflow uses the PR App to sign the bump, open its reviewed PR, and resume staging after merge; the Release App handles Actions and release operations. (`.claude/hooks/pulk/no-version-bump-pr-guard/`) [`version-bumps`](docs/pulk/agents.md/version-bumps.md)
- Dot-naming `@owner/<name>[.<lang>].<target>[-<platform>]`: the `.target` token carries the domain. [`binary-vs-napi-naming`](docs/pulk/agents.md/binary-vs-napi-naming.md)
- Workflows/skills/scripts invoking `claude` CLI or the Claude Agent SDK MUST set all four lockdown flags; `permissionMode` must be `dontAsk`/`acceptEdits`/`plan`, never a permissive default. [`locking-down-claude`](docs/pulk/agents.md/locking-down-claude.md)
- **`pnpm`, from the repo root** --no `npx`/`dlx`, `--experimental-strip-types`, `tsx`/`ts-node`, `cd <subpkg> && pnpm`, or `corepack`. [`tooling`](docs/pulk/agents.md/tooling.md) [`database`](docs/pulk/agents.md/database.md)
- pnpm run flags go directly after the script name, never after a bare `--`. [`tooling`](docs/pulk/agents.md/tooling.md) (`.pulk/scripts/check/pnpm-run-flags-have-no-bare-dash.mts`)
- zsh does not word-split `$var` - a space-joined list in a variable passes as ONE arg; pass lists via `$(cat f)` / `${=var}` / xargs. [`tooling`](docs/pulk/agents.md/tooling.md)
- rg's `-r` never clusters --`rg -rln` parses as `--replace 'ln'` and corrupts output; spell `-r` separately. [`tooling`](docs/pulk/agents.md/tooling.md)
- 7-day `minimumReleaseAge` soak, every ecosystem (manifest+lock+gate). [`multi-ecosystem-soak`](docs/pulk/agents.md/multi-ecosystem-soak.md) [`tooling`](docs/pulk/agents.md/tooling.md) [`prompt-injection`](docs/pulk/agents.md/prompt-injection.md)
- Never silently phone home --every dep + external tool is telemetry-OFF, fail-closed; any new telemetry/analytics SDK must pass `check --all` gate. [`telemetry-lockdown`](docs/pulk/agents.md/telemetry-lockdown.md)
- Use AI connectors for reads by default; writes require the user-typed `Allow connector-write bypass` phrase. The pre-tool warning about AI attribution has no bypass. Pulk-managed connectors must enforce the write phrase at the tool boundary. [`connectors-are-read-only`](docs/pulk/agents.md/connectors-are-read-only.md)
- Keep model choice separate from execution isolation; route browser, desktop, and agent commands through the documented task-sandbox policy. [`safe-execution`](docs/pulk/agents.md/safe-execution.md)
- Dedup the install tree: no avoidable cross-major duplicate, and hardened package replacements are redirected via `overrides:`. [`tooling`](docs/pulk/agents.md/tooling.md)
- An override's value is MEASURED, never predicted (`.pulk/scripts/measure-ecosystem-impact.mts`) --report surviving gateways + the clique verdict beside every cut %, and the root set with every number; a clique never prunes like a tree. [`ecosystem-impact-measurement`](docs/pulk/agents.md/ecosystem-impact-measurement.md)
- `pnpm run fix --all` runs the pulk doctor --auto-fixes missing `catalog:` entries, reports soak-window install failures loud. [`pulk-doctor`](docs/pulk/agents.md/pulk-doctor.md)
- Fix a lint/type/test error or broken comment in your reading window in a sibling commit; investigate before blaming a tool or session. [`judgment-and-self-evaluation`](docs/pulk/agents.md/judgment-and-self-evaluation.md)
- Finish a change, then commit it; never end a turn with a dirty worktree. [`worktree-hygiene`](docs/pulk/agents.md/worktree-hygiene.md)
- Smallest chunks, land ASAP; never checkout/switch mid-queue; a local fast-forward isn't landed until pushed. [`worktree-hygiene`](docs/pulk/agents.md/worktree-hygiene.md) <!--advisory-->
- Land often; `auto-land-on-stop` groups this session's own-work into signed commits on local main at turn-end. [`parallel-claude-sessions`](docs/pulk/agents.md/parallel-claude-sessions.md)
- Push to origin main only behind the full pre-push gate, then monitor CI to green. [`push-policy`](docs/pulk/agents.md/push-policy.md)
- PRs stay small, one logical feature/fix around 200 changed lines; decompose or stack anything larger. [`commit-cadence-format`](docs/pulk/agents.md/commit-cadence-format.md)
- Never open a PR from the default branch; `gh pr create` hard-blocks when the PR head or cwd checkout is the default. [`commit-cadence-format`](docs/pulk/agents.md/commit-cadence-format.md)
- Never set `"rule-name": "off"`/`"warn"` in an oxlint config; fix the code instead. [`no-disable-lint-rule`](docs/pulk/agents.md/no-disable-lint-rule.md)
- Pulk hooks are rolldown-bundled into `.claude/hooks/pulk/dist/pulk-pack.generated.cjs`; rebuild after touching a bundled source. [`hook-bundle`](docs/pulk/agents.md/hook-bundle.md)
- A vendored/build-copied dir (`upstream/`, `pkg-node/`, `*-bundled`/`*-vendored`) is untracked-by-default; check `.gitignore` first. [`untracked-by-default`](docs/pulk/agents.md/untracked-by-default.md)
- Never write runtime or per-checkout state into the tracked tree; consolidate into one store. [`runtime-state-and-caches`](docs/pulk/agents.md/runtime-state-and-caches.md) <!-- enforcement: off-machine — needs VFS instrumentation -->
- Bypassing a hook needs the user to type `Allow <X> bypass` verbatim; the `bypass` word is optional only for low-risk guards. [`bypass-phrases`](docs/pulk/agents.md/bypass-phrases.md)
- Closing a High/Critical finding requires searching the repo for the same shape before marking it done. [`agent-delegation`](docs/pulk/agents.md/agent-delegation.md) [`tooling`](docs/pulk/agents.md/tooling.md)
- A Workflow `agent()` subagent has no Task tools; inline the full spec, the orchestrator does the bookkeeping. [`agent-delegation`](docs/pulk/agents.md/agent-delegation.md)
- A background Workflow or Agent grinding past 5 minutes may be thrashing; verify it's still progressing or stop it. [`long-running-tasks`](docs/pulk/agents.md/long-running-tasks.md) <!--advisory-->
- `git clone` must include both `--depth=1` and `--single-branch`; a bare clone missing either is blocked. [`tooling`](docs/pulk/agents.md/tooling.md)
- Inside an untrusted repo, resolution is the attack surface; sanitize PATH and apply git hygiene flags to every spawn. [`untrusted-cwd`](docs/pulk/agents.md/untrusted-cwd.md)
- When the same finding fires twice, promote it to a rule in AGENTS.md, a hook, or a skill. [`memory-codification`](docs/pulk/agents.md/memory-codification.md)
- Every memory entry's frontmatter needs an `enforcement:` disposition; a write without one is blocked. [`memory-codification`](docs/pulk/agents.md/memory-codification.md)
- For non-trivial work, write the plan as a deliverable: numbered steps, named files and rules, second opinion for pulk-shared changes. [`plan-storage`](docs/pulk/agents.md/plan-storage.md)
- Plans go to `<repo-root>/.claude/plans/<name>.md`, reports to `<repo-root>/.claude/reports/<name>.md`. [`plan-storage`](docs/pulk/agents.md/plan-storage.md)
- Markdown filenames are `lowercase-with-hyphens.md` under `docs/` or `.claude/`; SCREAMING_CASE names are allowed only at the repo root. [`code-style`](docs/pulk/agents.md/code-style.md)
- Every `template/` edit needs a same-turn dogfood sync (`pnpm run dogfood:write`). [`token-spend`](docs/pulk/agents.md/token-spend.md) <!--advisory-->
- A `claude-fable-5` spawn must check `result.refused`/`result.servedByFallback` and must never set a thinking budget. [`fable-fallback`](docs/pulk/agents.md/fable-fallback.md)
- Non-trivial build/design work routes through `delegating-execution`: big-brain plan, floor execute, big-brain review, floor follow-up. [`delegating-execution`](docs/pulk/agents.md/delegating-execution.md)
- Named on-demand sync: "sync `<target>`" = one slice, "dogfood `<target>`" = self-sync, "sync `<target>` to `<repo>`" = one member. [`vocabulary`](docs/pulk/agents.md/vocabulary.md)
- A member can go THIN --untrack the wholly-pulk payload; keep hybrid files + the dep-0 fetcher tracked, never bundled. [`pulk-pack-distribution`](docs/pulk/agents.md/pulk-pack-distribution.md) <!-- enforcement: off-machine — pulk-central thin-wiring check -->
- Drift across pulk repos is a defect --when two repos pin different versions of a resource, opt for the latest. [`drift-watch`](docs/pulk/agents.md/drift-watch.md)
- Port an upstream at its LATEST release --`git fetch --tags`, pin NEWEST before a `.gitmodules`/`lockstep.json` version-pin change. [`lockstep`](docs/pulk/agents.md/lockstep.md) [`drift-watch`](docs/pulk/agents.md/drift-watch.md)
- Local-only sync commits + superseded worktrees silently block future pushes --cleanup runs automatically at the start of every sync wave. [`stranded-syncs`](docs/pulk/agents.md/stranded-syncs.md)
- Edit pulk-canonical files ONLY in `template/...`. [`no-local-fork`](docs/pulk/agents.md/no-local-fork.md)
- Pulk tooling writes only into roster members --membership resolves via the destination's `origin` remote, never its filesystem location. [`single-source-of-truth`](docs/pulk/agents.md/single-source-of-truth.md)
- Every `template/base/universal` file is classified into ONE distribution channel. [`pulk-controlled-drift`](docs/pulk/agents.md/pulk-controlled-drift.md)
- Default to no comments; when written, for a junior reader. [`code-style`](docs/pulk/agents.md/code-style.md) [`parser-comments`](docs/pulk/agents.md/parser-comments.md)
- Ternary conditions use positive tests and show the true branch first; `!ready ? retry : success` becomes `ready ? success : retry`. [`code-style`](docs/pulk/agents.md/code-style.md)
- Comments + prose state the present, never the removed past - no "used to be X", no relocation tombstone; when told to remove something, purge it. [`parser-comments`](docs/pulk/agents.md/parser-comments.md)
- The pulk deletes, it does not deprecate --no `@deprecated` marker, no legacy fallback, no back-compat alias; replace or remove a thing and its call sites in ONE change. [`no-deprecation`](docs/pulk/agents.md/no-deprecation.md)
- Never prefix an identifier with `_` --privacy is module boundaries or an `_internal/` directory, not underscore markers. [`no-underscore-identifiers`](docs/pulk/agents.md/no-underscore-identifiers.md)
- Module-scope functions use `function foo() {}` declarations, not arrow consts. [`sorting`](docs/pulk/agents.md/sorting.md)
- Every top-level `src/` symbol is exported; `typescript/no-explicit-any` is pulk-wide, never relaxed; `as any` is forbidden. [`export-and-no-any`](docs/pulk/agents.md/export-and-no-any.md)
- An exported name carries a domain word - a bare single generic token (`create`/`parse`/`get`) is a grep-noise magnet. [`code-style`](docs/pulk/agents.md/code-style.md)
- Soft cap 500 lines, hard cap 1000 --soft band (501–1000) MUST split; the hard-cap-only `max-file-lines` marker names a real `<category>: <reason>`. [`file-size`](docs/pulk/agents.md/file-size.md) [`max-file-lines-hard-cap-only`](docs/pulk/agents.md/max-file-lines-hard-cap-only.md)
- New lint rules default `"error"` with `fixable: 'code'`; oxlint + oxfmt only --no ESLint/Prettier/Biome. [`lint-rules`](docs/pulk/agents.md/lint-rules.md)
- The formatter runs BEFORE the linter --oxfmt owns final wrapping, so a line-counting rule measured on unformatted text never converges; leave headroom under a cap. [`format-before-lint`](docs/pulk/agents.md/format-before-lint.md)
- `lint`/`fix` default to the MODIFIED scope, so a clean tree checks NOTHING --a zero-file scope warns "0 files checked, NOT a pass" and withholds "Lint passed"; only `--all` is a whole-tree verdict. [`lint-rules`](docs/pulk/agents.md/lint-rules.md)
- Image fixes must pass the shared visual comparison and reduce file size; justify binary-image exceptions in `.config/image-optimization.json`. [`image-optimization`](docs/pulk/agents.md/image-optimization.md)
- Generated/vendored/dep-0 artifacts are never lint- or format-gated in ANY scope --`isNeverGated()` pre-filters them. [`generated-files-are-never-gated`](docs/pulk/agents.md/generated-files-are-never-gated.md)
- Pulk `pulk/*` doctrine (no-status-emoji, personal-path-placeholders, max-file-lines) is enforced across Rust/Go/C++ source by one scanner. [`lint-parity-across-languages`](docs/pulk/agents.md/lint-parity-across-languages.md)
- Match the microarch pin to who controls the target --portable-by-default via runtime CPU dispatch. (`.pulk/scripts/check/build-microarch-is-portable.mts`) [`portable-microarch`](docs/pulk/agents.md/portable-microarch.md)
- Docs alone don't enforce --every rule spans document + hook + lint rule + script; shared logic DRY'd into `_shared/` libs. [`code-is-law`](docs/pulk/agents.md/code-is-law.md) [`gated-extension-point`](docs/pulk/agents.md/gated-extension-point.md)
- Pulk-wide data (rosters, pins, pricing) lives in ONE canonical file; consumers derive, never hand-maintain a copy. [`single-source-of-truth`](docs/pulk/agents.md/single-source-of-truth.md)
- Enforce the 4-pillar Canon (`dry`, `parity`, `perf`, `cover`) via `pnpm run check:canon` (`.pulk/scripts/repository/canon/{run,cover}.mts`); reuse cross-port unit tests and ratchet `data/{dry,parity,cover}/budget.json` downward only. [`canon`](docs/pulk/agents.md/canon.md)
- Per-repo config lives in ONE member surface --a new `.config/*.{json,yaml,toml}` is blocked; add a section to `.config/repo/pulk.json` instead. [`config-segregation`](docs/pulk/agents.md/config-segregation.md)
- One `.gitignore` per repo --every ignore entry lives in the ROOT `.gitignore` (pulk block + repo-owned block). [`single-gitignore`](docs/pulk/agents.md/single-gitignore.md)
- Generated code uses `.generated.<ext>`; build outputs are NEVER tracked --only the dep-0 seeds `scripts/repo/bootstrap/pulk.mjs` + `.npmrc` are committed. (`.pulk/scripts/check/generated-outputs-are-untracked.mts`) [`generated-outputs-are-untracked`](docs/pulk/agents.md/generated-outputs-are-untracked.md)
- `/* c8 ignore next N */` is broken for multi-line bodies --use `/* c8 ignore start - <reason> */` … `/* c8 ignore stop */`; single-line `next` is fine. [`c8-ignore-directives`](docs/pulk/agents.md/c8-ignore-directives.md)
- A path is constructed exactly once; each package's own `paths.mts` is the canonical owner, inherited via `export *`. [`path-hygiene`](docs/pulk/agents.md/path-hygiene.md)
- External-spec-conformance runners use a canonical 4-tier layout; the allowlist lives in a separate config file, never inline. [`conformance-runners`](docs/pulk/agents.md/conformance-runners.md)
- A conformance gate for an upstream reimplementation reuses the upstream's OWN test suite via a shim and runs COPIES of the needed test files from an `os.tmpdir()` scratch dir, never in the pinned `upstream/` tree. [`lockstep`](docs/pulk/agents.md/lockstep.md)
- Upstream reference submodules (`upstream/<name>`) are shallow single-branch (`shallow = true` + `branch`); set the `ref`/`sha256:` pin via `gen/gitmodules-hash --set`. [`upstream-references`](docs/pulk/agents.md/upstream-references.md)
- Never git-track an `upstream/` gitlink; upstream references are `.gitmodules`-only, and the `ref`+`sha256:` there ARE the pin. [`upstream-references`](docs/pulk/agents.md/upstream-references.md)
- A copyleft upstream (AGPL/GPL) is RUN and OBSERVED via its own tests only; never read or derive from its implementation. [`copyleft-boundaries`](docs/pulk/agents.md/copyleft-boundaries.md)
- Normalize a path-like variable with `normalizePath`/`toUnixPath` before any separator-sensitive op (regex match, `.split('/')`, `.startsWith('/')`, `.includes('/')`). [`paths-are-normalized-before-match-at-edit`](docs/pulk/agents.md/paths-are-normalized-before-match-at-edit.md)
- Never `Bash(run_in_background: true)` for a test/build run or a `git commit`/`rebase`/`merge`/`cherry-pick`. [`no-live-network-in-tests`](docs/pulk/agents.md/no-live-network-in-tests.md)
- Tests are vitest via `pnpm test` / `pnpm test <file>`; never `node --test`, never `--` before the path. [`test-layout`](docs/pulk/agents.md/test-layout.md)
- A committed test reference-output fixture is `*.golden.json`, never `*.expected.json`. [`golden-fixtures`](docs/pulk/agents.md/golden-fixtures.md)
- Default to perfectionist. [`judgment-and-self-evaluation`](docs/pulk/agents.md/judgment-and-self-evaluation.md)
- Avoid calendar or clock-time estimates for task completion. Describe the work in observable steps, dependencies, or progress units, and report what is done and what remains instead of guessing an ETA. [`time-estimates`](docs/pulk/agents.md/time-estimates.md)
- Hard bug or perf regression → build a tight loop that goes red on THIS bug and run it once BEFORE stating any hypothesis; run `/pulk:diagnosing-bugs`. [`diagnosing-bugs`](docs/pulk/agents.md/diagnosing-bugs.md)
- Orient via `/map` before reading an unfamiliar file; read the span, not the whole file. [`repo-map`](docs/pulk/agents.md/repo-map.md)
- Error messages have four ingredients in order: What / Where / Saw vs. wanted / Fix; keep shared error formatting local to the consuming utility. [`error-messages`](docs/pulk/agents.md/error-messages.md)
- Never emit a raw secret to tool output, commits, comments, or replies; tokens live in env vars (CI) or the OS keychain (dev), never in `.env*`. [`token-hygiene`](docs/pulk/agents.md/token-hygiene.md)
- npm-family auth (npm/pnpm/yarn publish/login) uses BROWSER auth (`--auth-type=web`); NEVER pass or suggest `--otp=<code>`. [`token-hygiene`](docs/pulk/agents.md/token-hygiene.md)
- Verify state before acting: read a resource's published state before any create/claim/publish (`npm view` / `gh release view`). (`.claude/hooks/pulk/verify-before-publish-guard/`) [`verify-state-before-acting`](docs/pulk/agents.md/verify-state-before-acting.md)
- Publish through the pipeline, never locally: no `npm|pnpm publish` / `pnpm stage publish` / `cargo publish` / direct `npm-publish.mts` runs. [`version-bumps`](docs/pulk/agents.md/version-bumps.md)
- Validate what SHIPS, not the source tree: the packed tarball's bytes (closed entry allowlist, regular files only, no `..`/backslash entries, bin exec bits) plus a leak scan of packed AND decompressed bytes. [`artifact-hygiene`](docs/pulk/agents.md/artifact-hygiene.md)
- GitHub CLI tokens: keychain only (`gh auth status` must report `(keyring)`); `workflow` scope off by default; 8-hour token age cap. [`gh-token-hygiene`](docs/pulk/agents.md/gh-token-hygiene.md)
- Commits on `main`/`master` must be signed. [`commit-signing`](docs/pulk/agents.md/commit-signing.md) [`git-config-write-guard`](docs/pulk/agents.md/git-config-write-guard.md) [`security-stack`](docs/pulk/agents.md/security-stack.md)
- Skills/commands/agent-instruction docs are THIN wrappers; defer heavy lifting to a backing `.mts`. [`agents-and-skills`](docs/pulk/agents.md/agents-and-skills.md) [`agent-delegation`](docs/pulk/agents.md/agent-delegation.md) [`security-stack`](docs/pulk/agents.md/security-stack.md)
- Pulk/repo segmentation on every surface: hooks `{pulk,repo}/<name>/`, actions `.github/actions/{pulk,repo}/<name>/`; a `-guard` BLOCKS, a `-nudge` NUDGES. [`hook-registry`](docs/pulk/agents.md/hook-registry.md)
- npm-run-all2 is REMOVED; order-independent script groups use pnpm's regexp form (`pnpm run "/^lint:/"`). [`script-aggregation`](docs/pulk/agents.md/script-aggregation.md) <!-- enforcement: off-machine — pulk commit-sync package-scripts check -->
- Stale GitHub Actions run history is pruned weekly by `.pulk/scripts/workflow/runs/prune.mts`; never mass-delete by hand. [`workflow-run-retention`](docs/pulk/agents.md/workflow-run-retention.md)
- A written mermaid fence gets rewritten GitHub-safe at edit time (right-edge control-cluster clearance, margin floors); the fixer is `scripts/repo/gen/mermaid-github-safe.mts`. [`hook-registry`](docs/pulk/agents.md/hook-registry.md)

<!-- </pulk> -->

<!-- <repo> -->

## 🏗️ Project-Specific

Per-repo content lives below this header, in the same bullet-index shape as the pulk block above.

- One rule per `-` bullet, stating it in a single line, linking [`topic`](docs/repo/agents.md/topic.md) for the detail.
- Architecture, commands, build pipeline, and domain detail live in `docs/repo/agents.md/<topic>.md` - per-repo, never synced.
- A `###` subsection may open with at most one orienting sentence; everything actionable under it is bullets.
- The whole file is capped at 40 KB and each `###` section at 8 lines. (`.pulk/scripts/check/agent/md/repo-section-is-a-bullet-index.mts`) [`claude-md-is-a-bullet-index`](docs/pulk/agents.md/claude-md-is-a-bullet-index.md)

<!-- </repo> -->

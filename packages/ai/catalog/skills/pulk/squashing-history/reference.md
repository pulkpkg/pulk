# squashing-history Reference Documentation

## Feature-branch mode (`--branch`)

`node run.mts <repo> --branch <name> [--base <ref>] [--message <subject>]` is the sanctioned path for
an **author-agreed feature-branch total-squash**. It collapses the named branch to one commit on its PR
base's merge-base instead of squashing the default branch, so an agreed squash no longer needs the
`Allow total squash bypass` phrase.

<details>
<summary><b>Flags and safety gates</b>: what `--base` and `--message` default to, the four engine-enforced checks from divergence refusal to the lease push, and the two-command backup recovery</summary>

- **`--base <ref>`** - the PR base for the merge-base. Defaults to the resolved default branch
  (`main` → `master` fallback); pass it when the branch targets a non-default base. Only
  `merge-base..tip` is collapsed - the shared base is never rewritten.
- **`--message <subject>`** - the collapsed commit's subject (usually the PR title). Omit it to default
  to the branch tip's own subject, falling back to `chore: initial commit`.

Safety is identical to the default-branch flow and is enforced by the engine, not the guard:

1. **Divergence refusal** - if local `<name>` and `origin/<name>` each hold commits the other lacks, the
   run refuses (reconcile forward first). Local-ahead is squashed from the local tip; local == origin (or
   no local branch) is squashed from origin's tip.
2. **Backup ref first** - the pre-squash tip is pushed to `refs/heads/backup-YYYYMMDD-HHMMSS` on origin
   before any rewrite.
3. **HARD tree-identity gate** - `squashSingleCommit` `process.exit(1)`s if the collapsed tree differs
   from the pre-squash tip by a single byte.
4. **Lease push under the sentinel** - `SQUASH_HISTORY=1 git push --force-with-lease=<name>:<origin-sha>
   origin HEAD:<name>`. That exact shape (single ref, lease, no multi-ref/delete flags) is what
   `squash-sentinel.mts` authorizes for **any** branch - the guard trusts the byte-verified backup the
   engine already performed, so no bypass phrase is needed.

Recover a feature-branch squash using the canonical squash runner or backup ref workflow:

```bash
node .claude/skills/pulk/squashing-history/run.mts --help
```

</details>

## Retry Loops

Both backup-branch creation (timestamp collision retry) and lease force-push retries run inside the canonical squash CLI instead of inline shell loops:

```bash
node .claude/skills/pulk/squashing-history/run.mts <repo>
```

For single-branch squash-and-push in Pulk itself:

```bash
node scripts/git/ship-branch.mts --squash --root --no-edit
```

## Code Integrity Verification

### Phase 6: Detailed Difference Checking

```bash
# Compare current code with backup branch
# Ignore submodules and generated documentation
git diff --ignore-submodules "$BACKUP_BRANCH"
```

**Note:** This check ignores:

- Submodule internal states (dirty states, uncommitted changes)
- Submodule pointer changes are still detected

**Alternative: Stricter checking (only specific paths):**

```bash
# Only check source code and critical config
git diff "$BACKUP_BRANCH" -- src/ bin/ test/ package.json pnpm-lock.yaml tsconfig.json
```

### Handling Differences

**If differences found:**

1. Review differences:
   ```bash
   git diff --ignore-submodules "$BACKUP_BRANCH" --stat
   git diff --ignore-submodules "$BACKUP_BRANCH"
   ```
2. If differences are NOT acceptable (actual code changes), restore the backup branch:
   ```bash
   git reset --hard "$BACKUP_BRANCH"
   ```
3. If differences are acceptable (metadata, timestamps in docs):
   - Document the differences
   - Proceed to Phase 7

## Rollback Procedures

### Phase 7: User Declines Rollback

```bash
# Rollback to backup
git reset --hard "$BACKUP_BRANCH"
echo "Rollback complete. You are back to original state."
```

### Emergency Rollback (Lost Variable)

List backup branches and reset to the matching ref:

```bash
git branch --list 'backup-*'
git reset --hard <backup-branch-name>
```

## Edge Cases

### Uncommitted Changes

`run.mts` refuses to squash a dirty tree up front (`checkTreeIsClean`,
exit 2). A squash collapses COMMITTED history, so anything living only in
the working tree is excluded from the collapse and left stranded on top of
rewritten history - where this flow's own recovery step
(`git reset --hard <newHead>`) destroys it.

Land the dirty files FIRST, then squash - never the reverse. Commit with an
explicit pathspec; do NOT use `git add -A` (sweeps files belonging to
parallel Claude sessions) or `git stash` (a shared store other sessions can
clobber on pop).

```bash
git add -- <your-paths>
git commit -m "chore: land before squash"
```

Do not stash, do not branch, do not retreat into a private worktree, and do
not wait for a quiet window. History flattens at the collapse anyway, so any
subject will do, and a long-held tree is the hazard rather than the remedy.
See `docs/pulk/agents.md/parallel-claude-sessions.md` ("Land the dirty files
BEFORE squashing").

Ignored files never block: the guard reads `git status --porcelain` without
`--ignored`, so a dirty `dist/` or `node_modules/` is invisible to it.

Then retry from Phase 1.

### Not on Main Branch

```bash
git checkout main
# Then retry from Phase 1
```

### Code Differences Detected

If differences found in Phase 6 are not acceptable, restore from the backup branch:

```bash
git branch --list 'backup-*'
git reset --hard "$BACKUP_BRANCH"
```

### Force Push Fails

Common causes when a force push fails, and how to recover from the backup branch:

<details><summary><b>Causes (remote access, ruleset bypass, upstream) and recovery</b></summary>

1. **No remote access:** Check remote URL: `git remote -v`
2. **The `pulk-main-protection` ruleset:** every pulk repo blocks
   `non_fast_forward` on the default branch with zero bypass actors, so GitHub
   rejects the push after the local guards have already passed. Read the
   current actors, take a temporary self-exemption, push, then hand it back:

   ```bash
   node .pulk/scripts/grant-ruleset-bypass.mts <repo>
   node .pulk/scripts/grant-ruleset-bypass.mts <repo> --grant --yes
   # re-run the push, then:
   node .pulk/scripts/grant-ruleset-bypass.mts <repo> --revoke
   ```

   Never patch the ruleset by hand - a full-body `gh api` write drops the rules
   it omits. The grant is self-expiring: the next
   `main-branch-rules-are-enforced --fix` removes it.

3. **No remote tracking:** Add with `SQUASH_HISTORY=1 git push --set-upstream --force-with-lease origin "$BASE"`

Recovery:

```bash
# You're still on local main with squashed commit
# Backup is safe on local branch
git reset --hard "$BACKUP_BRANCH"
```

</details>

### Already Squashed and Backup Collisions

`run.mts` checks the commit count before rewriting (exiting cleanly when HEAD already has a single commit) and retries backup branch creation automatically if a `backup-YYYYMMDD-HHMMSS` ref already exists.

```bash
git rev-list --count HEAD
```

## Variables Used

### Phase-by-Phase Variable Tracking

- `$BACKUP_BRANCH` - Name of backup branch (set in Phase 2, used in Phases 6-9)
- `$ORIGINAL_HEAD` - Original HEAD commit hash (Phase 3)
- `$ORIGINAL_COUNT` - Original commit count (Phase 3)
- `$FIRST_COMMIT` - First commit hash (Phase 4)

### Variable Scope

All variables are set in bash and persist across phases within the same bash session. Variables are lost if bash session ends, so critical variables like `$BACKUP_BRANCH` must be captured early and referenced by name if needed for recovery.

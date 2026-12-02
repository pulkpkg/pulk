# no-pulk-scope-in-non-member-guard

**Type:** PreToolUse hook (GUARD - blocks). Global: it fires in any cwd.

## What it does

Blocks `git commit` when the subject carries the conventional scope
`pulk` - `chore(pulk): …`, `fix(pulk)!: …` - and the target repo's
origin remote is NOT in the pulk roster. The incident this codifies:
a pulk sweep treated a non-member clone under ~/projects as pulk
surface and landed a pulk-convention commit there. A pulk-scoped
subject asserts "this is pulk work", so a non-member origin means
the tooling is aimed at the wrong repo - the commit-message shape is
the clean, deterministic signal (the commit-message-format-guard
precedent).

Scoped, not absolute: only the exact scope `pulk` fires; any other
scope, an unscoped subject, or a non-conventional subject is out of
scope. Fails OPEN when the origin remote is unresolvable - an
unclassifiable repo must not block unrelated commits.

Detection model mirrors no-non-pulk-push-guard: resolve the TARGET
directory (`git -C <dir>`, a leading `cd <dir> && …`, else the hook's
cwd), read its origin remote, and block when the slug is outside the
roster (.claude/skills/pulk/shared/pulk-repos.json).

Bypass: `Allow pulk-scope-commit bypass` - the scoped form
`Allow pulk-scope-commit bypass: <repo>` is preferred; it authorizes
exactly one repo.

## Bypass

Bypass slug: `pulk-scope-commit`. The grant phrase is typed by the operator; an agent relaying it never counts as a grant.

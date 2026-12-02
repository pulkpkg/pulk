# pulk-membership-claim-guard

**Type:** PreToolUse hook (GUARD - blocks).

## What it does

Blocks an edit or write that positively calls an out-of-roster `owner/repo` a
pulk member. Membership comes from the canonical
`.claude/skills/pulk/shared/pulk-repos.json` roster. Explicit
statements that a repository is not a pulk member pass, as do references to
external repositories that make no membership claim.

When the guard blocks, describe the repository as external or add it to the
roster before treating it as a pulk member.

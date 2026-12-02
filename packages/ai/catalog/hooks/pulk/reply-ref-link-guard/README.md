# reply-ref-link-guard

**Type:** Stop hook (GUARD - blocks). Global: it fires in any cwd.

## What it does

Blocks turn-end when the chat reply references a GitHub PR or issue by bare
number (`#42`, `PR #3`, `PR 42`, `pull request #3`, `pull request 42`,
`issue #3`, `stack #1`, or `owner/repo#3`) instead of a clickable link, or a
Linear issue as a bare `TEAM-N` id. Outside GitHub's own auto-linking surfaces
a bare ref renders as dead text the owner cannot click (`AGENTS.md` /
`public-surface-hygiene.md`: always link PRs and issues with a clickable
Markdown link or URL), and a bare Linear id is dead text anywhere. The rewrite
is mechanical: a `[#N](…)` or `[PR #N](…)` link to the pull, or a
`[TEAM-N](…)` link to the Linear issue - or backtick a literal that is not a
reference: a shard label, an ordinal, an acronym. The Linear scan carries a
denylist so standards that share the `CAPS-NUMBER` shape are not mistaken for
Linear ids.

Digit floors: a lone single digit after `#` is usually an ordinal ("the #1
priority"), so lone `#N` keeps a two-digit floor (`#10`–`#99999`), whereas
explicitly labeled refs (`PR #3`, `PR 3`, `pull request #3`, `issue #3`,
`stack #1`, `owner/repo#3`) fire from one digit up (`1`–`99999`). A ref
already inside a markdown link (`[#123](…)`, `[PR #3](…)`) or written as a
full `https://…` URL never fires, and code is exempt twice over - fenced
blocks and inline spans are both stripped before the scan.

No bypass: linking or backticking the ref always satisfies the guard, so
it can never deadlock against another Stop guard (the same argument that
keeps anti-prose-guard's reply path bypass-free).

## Bypass

None.

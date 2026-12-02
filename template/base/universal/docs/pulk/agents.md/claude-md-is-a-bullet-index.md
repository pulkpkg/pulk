# AGENTS.md / CLAUDE.md is a bullet index

`AGENTS.md` (and `CLAUDE.md`) is a flat, scannable index of rules. **Every rule
is its own short `-` bullet pointing out to a topic doc - never an inline prose
paragraph, code fence, or unlinked rule dump.** This holds in Pulk's own
`AGENTS.md` (`agents/*.md`), in the synced pulk block (`docs/pulk/agents.md/*.md`),
and in the repo-specific (🏗️) section (`docs/repo/agents.md/*.md`).

## The rule

- **One rule, one short bullet.** Write `` `- <rule, one line>. (`hook/path`) [`topic`](docs/<tier>/agents.md/<topic>.md)` `` (or `` `[Topic](agents/<topic>.md)` ``).
  Not a flowing sentence, code block, numbered list, or paragraph.
- A section heading may open with **at most one** short orienting sentence;
  everything actionable beneath it is bullets linking to topic docs.
- **Detail lives in topic docs, not in `AGENTS.md`.** The bullet states the rule
  in one line and links out; never inline the explanation, case list, or rationale.
- Enforcers: `claude-md-size-guard` (byte cap),
  `claude-md-section-size-guard` (per-bullet/section cap),
  `claude-md-defer-detail-nudge`, `claude-md-rule-add-guard` (blocks unlinked
  bullets, code fences, and inline prose edits),
  `.pulk/scripts/check/agent/md/repo-section-is-a-bullet-index.mts`,
  `.pulk/scripts/repository/docs.mts` (`check:docs`), and
  `.pulk/scripts/codify/codify.generated.mjs` (`check-agents-index`).

## Why

A bullet list is greppable and scans in seconds; a paragraph buries the rule
inside sentences. The index says _what_ in one line and points to _where_ -
depth belongs in the topic doc.

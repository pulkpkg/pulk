# claude-md-rule-add-guard

PreToolUse(Edit|Write|MultiEdit) hook that keeps `AGENTS.md` and `CLAUDE.md`
strictly as a short bullet index pointing out to topic docs (`agents/<topic>.md`
or `docs/{pulk,repo}/agents.md/<topic>.md`), with no inline rule bloat.

## Fires when

An Edit/Write to `AGENTS.md` or `CLAUDE.md` introduces inline rule bloat:

- A `- ` / `* ` / `+ ` bullet that does **not** link a topic doc under
  `agents/*.md`, `agents.md/*.md`, `docs/{pulk,repo}/agents.md/*.md`, or
  `.pulk/docs/agents.md/*.md`, or exceeds the 340-char one-line bullet cap.
- A fenced code block, numbered rule list, or multi-line prose paragraph.
- A new `### ` / `#### ` section whose added text does not link a topic doc.

## Does NOT fire

- Short `- ` bullets that link their topic doc (the canonical bullet-index
  shape).
- Headings, structural HTML comments / `<details>` wrappers, or a single short
  orienting sentence immediately under a heading.
- Edits to non-`AGENTS.md` / non-`CLAUDE.md` files.
- The sanctioned writers: `PULK_SYNC=1` and `PULK_CODIFY_RULE=1`.

## How to land a new rule

Write it terse and link its doc - pulk-block rules link
`docs/pulk/agents.md/<topic>.md`, per-repo rules (the `🏗️ …-Specific`
postamble) link `docs/repo/agents.md/<topic>.md` - then put the detail in that
doc. Or let `codify-rule.mts` author both from a recorded memory:

```
node .pulk/scripts/codify-rule.mts --memory <path> --apply
```

## Bypass

`Allow claude-md-rule-add bypass` (verbatim, recent user turn) - for the rare
self-contained section that genuinely needs no detail doc. Fails open on a
malformed payload.

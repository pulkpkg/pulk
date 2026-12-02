# claude-segmentation-guard

PreToolUse Edit/Write hook that blocks new files/directories at dangling top-level paths under `.claude/{agents,commands,hooks,skills}/`.

## Why

Every entry under those four directories must live under one of:

- `<kind>/pulk/<name>/` - pulk-canonical entries: the pulk template ships an entry with this name.
- `<kind>/repo/<name>/` - repo-only entries (everything else).
- `<kind>/_<name>/` - internals folder (`_shared` and friends).

Top-level dangling entries like `.claude/skills/foo/SKILL.md` shadow the canonical `.claude/skills/pulk/foo/SKILL.md` copy and break skill resolution in unpredictable ways.

Left unchecked, dangling top-level entries accumulate across the pulk - duplicate top-level skill directories shadow their `pulk/<name>/` counterparts and break resolution. The cleanup script (`node .pulk/scripts/check/agent/dirs-are-segmented.mts --fix`) resolves them in bulk; this hook prevents the regression at edit time.

## What it blocks

Edit/Write on any path matching `.claude/<kind>/<name>/...` where `<kind>` is `agents | commands | hooks | skills` and `<name>` is NOT one of `pulk | repo | _*`.

| Path                                           | Result |
| ---------------------------------------------- | ------ |
| `.claude/skills/foo/SKILL.md`                  | block  |
| `.claude/agents/foo.md`                        | block  |
| `.claude/hooks/foo/index.mts`                  | block  |
| `.claude/skills/pulk/foo/SKILL.md`            | pass   |
| `.claude/skills/repo/foo/SKILL.md`             | pass   |
| `.claude/skills/_shared/util.mts`              | pass   |
| `.claude/skills/_internal/x.mts`               | pass   |
| `template/.claude/skills/foo/SKILL.md` (pulk) | block  |

## How

The hook reads the Claude Code PreToolUse JSON payload from stdin, runs the regex `\.claude/(?<kind>agents|commands|hooks|skills)/(?<entry>[^/]+)` on `tool_input.file_path`, and exits 2 if the captured `entry` segment is not `pulk`, `repo`, or `_`-prefixed.

The stderr message names the offending path and the two allowed destinations (`pulk/<name>/` or `repo/<name>/`), plus the autofix command for cleaning up entries already on disk.

Fails open on malformed payloads or unknown errors (exit 0).

## Bypass

None. The autofix is always available: `node .pulk/scripts/check/agent/dirs-are-segmented.mts --fix` moves dangling entries into the right subdir based on the pulk-canonical pulk/ set.

## Test

```sh
pnpm test
```

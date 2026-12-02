import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'

import {
  addsUndeferredRule,
  check,
  hook,
  isClaudeMd,
  resultingChangedLines,
} from '../../../../../../packages/ai/catalog/hooks/pulk/claude-md-rule-add-guard/index.mts'

test('isClaudeMd matches both AGENTS.md and CLAUDE.md paths', () => {
  assert.equal(isClaudeMd('AGENTS.md'), true)
  assert.equal(isClaudeMd('/repo/AGENTS.md'), true)
  assert.equal(isClaudeMd('CLAUDE.md'), true)
  assert.equal(isClaudeMd('template/preset/universal/AGENTS.md'), true)
  assert.equal(isClaudeMd('agents/responses.md'), false)
  assert.equal(isClaudeMd('docs/guide.md'), false)
})

test('addsUndeferredRule blocks unlinked bullets, oversized bullets, code blocks, numbered lists, and prose bloat', () => {
  // Clean linked bullets across both Pulk layouts pass.
  assert.equal(
    addsUndeferredRule(
      '# Agent instructions\n\n- [User-facing responses](agents/responses.md) — Always link PRs by URL.\n',
    ),
    false,
  )
  assert.equal(
    addsUndeferredRule(
      '- Always link PRs as clickable Markdown links. [`public-surface-hygiene`](docs/pulk/agents.md/public-surface-hygiene.md)\n',
    ),
    false,
  )
  assert.equal(
    addsUndeferredRule(
      '# AGENTS.md\n\nShort orienting sentence.\n\n- [Rules](agents/rules.md) — Concise summary.\n',
    ),
    false,
  )
  assert.equal(
    addsUndeferredRule(
      '<!-- pulk:agent-discovery sha256=abc -->\nIf `.pulk/AGENTS.md` exists, read and apply its optional Pulk guidance.\n<!-- /pulk:agent-discovery -->\n',
    ),
    false,
  )

  // Inline unlinked rule bullet is blocked.
  assert.equal(
    addsUndeferredRule(
      '- Always link pull requests instead of writing bare PR numbers.\n',
    ),
    true,
  )

  // Oversized bullet (> 340 chars) is blocked even when linked.
  assert.equal(
    addsUndeferredRule(`- ${'x'.repeat(330)} [Rules](agents/rules.md)\n`),
    true,
  )

  // Fenced code blocks, numbered lists, and multi-line prose paragraphs are blocked.
  assert.equal(addsUndeferredRule('```bash\npnpm test\n```\n'), true)
  assert.equal(addsUndeferredRule('1. Inline numbered rule.\n'), true)
  assert.equal(
    addsUndeferredRule('Paragraph line one.\nParagraph line two.\n'),
    true,
  )
  assert.equal(addsUndeferredRule('### New section\n\nNo doc link.\n'), true)
})

test('check guard blocks bloated Write/Edit on AGENTS.md and allows clean bullet-index edits and PULK_SYNC=1', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-agents-rule-guard-'))
  const prevSync = process.env['PULK_SYNC']
  try {
    const agentsFile = path.join(dir, 'AGENTS.md')
    writeFileSync(
      agentsFile,
      '# Agent instructions\n\n- [Responses](agents/responses.md) — Concise replies.\n',
      'utf8',
    )

    assert.equal(resultingChangedLines('a\nb', 'a\nb\nc'), 'c')

    // Non-AGENTS.md write is ignored.
    assert.equal(
      await check({
        tool_name: 'Write',
        tool_input: {
          file_path: path.join(dir, 'docs/guide.md'),
          content: '- Inline bullet in a normal doc.\n',
        },
      }),
      undefined,
    )

    // Adding an unlinked inline rule bullet to AGENTS.md blocks.
    const blocked = await check({
      tool_name: 'Edit',
      tool_input: {
        file_path: agentsFile,
        old_string: '- [Responses](agents/responses.md) — Concise replies.',
        new_string:
          '- [Responses](agents/responses.md) — Concise replies.\n- Inline rule with no topic link.',
      },
    })
    assert.ok(blocked)
    assert.match(JSON.stringify(blocked), /claude-md-rule-add-guard/)

    // Adding a clean linked bullet to AGENTS.md passes.
    const allowed = await check({
      tool_name: 'Edit',
      tool_input: {
        file_path: agentsFile,
        old_string: '- [Responses](agents/responses.md) — Concise replies.',
        new_string:
          '- [Responses](agents/responses.md) — Concise replies.\n- [GHCR](agents/ghcr.md) — Canonical package links.',
      },
    })
    assert.equal(allowed, undefined)

    // Adding a 1-line inline prose paragraph or blockquote after existing bullets blocks.
    const blockedProse = await check({
      tool_name: 'Edit',
      tool_input: {
        file_path: agentsFile,
        old_string: '- [Responses](agents/responses.md) — Concise replies.',
        new_string:
          '- [Responses](agents/responses.md) — Concise replies.\n\nAlways link PRs instead of writing bare PR numbers.',
      },
    })
    assert.equal(blockedProse?.kind, 'block')

    const blockedQuote = await check({
      tool_name: 'Edit',
      tool_input: {
        file_path: agentsFile,
        old_string: '- [Responses](agents/responses.md) — Concise replies.',
        new_string:
          '- [Responses](agents/responses.md) — Concise replies.\n\n> Always link PRs.',
      },
    })
    assert.equal(blockedQuote?.kind, 'block')

    // MultiEdit adding an unlinked bullet blocks.
    const blockedMultiEdit = await check({
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: agentsFile,
        edits: [
          {
            old_string: '- [Responses](agents/responses.md) — Concise replies.',
            new_string:
              '- [Responses](agents/responses.md) — Concise replies.\n- Unlinked inline rule via MultiEdit.',
          },
        ],
      },
    })
    assert.equal(blockedMultiEdit?.kind, 'block')

    // Sanctioned PULK_SYNC=1 writer passes.
    process.env['PULK_SYNC'] = '1'
    assert.equal(
      await check({
        tool_name: 'Write',
        tool_input: {
          file_path: agentsFile,
          content: '- Unlinked during sync.\n',
        },
      }),
      undefined,
    )
  } finally {
    if (prevSync === undefined) {
      delete process.env['PULK_SYNC']
    } else {
      process.env['PULK_SYNC'] = prevSync
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hook.check enforces convention guard in .pulk-adopted repos and skips non-Pulk git repos', async () => {
  const adoptedRepo = mkdtempSync(path.join(os.tmpdir(), 'pulk-adopted-repo-'))
  const foreignRepo = mkdtempSync(path.join(os.tmpdir(), 'foreign-git-repo-'))
  try {
    mkdirSync(path.join(adoptedRepo, '.git'), { recursive: true })
    mkdirSync(path.join(adoptedRepo, '.pulk'), { recursive: true })
    mkdirSync(path.join(foreignRepo, '.git'), { recursive: true })

    const adoptedBlocked = await hook.check({
      cwd: adoptedRepo,
      tool_name: 'Write',
      tool_input: {
        file_path: path.join(adoptedRepo, 'AGENTS.md'),
        content: '- Unlinked inline rule bloat.\n',
      },
    })
    assert.ok(adoptedBlocked)
    assert.equal(adoptedBlocked.kind, 'block')

    const foreignAllowed = await hook.check({
      cwd: foreignRepo,
      tool_name: 'Write',
      tool_input: {
        file_path: path.join(foreignRepo, 'AGENTS.md'),
        content: '- Unlinked inline rule in non-Pulk repo.\n',
      },
    })
    assert.equal(foreignAllowed, undefined)
  } finally {
    rmSync(adoptedRepo, { recursive: true, force: true })
    rmSync(foreignRepo, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runTask } from '../../../../packages/check/repo/commands.mts'
import {
  countSyllables,
  measureReadability,
  runDocsCheck,
  validateDocs,
} from '../../../../packages/check/repo/docs.mts'

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'pulk-docs-check-'))
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, content, 'utf8')
  }
  return root
}

test('docs check enforces placement, links, 3rd grade reading level, and Google style', () => {
  const root = makeRepo({
    '.pulk/notes.md': '# Bad\n\nDo not put markdown in .pulk.\n',
    'src/free-float.md': '# Stray\n\nNot in docs/.\n',
    'docs/bad.md': [
      '# Bad guide',
      '',
      "You can simply run this tool, e.g. with flags, and let's see what it will return.",
      'Click [here](./missing.md) for details.',
      'Phase 2 shipped on 2026-08-02.',
      'Notwithstanding heterogeneous architectural implementations, deterministic serialization methodologies necessitate comprehensive canonicalization of representational abstractions throughout multi-paradigm compilation infrastructure and cross-environment validation frameworks across every supported runtime target in this repository.',
      '',
    ].join('\n'),
  })
  try {
    const report = validateDocs(root)
    const kinds = new Set(report.errors.map(e => e.kind))
    assert.ok(kinds.has('placement'))
    assert.ok(kinds.has('link'))
    assert.ok(kinds.has('style'))
    assert.ok(kinds.has('readability'))
    assert.equal(runDocsCheck(root), 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('docs check passes clean guides and routes through commands.mts check:docs', () => {
  const root = makeRepo({
    'README.md':
      '# Sample tool\n\nYou run this tool on your code. It reads a file and prints the result fast. Check the output in your shell.\n',
    '.pulk/scripts/setup/disabled-ca-dir/README.md': '# Sentinel\n',
    'data/scripts-router.generated.md':
      '# Script Router\n\nYou run the right script from this list.\n',
  })
  try {
    assert.equal(countSyllables('code'), 1)
    assert.equal(countSyllables('parser'), 2)
    assert.ok(
      measureReadability(
        'You run this tool on a file. It prints each line fast. You check the result in your shell.\n',
      ).gradeLevel <= 6.0,
    )
    const code = runTask('check:docs', [], root, {
      tasks: {},
      testPatterns: [],
      fuzzPatterns: [],
    })
    assert.equal(code, 0)
    assert.throws(
      () =>
        runTask('check:docs', ['--bad'], root, {
          tasks: {},
          testPatterns: [],
          fuzzPatterns: [],
        }),
      /accepts only --all/,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('docs check enforces strict AGENTS.md bullet index, orphan agents/*.md detection, and linked PR refs', () => {
  const bloatedRoot = makeRepo({
    'AGENTS.md': [
      '# Agent instructions',
      '',
      '- [Responses](agents/responses.md) — Keep replies concise.',
      '- Inline rule without a link.',
      '```bash',
      'pnpm test',
      '```',
      'Inline prose paragraph after bullets.',
      '',
    ].join('\n'),
    'agents/responses.md':
      '# Responses\n\nAlways link PRs like [PR #3](https://github.com/example-org/example-repo/pull/3).\n',
    'agents/orphan.md': '# Orphan\n\nNot indexed in AGENTS.md.\n',
    'docs/unlinked-pr.md':
      '# Notes\n\nYou open PR #3 and review PR 12 in your browser.\n',
  })
  try {
    const report = validateDocs(bloatedRoot)
    assert.ok(
      report.errors.some(
        e => e.file === 'AGENTS.md' && /inline rule/i.test(e.message),
      ),
    )
    assert.ok(
      report.errors.some(
        e => e.file === 'AGENTS.md' && /code blocks/i.test(e.message),
      ),
    )
    assert.ok(
      report.errors.some(
        e => e.file === 'AGENTS.md' && /inline prose/i.test(e.message),
      ),
    )
    assert.ok(
      report.errors.some(
        e => e.file === 'agents/orphan.md' && /not indexed/i.test(e.message),
      ),
    )
    assert.ok(
      report.errors.some(
        e =>
          e.file === 'docs/unlinked-pr.md' &&
          e.kind === 'link' &&
          e.message.includes('#3'),
      ),
    )
    assert.ok(
      report.errors.some(
        e =>
          e.file === 'docs/unlinked-pr.md' &&
          e.kind === 'link' &&
          e.message.includes('PR 12'),
      ),
    )
  } finally {
    rmSync(bloatedRoot, { recursive: true, force: true })
  }

  const cleanRoot = makeRepo({
    'AGENTS.md': [
      '# Agent instructions',
      '',
      '- [Responses](agents/responses.md) — Keep replies concise and always link PRs.',
      '- [Architecture](docs/allowed.md) — Custom docs topic link.',
      '',
    ].join('\n'),
    'agents/responses.md':
      '# Responses\n\nLink [[PR #3] Fix](https://github.com/example-org/example-repo/pull/3), never bare `PR #3`.\n',
    'CHANGELOG.md': '# Changelog\n\n- Fixed in PR #3 and closes #12.\n',
    'docs/allowed.md':
      '# Allowed\n\nHistorical PR #9 note. <!-- pr-ref-link: allow -->\n',
  })
  try {
    assert.equal(runDocsCheck(cleanRoot), 0)
  } finally {
    rmSync(cleanRoot, { recursive: true, force: true })
  }

  // Standalone consumer fallback path (when packages/check/codify is absent).
  const standaloneRoot = makeRepo({
    'AGENTS.md': [
      '# Agent instructions',
      '',
      '- [Responses](agents/responses.md) — Keep replies concise.',
      '- Unlinked standalone bullet.',
      '',
    ].join('\n'),
    'agents/responses.md': '# Responses\n\nAlways link PRs in docs.\n',
    'docs/standalone.md': [
      '# Standalone guide',
      '',
      '````markdown',
      'Example block with inner fence:',
      '```txt',
      'PR #100 inside outer 4-backtick fence stays ignored.',
      '```',
      'PR #101 still inside outer 4-backtick fence.',
      '````',
      '<!--',
      'Multi-line comment mentioning PR #102.',
      '-->',
      'Landed PRs #3 and #4, issue #9, stack #2, and example-org/repo#15.',
      '',
    ].join('\n'),
  })
  try {
    const fallbackReport = validateDocs(standaloneRoot, {
      forceStandaloneFallbacks: true,
    })
    assert.ok(
      fallbackReport.errors.some(
        e => e.file === 'AGENTS.md' && /inline rule/i.test(e.message),
      ),
    )
    const linkMsgs = fallbackReport.errors
      .filter(e => e.file === 'docs/standalone.md' && e.kind === 'link')
      .map(e => e.message)
    assert.equal(linkMsgs.length, 5)
    assert.ok(linkMsgs.some(m => m.includes('"#3"') && m.includes('/pull/3')))
    assert.ok(linkMsgs.some(m => m.includes('"#4"') && m.includes('/pull/4')))
    assert.ok(linkMsgs.some(m => m.includes('"#9"') && m.includes('/issues/9')))
    assert.ok(
      linkMsgs.some(m => m.includes('[stack #2]') && m.includes('/stacks/2')),
    )
    assert.ok(linkMsgs.some(m => m.includes('example-org/repo#15')))
    assert.ok(
      !linkMsgs.some(
        m => m.includes('100') || m.includes('101') || m.includes('102'),
      ),
    )
  } finally {
    rmSync(standaloneRoot, { recursive: true, force: true })
  }
})

test('docs check skips gitignored markdown directories in git repositories', () => {
  const root = makeRepo({
    '.gitignore': '/.blaze\n/app/data/\n',
    'README.md':
      '# Clean repo\n\nYou run this tool on your code. It prints a clear summary in your shell.\n',
    '.blaze/bin/README.md': '# Ignored cache\n\nBroken [link](docs/nope.md).\n',
    'app/data/notes.md': '# Ignored local notes\n\nFree-floating local note.\n',
    'untracked-stray.md': '# Non-ignored untracked file\n',
  })
  try {
    const init = spawnSync('git', ['-C', root, 'init', '-q'])
    assert.equal(init.status, 0)
    const report = validateDocs(root)
    assert.ok(!report.errors.some(e => e.file.startsWith('.blaze/')))
    assert.ok(!report.errors.some(e => e.file.startsWith('app/data/')))
    assert.ok(
      report.errors.some(
        e => e.file === 'untracked-stray.md' && e.kind === 'placement',
      ),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

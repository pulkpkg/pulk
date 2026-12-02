import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import {
  collectCodifiedKeywords,
  discoverAgentTranscriptLogs,
  mineLawCandidates,
  mineProseLawsFromText,
  mineRepeatedShellCommands,
  runMineLawsCli,
} from '../../../../../packages/check/codify/laws/mine.mts'

test('mineLawCandidates extracts prose rules, lint suppressions, and git signals, deduplicating and ranking', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-mine-laws-'))
  try {
    assert.equal(collectCodifiedKeywords(root).size, 0)

    mkdirSync(path.join(root, 'packages/check/codify'), { recursive: true })
    mkdirSync(path.join(root, 'agents'), { recursive: true })
    mkdirSync(path.join(root, 'scripts'), { recursive: true })
    writeFileSync(
      path.join(root, 'packages/check/codify/checks/workflows.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(root, 'packages/check/codify/runtime.mts'),
      'export {}\n',
    )
    writeFileSync(
      path.join(root, 'AGENTS.md'),
      [
        '# Heading MUST ignore',
        '```sh',
        'echo NEVER inside fence',
        '```',
        '- NEVER commit secrets in workflows.',
        '- MUST validate custom binary framing headers.',
        '- MUST validate custom binary framing headers.',
      ].join('\n'),
    )
    writeFileSync(
      path.join(root, 'agents/rules.md'),
      'ALWAYS use explicit state machines.\n',
    )
    writeFileSync(
      path.join(root, 'scripts/a.mts'),
      [
        '// oxlint-disable-next-line pulk/no-default-export',
        '// oxlint-disable-next-line pulk/no-default-export',
        '// oxlint-disable-next-line pulk/no-default-export',
        '// eslint-disable-next-line no-console',
        'export const x = 1',
      ].join('\n'),
    )

    // Non-git repo skips git gracefully
    const nonGit = mineLawCandidates(root, {
      includeSuppressions: true,
      includeGit: true,
    })
    assert.ok(nonGit.totalCandidates >= 4)
    assert.ok(nonGit.uncodifiedCount >= 2)
    assert.equal(
      mineLawCandidates(root, { uncodifiedOnly: true }).candidates.every(
        c => !c.alreadyCodified,
      ),
      true,
    )

    // Git history mining
    spawnSync('git', ['init', '-q'], { cwd: root })
    spawnSync('git', ['config', 'user.email', 'test@example.com'], {
      cwd: root,
    })
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: root })
    spawnSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: root })
    spawnSync('git', ['add', '.'], { cwd: root })
    spawnSync(
      'git',
      ['commit', '-q', '--no-verify', '-m', 'chore: normal commit'],
      {
        cwd: root,
      },
    )
    writeFileSync(path.join(root, 'agents/b.md'), 'note\n')
    spawnSync('git', ['add', '.'], { cwd: root })
    spawnSync(
      'git',
      [
        'commit',
        '-q',
        '--no-verify',
        '-m',
        'revert: prevent flaky workflows regression',
      ],
      { cwd: root },
    )
    writeFileSync(path.join(root, 'agents/c.md'), 'note2\n')
    spawnSync('git', ['add', '.'], { cwd: root })
    spawnSync(
      'git',
      [
        'commit',
        '-q',
        '--no-verify',
        '-m',
        'fix: never drop custom framing bytes',
      ],
      { cwd: root },
    )

    const withGit = mineLawCandidates(root, {
      paths: ['AGENTS.md', 'agents', 'missing-dir'],
      includeSuppressions: true,
      includeGit: true,
    })
    assert.ok(withGit.candidates.some(c => c.source === 'git-history'))
    assert.ok(withGit.candidates.some(c => c.source === 'suppression'))
    assert.ok(
      mineProseLawsFromText('x.md', 'DO NOT skip tests.\n', new Map())
        .length === 1,
    )

    assert.equal(
      runMineLawsCli(
        [
          '--paths',
          'AGENTS.md,agents',
          '--suppressions',
          '--git',
          '--top',
          '5',
        ],
        root,
      ),
      0,
    )
    assert.equal(
      runMineLawsCli(['--uncodified-only', '--top', 'bad', '--json'], root),
      0,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  // Run against live Pulk repo
  const live = mineLawCandidates()
  assert.ok(live.scannedFiles >= 1)
  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/laws/mine.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
})

test('mineRepeatedShellCommands mines repeated commands from JSONL and plain-text logs', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-mine-shell-'))
  try {
    const logPath = path.join(root, 'hook.jsonl')
    writeFileSync(
      logPath,
      [
        JSON.stringify({ command: 'git status --short' }),
        JSON.stringify({ command: 'git status --short' }),
        JSON.stringify({ command: 'git status -s' }),
        JSON.stringify({ command: 'pnpm test' }),
        'not-json-plain-cmd',
        'not-json-plain-cmd',
        '',
        '{bad json',
      ].join('\n'),
    )
    const candidates = mineRepeatedShellCommands([
      logPath,
      path.join(root, 'missing.log'),
    ])
    assert.equal(candidates.length, 2)
    assert.equal(candidates[0].source, 'shell-history')
    assert.equal(candidates[0].keyword, 'git status --short')
    assert.equal(candidates[1].keyword, 'not-json-plain-cmd')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('mineProseLawsFromText catches lowercase imperative rules and agent transcript Bash tool calls', () => {
  const prose = [
    '- Never append `/settings` to package pages.',
    '- Avoid adding ad-hoc flags for automatic behavior.',
    '- Keep tool output concise.',
  ].join('\n')
  const hits = mineProseLawsFromText('agents/sample.md', prose, new Map())
  assert.equal(hits.length, 3)
  assert.deepEqual(
    hits.map(h => h.keyword),
    ['NEVER', 'AVOID', 'KEEP'],
  )

  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-mine-transcript-'))
  try {
    const sub = path.join(root, 'proj')
    mkdirSync(sub, { recursive: true })
    const transcript = path.join(sub, 'session.jsonl')
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          message: {
            content: [
              {
                type: 'tool_use',
                name: 'Bash',
                input: { command: 'gh run view 999 --log-failed' },
              },
            ],
          },
        }),
        JSON.stringify({
          tool_name: 'Bash',
          tool_input: { command: 'gh run view 999 --log-failed' },
        }),
      ].join('\n'),
    )
    const discovered = discoverAgentTranscriptLogs(root)
    assert.deepEqual(discovered, [transcript])
    const mined = mineLawCandidates(root, { transcriptsDir: root })
    assert.ok(
      mined.candidates.some(
        c => c.source === 'shell-history' && c.keyword === 'gh run view',
      ),
    )
    assert.equal(
      runMineLawsCli(
        ['--transcripts', root, '--shell-logs', transcript, '--json'],
        root,
      ),
      0,
    )
    // Verify --transcripts=<dir> inline flag and relative --shell-logs work
    assert.equal(
      runMineLawsCli(
        [`--transcripts=proj`, '--shell-logs', 'proj/session.jsonl', '--json'],
        root,
      ),
      0,
    )
    // Verify record containing both command and tool_name/tool_input is not double-counted
    const dupLog = path.join(root, 'dup.jsonl')
    writeFileSync(
      dupLog,
      `${JSON.stringify({
        command: 'cargo clippy --all',
        tool_name: 'Bash',
        tool_input: { command: 'cargo clippy --all' },
      })}\n`,
    )
    assert.deepEqual(mineRepeatedShellCommands([dupLog], 2), [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

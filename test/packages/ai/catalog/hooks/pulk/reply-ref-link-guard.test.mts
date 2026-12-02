import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import {
  LINEAR_URL_TEMPLATE,
  check,
  findBareRefHits,
  findReplyRefVerdict,
  linkSuggestionFor,
  stripBareUrls,
  stripInlineCode,
  stripMarkdownLinks,
} from '../../../../../../packages/ai/catalog/hooks/pulk/reply-ref-link-guard/index.mts'

function cleanForScan(text: string): string {
  return stripBareUrls(stripMarkdownLinks(stripInlineCode(text)))
}

test('findBareRefHits flags single-digit PR #N, #-less PR N, pull request N, owner/repo#N, lone #NN, stack #N, and Linear TEAM-N', () => {
  const singleDigitPr = findBareRefHits(
    cleanForScan('Opened PR #3 and pull request #7 for review.'),
  )
  assert.deepEqual(
    singleDigitPr.map(h => ({ kind: h.kind, ref: h.ref })),
    [
      { kind: 'pull', ref: '#3' },
      { kind: 'pull', ref: '#7' },
    ],
  )

  const hashlessPr = findBareRefHits(
    cleanForScan('Merged PR 4 and pull request 42 after CI passed.'),
  )
  assert.deepEqual(
    hashlessPr.map(h => ({ kind: h.kind, ref: h.ref })),
    [
      { kind: 'pull', ref: 'PR 4' },
      { kind: 'pull', ref: 'pull request 42' },
    ],
  )
  assert.match(
    linkSuggestionFor(hashlessPr[0]!),
    /\[PR 4\]\(https:\/\/github\.com\/<owner>\/<repo>\/pull\/4\)/,
  )

  const prList = findBareRefHits(
    cleanForScan(
      'Landed PRs #2, #5, and #9; checked PRs #3 or #4; merged pr 42 and PRs 7 and 8; see [PR #1](https://github.com/pulkpkg/example-repo/pull/1) and #6.',
    ),
  )
  assert.deepEqual(
    prList.map(h => h.ref),
    ['#2', '#5', '#9', '#3', '#4', 'pr 42', 'PRs 7', '#8', '#6'],
  )

  const crossRepo = findBareRefHits(
    cleanForScan('Tracked upstream in pulkpkg/example-repo#8.'),
  )
  assert.equal(crossRepo.length, 1)
  assert.equal(crossRepo[0]!.ref, 'pulkpkg/example-repo#8')
  assert.equal(crossRepo[0]!.repo, 'pulkpkg/example-repo')
  assert.match(
    linkSuggestionFor(crossRepo[0]!),
    /\[pulkpkg\/example-repo#8\]\(https:\/\/github\.com\/pulkpkg\/example-repo\/pull\/8\)/,
  )

  const stackAndLinear = findBareRefHits(
    cleanForScan('Rebased stack #1 and resolved ACME-40; lone #25.'),
  )
  assert.deepEqual(
    stackAndLinear.map(h => ({ kind: h.kind, ref: h.ref })),
    [
      { kind: 'stack', ref: '#1' },
      { kind: 'linear', ref: 'ACME-40' },
      { kind: 'pull', ref: '#25' },
    ],
  )
  assert.ok(linkSuggestionFor(stackAndLinear[1]!).includes(LINEAR_URL_TEMPLATE))
})

test('findBareRefHits ignores linked PRs, bare URLs, inline code, ordinals, decimals, hex colors, and standards acronyms', () => {
  const compliant = [
    'Opened [PR #3](https://github.com/pulkpkg/example-repo/pull/3) and [#42](https://github.com/pulkpkg/example-repo/pull/42).',
    'Direct URL https://github.com/pulkpkg/example-repo/pull/5 and section https://example.org/docs/#12.',
    'Reference link [PR #6][pr-6]\n[pr-6]: https://github.com/pulkpkg/example-repo/pull/6',
    'Inline code `PR #3`, `PR 42`, `#99`, and `ACME-40` never fire.',
    'Adjacent tokens after stripped link: PR [#3](https://github.com/pulkpkg/example-repo/pull/3) 2026.',
    'Ordinals and non-PR tokens: the #1 priority, issue 2 above, PR 3.14 ratio, --max-prs 5, color #112233, SHA-256, UTF-8, CVE-2026-1234.',
    'Nested brackets and badges: [[PR #3] Fix parser](https://github.com/pulkpkg/example-repo/pull/3) and [![status](https://img.shields.io/badge/ok-green) PR #4](https://github.com/pulkpkg/example-repo/pull/4).',
    'Wrapped link and multi-backtick code: [pull request\n#42](https://github.com/pulkpkg/example-repo/pull/42) and ``PR #3 with `tick``.',
  ].join('\n')

  assert.deepEqual(findBareRefHits(cleanForScan(compliant)), [])
  assert.deepEqual(findBareRefHits('   '), [])
})

test('check and findReplyRefVerdict block Stop transcripts with bare PR numbers and pass linked transcripts', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-reply-ref-guard-'))
  try {
    // Non-Stop tool payload is ignored cleanly.
    assert.equal(
      check({ tool_name: 'Bash', tool_input: { command: 'echo #42' } }),
      undefined,
    )
    assert.equal(findReplyRefVerdict({}), undefined)

    const badTranscript = path.join(dir, 'bad.jsonl')
    writeFileSync(
      badTranscript,
      `${JSON.stringify({
        role: 'assistant',
        message: {
          content: [
            {
              type: 'text',
              text: 'Fixed in PR #3 and PR 18.\n```md\nPR #99 in code fence is ignored\n```',
            },
          ],
        },
      })}\n`,
      'utf8',
    )
    const blocked = check({ transcript_path: badTranscript })
    assert.ok(blocked)
    const text = JSON.stringify(blocked)
    assert.match(text, /reply-ref-link-guard/)
    assert.match(text, /#3/)
    assert.match(text, /PR 18/)
    assert.doesNotMatch(text, /#99/)

    const goodTranscript = path.join(dir, 'good.jsonl')
    writeFileSync(
      goodTranscript,
      `${JSON.stringify({
        role: 'assistant',
        message: {
          content: [
            {
              type: 'text',
              text: 'Fixed in [PR #3](https://github.com/pulkpkg/example-repo/pull/3), [[PR #18] Fix](https://github.com/pulkpkg/example-repo/pull/18), and ``PR #4 with `tick``.\n````md\n```bash\nPR #9 inside 4-tick fence\n```\nPR 12 still inside 4-tick fence\n````',
            },
          ],
        },
      })}\n`,
      'utf8',
    )
    assert.equal(check({ transcript_path: goodTranscript }), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reply-ref-link-guard and reply-prose-nudge NAMED_TASK_REFS have zero overlap or contradictory guidance', async () => {
  const { NAMED_TASK_REFS } =
    await import('../../../../../../packages/ai/catalog/hooks/pulk/reply-prose-nudge/index.mts')
  const taskNudgeRe = NAMED_TASK_REFS.patterns[0]!.regex

  // Guard-owned cases must fire reply-ref-link-guard and MUST NOT fire NAMED_TASK_REFS.
  for (const guardOwned of [
    'Fixed in #12.',
    'Completed #12 (remove npm-run-all2).',
    'Opened PR #3.',
    'Closed issue #3.',
    'Rebased stack #1.',
    'Tracked in pulkpkg/example-repo#3.',
  ]) {
    assert.ok(
      findBareRefHits(cleanForScan(guardOwned)).length > 0,
      `expected reply-ref-link-guard to fire on: ${guardOwned}`,
    )
    assert.equal(
      taskNudgeRe.test(guardOwned),
      false,
      `expected NAMED_TASK_REFS NOT to overlap on: ${guardOwned}`,
    )
  }

  // Unnamed single-digit session task pointer (#1-#9) fires NAMED_TASK_REFS and NOT reply-ref-link-guard.
  const unnamedSessionTask = 'Finished #2 next.'
  assert.deepEqual(findBareRefHits(cleanForScan(unnamedSessionTask)), [])
  assert.equal(taskNudgeRe.test(unnamedSessionTask), true)

  // Named single-digit session task (#2 (update tests)) and clickable Markdown links fire NEITHER.
  for (const compliant of [
    'Finished #2 (update tests) next.',
    'Merged [#3](https://github.com/pulkpkg/example-repo/pull/3) and [#12](https://github.com/pulkpkg/example-repo/pull/12).',
  ]) {
    assert.deepEqual(findBareRefHits(cleanForScan(compliant)), [])
    assert.equal(taskNudgeRe.test(compliant), false)
  }
})

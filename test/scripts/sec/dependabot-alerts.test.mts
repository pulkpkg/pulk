import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SCRIPT_META,
  fetchDependabotAlerts,
  parseOriginSlug,
  runDependabotAlertsCli,
} from '../../../scripts/quality/sec/dependabot.mts'

test('parseOriginSlug extracts owner/repo from HTTPS and SSH remotes', () => {
  assert.equal(
    parseOriginSlug('https://github.com/pulkpkg/pulk.git'),
    'pulkpkg/pulk',
  )
  assert.equal(
    parseOriginSlug('git@github.com:pulkpkg/pulk.git'),
    'pulkpkg/pulk',
  )
  assert.equal(parseOriginSlug('https://example.com/foo/bar'), undefined)
})

test('fetchDependabotAlerts and runDependabotAlertsCli return structured alerts', () => {
  assert.equal(SCRIPT_META.json, 'native')
  const fakeExec = (cmd: string) => {
    if (cmd === 'git') {
      return {
        status: 0,
        stdout: 'git@github.com:pulkpkg/pulk.git\n',
        stderr: '',
      }
    }
    return { status: 0, stdout: '[{"number":1},{"number":2}]', stderr: '' }
  }
  const res = fetchDependabotAlerts({}, { exec: fakeExec })
  assert.equal(res.ok, true)
  assert.equal(res.repo, 'pulkpkg/pulk')
  assert.equal(res.count, 2)
  assert.equal(runDependabotAlertsCli(['--json'], { exec: fakeExec }), 0)

  const badRes = fetchDependabotAlerts({ repo: 'invalid slug!' })
  assert.equal(badRes.ok, false)

  const badJson = fetchDependabotAlerts(
    { repo: 'pulkpkg/pulk' },
    { exec: () => ({ status: 0, stdout: '{not-json', stderr: '' }) },
  )
  assert.equal(badJson.ok, false)
  assert.match(badJson.error ?? '', /Invalid JSON/)

  assert.equal(
    runDependabotAlertsCli([
      '--repo',
      'pulkpkg/pulk',
      '--per-page',
      'abc',
      '--json',
    ]),
    1,
  )
  assert.equal(
    runDependabotAlertsCli(['--repo', 'pulkpkg/pulk', '--per-page', '0']),
    1,
  )
})

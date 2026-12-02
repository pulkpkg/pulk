import assert from 'node:assert/strict'
import test from 'node:test'

import {
  checkBinarySigning,
  checkBinarySigningSource,
  runCheckBinarySigningCli,
} from '../../../../../packages/check/codify/checks/binary-signing.mts'

test('checkBinarySigningSource enforces all 6 binary signing invariants', () => {
  assert.deepEqual(
    checkBinarySigningSource(
      'docs/signing/binary.md',
      'https://portal.azure.com/#view/Microsoft_Azure_CodeSigning/CodeSigningMenuBlade',
    ).map(v => v.rule),
    ['azure-retired-codesigning-blade'],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      '.pulk/scripts/registry/azure/artifact-signing.mts',
      'const s = `repo:${owner}/${repo}:environment:${env}`',
    ).map(v => v.rule),
    ['azure-oidc-subject-must-bind-numeric-ids'],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      '.pulk/scripts/registry/azure/artifact-signing.mts',
      'await openSigningBrowserSession({})',
    ).map(v => v.rule),
    ['signing-browser-session-must-close-in-finally'],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      '.pulk/scripts/registry/signing-browser.mts',
      "execFileSync('gh', ['api', '--input', '-'], { stdio: 'inherit' })",
    ).map(v => v.rule),
    ['gh-api-stdin-must-pipe'],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      'packages/ai/catalog/skills/pulk/setting-up-binary-signing/SKILL.md',
      '# Skill without G2 CA',
    ).map(v => v.rule),
    ['apple-g2-intermediate-ca-documented'],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      '.github/workflows/ci.yml',
      'run: node .pulk/scripts/windows/sign.mts app.exe',
    ).map(v => v.rule),
    [
      'workflow-signing-environment-binding',
      'workflow-signed-binaries-must-smoke-test',
    ],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      '.github/workflows/ci.yml',
      'run: node .pulk/scripts/apple/ci-sign.mts app',
    ).map(v => v.rule),
    [
      'workflow-signing-environment-binding',
      'workflow-signed-binaries-must-smoke-test',
    ],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      '.github/workflows/ci.yml',
      [
        'on:',
        '  push:',
        '    branches: [main]',
        'jobs:',
        '  build:',
        '    environment: sign-apple-developer-id',
        '    steps:',
        '      - if: github.event_name == "push"',
        '        run: node .pulk/scripts/apple/ci-sign.mts --notarize app',
        '      - run: node scripts/ci/native-binaries.mts smoke --kind check',
      ].join('\n'),
    ).map(v => v.rule),
    ['workflow-no-branch-push-signing'],
  )

  assert.deepEqual(
    checkBinarySigningSource(
      '.pulk/scripts/registry/azure/artifact-signing.mts',
      `const acct = '${'jdal' + 'ton'}'`,
    ).map(v => v.rule),
    ['no-hardcoded-signing-identities'],
  )
})

test('checkBinarySigning and runCheckBinarySigningCli pass on the live repo', () => {
  const summary = checkBinarySigning()
  assert.equal(summary.ok, true)
  assert.equal(summary.violations.length, 0)
  assert.equal(runCheckBinarySigningCli(['--json']), 0)
})

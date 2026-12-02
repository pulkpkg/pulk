import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

import { REPO_ROOT } from '../../../../.pulk/scripts/paths.mts'
import { NATIVE_PLATFORM_SPECS } from '../../../../scripts/publish/native-packages.mts'

function extractMatrixPairs(yamlText: string): string[] {
  const pairs: string[] = []
  const lines = yamlText.split(/\r?\n/u)
  let currentPlatform: string | undefined
  let currentTarget: string | undefined
  let secondaryPlatform: string | undefined
  let secondaryTarget: string | undefined
  const flush = () => {
    if (currentPlatform && currentTarget) {
      pairs.push(`${currentPlatform}:${currentTarget}`)
    }
    if (secondaryPlatform && secondaryTarget) {
      pairs.push(`${secondaryPlatform}:${secondaryTarget}`)
    }
    currentPlatform = undefined
    currentTarget = undefined
    secondaryPlatform = undefined
    secondaryTarget = undefined
  }
  for (const line of lines) {
    const platMatch = line.match(/^\s*-\s*platform:\s*(\S+)/u)
    if (platMatch) {
      flush()
      currentPlatform = platMatch[1]
      continue
    }
    const targetMatch = line.match(/^\s*rust_target:\s*(\S+)/u)
    if (targetMatch) {
      currentTarget = targetMatch[1]
      continue
    }
    const secPlatMatch = line.match(/^\s*secondary_platform:\s*'?([^'\s]*)'?/u)
    if (secPlatMatch && secPlatMatch[1]) {
      secondaryPlatform = secPlatMatch[1]
      continue
    }
    const secTargetMatch = line.match(
      /^\s*secondary_rust_target:\s*'?([^'\s]*)'?/u,
    )
    if (secTargetMatch && secTargetMatch[1]) {
      secondaryTarget = secTargetMatch[1]
    }
  }
  flush()
  return pairs
}

function collectWorkflowBashBlocks(
  yamlText: string,
): Array<{ line: number; script: string }> {
  const lines = yamlText.split(/\r?\n/u)
  const blocks: Array<{ line: number; script: string }> = []
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const match = lines[i]!.match(/^(\s*)run:\s*\|\s*$/u)
    if (!match) {
      continue
    }
    const baseIndent = match[1]!.length
    const bodyLines: string[] = []
    let j = i + 1
    while (j < length) {
      const candidate = lines[j]!
      if (candidate.trim() === '') {
        bodyLines.push('')
        j += 1
        continue
      }
      const indent = candidate.match(/^(\s*)/u)?.[1]?.length ?? 0
      if (indent <= baseIndent) {
        break
      }
      bodyLines.push(candidate.slice(baseIndent + 2))
      j += 1
    }
    blocks.push({
      line: i + 1,
      script: bodyLines
        .join('\n')
        .replace(/\$\{\{[\s\S]*?\}\}/gu, 'placeholder_expr'),
    })
    i = j - 1
  }
  return blocks
}

test('publish-pulk.yml stays matrix-aligned, wires build-cli-native, uses OIDC + release-tools, and passes bash -n', () => {
  const pgWorkflowText = readFileSync(
    path.join(REPO_ROOT, '.github/workflows/guard-binaries.yml'),
    'utf8',
  )
  const publishWorkflowText = readFileSync(
    path.join(REPO_ROOT, '.github/workflows/publish-pulk.yml'),
    'utf8',
  )

  const pgPlatforms = extractMatrixPairs(pgWorkflowText)
  const publishPlatforms = extractMatrixPairs(publishWorkflowText)
  const scriptPlatforms = NATIVE_PLATFORM_SPECS.map(
    item => `${item.slug}:${item.rustTarget}`,
  )
  assert.equal(pgPlatforms.length, 8)
  assert.deepEqual(publishPlatforms, pgPlatforms)
  assert.deepEqual(scriptPlatforms, pgPlatforms)

  assert.match(publishWorkflowText, /^\s*build-cli-native:\s*$/mu)
  assert.match(
    publishWorkflowText,
    /needs:\s*\[build-native,\s*build-cli-native\]/u,
  )
  assert.match(publishWorkflowText, /pattern:\s*pulk-\*native-\*/u)
  assert.equal(
    (publishWorkflowText.match(/^\s*environment:\s*publish-npm\s*$/gmu) ?? [])
      .length,
    2,
  )
  assert.equal(
    (publishWorkflowText.match(/^\s*id-token:\s*write\s*$/gmu) ?? []).length,
    4,
  )
  assert.doesNotMatch(publishWorkflowText, /uses:\s*actions\/checkout@/u)
  assert.doesNotMatch(
    publishWorkflowText.slice(
      publishWorkflowText.indexOf('  publish-native-npm:'),
    ),
    /uses:\s*actions\/setup-node@/u,
  )
  assert.doesNotMatch(publishWorkflowText, /npm install --global/u)
  assert.doesNotMatch(publishWorkflowText, /\bpnpm with\b/u)
  assert.doesNotMatch(publishWorkflowText, /\bpnpm\b.*-r\s+publish\b/u)
  assert.doesNotMatch(publishWorkflowText, /^\s*NPM_CONFIG_PROVENANCE:/mu)
  assert.equal(
    (
      publishWorkflowText.match(/http\.extraHeader=AUTHORIZATION: basic/gu) ??
      []
    ).length,
    4,
  )
  assert.equal(
    (
      publishWorkflowText.match(/bash scripts\/setup\/release-tools\.sh/gu) ??
      []
    ).length,
    2,
  )
  assert.equal((publishWorkflowText.match(/RUN_ATTEMPT/gu) ?? []).length, 4)
  assert.match(publishWorkflowText, /--require-all/u)
  assert.match(
    publishWorkflowText,
    /node scripts\/publish\/publish\.mts --phase=native/u,
  )
  assert.match(
    publishWorkflowText,
    /node scripts\/publish\/publish\.mts --phase=workspace/u,
  )

  const blocks = collectWorkflowBashBlocks(publishWorkflowText)
  assert.ok(
    blocks.length >= 12,
    `expected >= 12 bash blocks, got ${blocks.length}`,
  )
  for (const block of blocks) {
    const check = spawnSync('bash', ['-n'], {
      input: block.script,
      encoding: 'utf8',
    })
    assert.equal(
      check.status,
      0,
      `bash -n failed near line ${block.line}: ${check.stderr}`,
    )
  }
})

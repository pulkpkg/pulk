import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import type { CanonicalGitRead } from '../../../../../../../template/base/universal/.git-hooks/shared/canonical/git.mts'
import {
  canonicalEligibleSources,
  canonicalMemberSlug,
  canonicalOriginAllowed,
  canonicalProducerAllowed,
  canonicalSourceAllowed,
  findCanonicalProducer,
} from '../../../../../../../template/base/universal/.git-hooks/shared/canonical/source.mts'

function initRepo(dir: string, origin?: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main', dir])
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test'])
  execFileSync('git', [
    '-C',
    dir,
    'config',
    'user.email',
    'test@example.invalid',
  ])
  execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false'])
  if (origin) {
    execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin])
  }
}

function commitFile(
  dir: string,
  relativePath: string,
  content: string,
): string {
  const fullPath = path.join(dir, relativePath)
  mkdirSync(path.dirname(fullPath), { recursive: true })
  writeFileSync(fullPath, content)
  execFileSync('git', ['-C', dir, 'add', relativePath])
  execFileSync('git', ['-C', dir, 'commit', '-m', `add ${relativePath}`])
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim()
}

test('canonicalMemberSlug and canonicalOriginAllowed recognize GitHub transport formats and roster membership', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-source-slug-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const cases: Array<[string | undefined, string | undefined]> = [
    ['https://github.com/example-org/pulk-cli.git', 'pulk-cli'],
    ['git@github.com:EXAMPLE-ORG/PULK-CLI', 'pulk-cli'],
    ['ssh://git@github.com/example-org/pulk-cli/', 'pulk-cli'],
    ['https://github.com/example-org/pulk-native.git', 'pulk-native'],
    ['https://github.com/other-org/pulk-cli.git', undefined],
    ['https://github.com/example-org/unknown-member.git', undefined],
    ['https://gitlab.com/example-org/pulk-cli.git', undefined],
    [undefined, undefined],
  ]

  for (let i = 0; i < cases.length; i += 1) {
    const [origin, expected] = cases[i]!
    const repo = path.join(base, `repo-${i}`)
    initRepo(repo, origin)
    assert.equal(canonicalMemberSlug(repo), expected)
    assert.equal(canonicalOriginAllowed(repo), expected !== undefined)
  }
})

test('canonicalProducerAllowed only accepts repos producing the pulk pack', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-source-producer-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const producer = path.join(base, 'producer')
  initRepo(producer, 'https://github.com/example-org/pulk.git')
  assert.equal(canonicalProducerAllowed(producer), true)

  const consumer = path.join(base, 'consumer')
  initRepo(consumer, 'https://github.com/example-org/pulk-cli.git')
  assert.equal(canonicalProducerAllowed(consumer), false)

  const bare = path.join(base, 'bare')
  initRepo(bare)
  assert.equal(canonicalProducerAllowed(bare), false)
})

test('findCanonicalProducer resolves PULK_DIR only when it is a valid producer root', t => {
  const prevPulkDir = process.env['PULK_DIR']
  const prevHome = process.env['HOME']
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-find-producer-'))
  t.after(() => {
    if (prevPulkDir === undefined) {
      delete process.env['PULK_DIR']
    } else {
      process.env['PULK_DIR'] = prevPulkDir
    }
    if (prevHome === undefined) {
      delete process.env['HOME']
    } else {
      process.env['HOME'] = prevHome
    }
    rmSync(base, { recursive: true, force: true })
  })

  const emptyHome = path.join(base, 'home')
  mkdirSync(emptyHome, { recursive: true })
  process.env['HOME'] = emptyHome

  const member = path.join(base, 'member')
  initRepo(member, 'https://github.com/example-org/pulk-cli.git')

  const validProducer = path.join(base, 'producer')
  initRepo(validProducer, 'https://github.com/example-org/pulk.git')
  mkdirSync(path.join(validProducer, 'template/base/universal'), {
    recursive: true,
  })
  writeFileSync(
    path.join(validProducer, 'template/base/universal/AGENTS.md'),
    '# Pulk\n',
  )
  process.env['PULK_DIR'] = validProducer
  assert.equal(findCanonicalProducer(member), validProducer)

  const nonProducer = path.join(base, 'non-producer')
  initRepo(nonProducer, 'https://github.com/example-org/pulk-cli.git')
  mkdirSync(path.join(nonProducer, 'template/base/universal'), {
    recursive: true,
  })
  writeFileSync(
    path.join(nonProducer, 'template/base/universal/AGENTS.md'),
    '# Not producer\n',
  )
  process.env['PULK_DIR'] = nonProducer
  assert.equal(findCanonicalProducer(member), undefined)

  process.env['PULK_DIR'] = ''
  assert.equal(findCanonicalProducer(member), undefined)
})

test('canonicalEligibleSources builds ordered template layers from member config', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-source-layers-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const nonMember = path.join(base, 'non-member')
  initRepo(nonMember)
  assert.deepEqual(canonicalEligibleSources(nonMember, 'CLAUDE.md'), [])

  const member = path.join(base, 'member')
  initRepo(member, 'https://github.com/example-org/pulk-cli.git')

  // Unsafe target path
  assert.deepEqual(canonicalEligibleSources(member, '../CLAUDE.md'), [])

  // Missing / invalid / non-object / mismatched config
  const badConfigs: Array<string | undefined> = [
    undefined,
    '{broken',
    '[]',
    JSON.stringify({ repoName: 'other-repo' }),
  ]
  for (const raw of badConfigs) {
    const readGit: CanonicalGitRead = () =>
      raw === undefined
        ? { status: 1, stdout: Buffer.alloc(0) }
        : { status: 0, stdout: Buffer.from(raw) }
    assert.deepEqual(canonicalEligibleSources(member, 'CLAUDE.md', readGit), [])
  }

  const monoConfig = JSON.stringify({
    repoName: 'pulk-cli',
    repo: { type: 'mono' },
    release: { github: true },
    capabilities: {
      npm: ['pkg'],
      cargo: ['crate'],
      empty: [],
      'INVALID!': ['x'],
    },
  })
  assert.deepEqual(
    canonicalEligibleSources(member, 'CLAUDE.md', () => ({
      status: 0,
      stdout: Buffer.from(monoConfig),
    })),
    [
      'template/generated/conditional/npm/CLAUDE.md',
      'template/generated/conditional/github-release/CLAUDE.md',
      'template/generated/conditional/cargo/CLAUDE.md',
      'template/generated/universal/CLAUDE.md',
      'template/base/conditional/github-release/CLAUDE.md',
      'template/base/conditional/npm/CLAUDE.md',
      'template/base/conditional/cargo/CLAUDE.md',
      'template/mono/CLAUDE.md',
      'template/base/universal/CLAUDE.md',
    ],
  )

  const soloConfig = JSON.stringify({
    repoName: 'pulk-cli',
    repo: { type: 'solo' },
    release: { github: false },
    capabilities: null,
  })
  assert.deepEqual(
    canonicalEligibleSources(member, 'file.txt', () => ({
      status: 0,
      stdout: Buffer.from(soloConfig),
    })),
    [
      'template/generated/conditional/npm/file.txt',
      'template/generated/universal/file.txt',
      'template/solo/file.txt',
      'template/base/universal/file.txt',
    ],
  )
})

test('canonicalSourceAllowed picks only the highest-precedence matching template layer', t => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-source-allowed-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const member = path.join(base, 'member')
  initRepo(member, 'https://github.com/example-org/pulk-cli.git')
  commitFile(
    member,
    '.config/repo/pulk.json',
    JSON.stringify({
      repoName: 'pulk-cli',
      repo: { type: 'solo' },
      release: { github: false },
    }),
  )

  const producer = path.join(base, 'producer')
  initRepo(producer, 'https://github.com/example-org/pulk.git')
  commitFile(producer, 'template/solo/guide.md', 'solo\n')
  const commit = commitFile(
    producer,
    'template/base/universal/guide.md',
    'universal\n',
  )

  assert.equal(
    canonicalSourceAllowed(member, producer, commit, '../guide.md', 'guide.md'),
    false,
  )
  assert.equal(
    canonicalSourceAllowed(
      member,
      producer,
      commit,
      'template/solo/guide.md',
      '../guide.md',
    ),
    false,
  )
  assert.equal(
    canonicalSourceAllowed(
      member,
      producer,
      commit,
      'template/solo/guide.md',
      'guide.md',
    ),
    true,
  )
  assert.equal(
    canonicalSourceAllowed(
      member,
      producer,
      commit,
      'template/base/universal/guide.md',
      'guide.md',
    ),
    false,
  )
  assert.equal(
    canonicalSourceAllowed(
      member,
      producer,
      commit,
      'template/base/universal/missing.md',
      'missing.md',
    ),
    false,
  )
})

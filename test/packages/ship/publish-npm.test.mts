import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  archivePublishNpmJournal,
  extractStageIds,
  formatErrorMessage,
  isStageApprovalAuthError,
  npmPublishJournalPath,
  parsePublishNpmArgs,
  readPublishNpmJournal,
  resolveDistTag,
  resolveNextVersion,
  runPublishNpm,
  writePublishNpmJournal,
  type PublishNpmDeps,
  type PublishNpmJournal,
} from '../../../packages/ship/scripts/publish-npm.mts'

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../..',
)
const SCRIPT_PATH = path.join(
  REPO_ROOT,
  'packages/ship/scripts/publish-npm.mts',
)

describe('packages/ship/scripts/publish-npm.mts', () => {
  it('parses CLI flags and rejects removed flags (--dist-tag, --skip-bump, --repo, --ref)', () => {
    const parsed = parsePublishNpmArgs([
      '--release-as',
      'minor',
      '--',
      '--dry-run',
      '--json',
    ])
    assert.equal(parsed.releaseAs, 'minor')
    assert.equal(parsed.dryRun, true)
    assert.equal(parsed.json, true)
    assert.equal(parsed.ref, 'main')

    for (const removed of [
      ['--dist-tag', 'next'],
      ['--skip-bump'],
      ['--repo', 'a/b'],
      ['--ref', 'dev'],
    ]) {
      assert.throws(() => parsePublishNpmArgs(removed))
    }
  })

  it('resolves semver targets and dist-tags', () => {
    assert.equal(resolveNextVersion('0.2.3', undefined), '0.2.4')
    assert.equal(resolveNextVersion('0.2.3', 'patch'), '0.2.4')
    assert.equal(resolveNextVersion('0.2.3', 'minor'), '0.3.0')
    assert.equal(resolveNextVersion('0.2.3', 'major'), '1.0.0')
    assert.equal(resolveNextVersion('0.2.3', '0.3.0-rc.1'), '0.3.0-rc.1')
    assert.equal(resolveDistTag('0.2.4'), 'latest')
    assert.equal(resolveDistTag('0.3.0-rc.1'), 'next')
    assert.throws(() => resolveNextVersion('0.2.3', 'bad'))
  })

  it('answers --describe --json and --help cleanly via CLI', () => {
    const desc = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--describe', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
    assert.equal(desc.status, 0, desc.stderr)
    const payload = JSON.parse(desc.stdout) as {
      name: string
      version: string
      description: string
    }
    assert.equal(payload.name, 'publish-npm.mts')
    assert.ok(payload.version.length > 0)
    assert.ok(payload.description.length > 10)

    const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    assert.equal(help.status, 0, help.stderr)
    assert.match(help.stdout, /--release-as/)
    assert.doesNotMatch(help.stdout, /--skip-bump/)

    const badJson = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--skip-bump', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
    assert.equal(badJson.status, 1)
    const errPayload = JSON.parse(badJson.stdout) as {
      ok: boolean
      error: string
    }
    assert.equal(errPayload.ok, false)
    assert.match(errPayload.error, /--skip-bump/)
  })

  it('keeps --dry-run completely non-mutating', async () => {
    const files = new Map<string, string>([
      [
        'package.json',
        JSON.stringify({ name: '@example/core', version: '1.2.3' }),
      ],
      ['.config/release.json', JSON.stringify({ tag: 'v1.2.3', assets: [] })],
    ])
    let writes = 0
    let commands = 0
    let journalWrites = 0
    const deps: PublishNpmDeps = {
      readText: p => files.get(p)!,
      writeText: () => {
        writes += 1
      },
      run: () => {
        commands += 1
        return ''
      },
      verifyRegistry: async () => false,
      sleep: async () => {},
      log: () => {},
      readJournal: () => undefined,
      writeJournal: () => {
        journalWrites += 1
      },
    }

    const res = await runPublishNpm(
      { dryRun: true, json: true, repo: 'org/repo', ref: 'main' },
      deps,
    )
    assert.equal(res.ok, true)
    assert.equal(res.verdict, 'dry-run')
    assert.equal(res.dryRun, true)
    assert.equal(res.version, '1.2.4')
    assert.equal(res.currentVersion, '1.2.3')
    assert.equal(res.distTag, 'latest')
    assert.equal(writes, 0)
    assert.equal(commands, 0)
    assert.equal(journalWrites, 0)
    assert.equal(JSON.parse(files.get('package.json')!).version, '1.2.3')
    assert.equal(JSON.parse(files.get('.config/release.json')!).tag, 'v1.2.3')
  })

  it('bumps .config/release.json in lockstep and handles 401/2FA pause cleanly with auto-resume', async () => {
    const files = new Map<string, string>([
      [
        'package.json',
        JSON.stringify({ name: '@example/core', version: '0.2.3' }),
      ],
      ['.config/release.json', JSON.stringify({ tag: 'v0.2.3', assets: [] })],
    ])
    let savedJournal: PublishNpmJournal | undefined
    let archivedJournal: PublishNpmJournal | undefined
    let liveOnNpm = false
    let commands: string[] = []

    const deps: PublishNpmDeps = {
      readText: p => files.get(p)!,
      writeText: (p, c) => {
        files.set(p, c)
      },
      run: (cmd, args) => {
        commands.push(`${cmd} ${args.join(' ')}`)
        if (cmd === 'git' && args[0] === 'rev-parse') {
          return 'a'.repeat(40)
        }
        if (cmd === 'git' && args[0] === 'ls-remote') {
          return `${'a'.repeat(40)}\trefs/tags/v0.2.4\n`
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
          return JSON.stringify([
            {
              databaseId: 55,
              headSha: 'a'.repeat(40),
              headBranch: 'main',
              status: 'completed',
              conclusion: 'success',
            },
          ])
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
          return '+ @example/core@0.2.4 (staged with id 11111111-1111-1111-1111-111111111111)\n'
        }
        if (cmd === 'pnpm' && args[0] === 'stage' && args[1] === 'approve') {
          const err = Object.assign(new Error('Command failed'), {
            stderr: 'ERR_PNPM_STAGE_REGISTRY_ERROR 401 Unauthorized',
          })
          throw err
        }
        return ''
      },
      verifyRegistry: async () => liveOnNpm,
      sleep: async () => {},
      log: () => {},
      readJournal: () => savedJournal,
      writeJournal: j => {
        savedJournal = j
      },
      archiveJournal: j => {
        archivedJournal = j
        savedJournal = undefined
      },
    }

    assert.equal(isStageApprovalAuthError(new Error('401 Unauthorized')), true)
    assert.equal(
      isStageApprovalAuthError(new Error('npm error code ENEEDAUTH')),
      true,
    )
    assert.equal(
      isStageApprovalAuthError(
        new Error('This operation requires a one-time password'),
      ),
      true,
    )
    assert.equal(isStageApprovalAuthError(new Error('ENOENT')), false)

    const paused = await runPublishNpm(
      { dryRun: false, json: true, repo: 'org/repo', ref: 'main' },
      deps,
    )
    assert.equal(paused.ok, true)
    assert.equal(paused.verdict, 'awaiting-approval')
    assert.equal(paused.version, '0.2.4')
    assert.equal(paused.approveCommand, 'pnpm run npm:approve')
    assert.equal(paused.resumeCommand, 'pnpm run publish:npm')
    assert.equal(paused.staged.length, 1)
    assert.equal(JSON.parse(files.get('.config/release.json')!).tag, 'v0.2.4')
    assert.ok(
      commands.some(
        c => c.startsWith('git add ') && c.includes('.config/release.json'),
      ),
    )
    assert.equal(savedJournal?.targetVersion, '0.2.4')
    assert.equal(archivedJournal, undefined)

    // After interactive approval, resume finishes cleanly and archives journal.
    liveOnNpm = true
    commands = []
    const resumed = await runPublishNpm(
      { dryRun: false, json: true, repo: 'org/repo', ref: 'main' },
      deps,
    )
    assert.equal(resumed.ok, true)
    assert.equal(resumed.verdict, 'published')
    assert.equal(archivedJournal?.published, true)
    assert.equal(savedJournal, undefined)
    assert.equal(
      commands.some(c => c.includes('publish-npm.yml')),
      false,
    )
  })

  it('extracts stage IDs and manages journal persistence on disk', () => {
    const stages = extractStageIds(
      '+ @a/b@1.0.0 (staged with id 11111111-1111-1111-1111-111111111111)\n',
    )
    assert.equal(stages.length, 1)

    const dir = mkdtempSync(path.join(tmpdir(), 'pulk-ship-journal-'))
    try {
      const journal: PublishNpmJournal = {
        schemaVersion: 1,
        coordinatorId: '22222222-2222-2222-2222-222222222222',
        repository: 'org/repo',
        ref: 'main',
        distTag: 'latest',
        targetVersion: '1.0.0',
        releaseSha: 'b'.repeat(40),
        published: true,
      }
      writePublishNpmJournal(journal, dir)
      assert.deepEqual(readPublishNpmJournal(dir), journal)
      const archived = archivePublishNpmJournal(journal, dir)
      assert.equal(existsSync(archived), true)
      assert.equal(readPublishNpmJournal(dir), undefined)

      writeFileSync(npmPublishJournalPath(dir), '{bad', 'utf8')
      assert.throws(() => readPublishNpmJournal(dir), /malformed/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('guards against dirty working tree, wrong branch, and already-published npm version before any write', async () => {
    const makeFiles = () =>
      new Map<string, string>([
        [
          'package.json',
          JSON.stringify({ name: '@example/core', version: '0.2.4' }),
        ],
        ['.config/release.json', JSON.stringify({ tag: 'v0.2.4', assets: [] })],
      ])
    let writes = 0

    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        {
          readText: p => makeFiles().get(p)!,
          writeText: () => {
            writes += 1
          },
          run: (cmd, args) =>
            cmd === 'git' && args[0] === 'status' ? ' M .oxfmtrc.json\n' : '',
          verifyRegistry: async () => false,
          sleep: async () => {},
          log: () => {},
        },
      ),
      /dirty git working tree/,
    )
    assert.equal(writes, 0)

    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        {
          readText: p => makeFiles().get(p)!,
          writeText: () => {
            writes += 1
          },
          run: (cmd, args) =>
            cmd === 'git' && args[0] === 'branch' ? 'feat/wip\n' : '',
          verifyRegistry: async () => false,
          sleep: async () => {},
          log: () => {},
        },
      ),
      /from branch "feat\/wip"; expected "main"/,
    )
    assert.equal(writes, 0)

    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        {
          readText: p => makeFiles().get(p)!,
          writeText: () => {
            writes += 1
          },
          run: () => '',
          verifyRegistry: async (_pkg, ver) => ver === '0.3.0',
          sleep: async () => {},
          log: () => {},
        },
      ),
      /@example\/core@0\.3\.0 is already published on npm/,
    )
    assert.equal(writes, 0)
  })

  it('runs pre-bump static checks before writing manifests and never double-bumps on retry', async () => {
    const files = new Map<string, string>([
      [
        'package.json',
        JSON.stringify({ name: '@example/core', version: '0.2.4' }),
      ],
      ['.config/release.json', JSON.stringify({ tag: 'v0.2.4', assets: [] })],
    ])
    const events: string[] = []
    let failOxfmt = true
    let writes = 0

    const deps: PublishNpmDeps = {
      readText: p => files.get(p)!,
      writeText: (p, c) => {
        writes += 1
        events.push(`write:${p}`)
        files.set(p, c)
      },
      run: (cmd, args) => {
        events.push(`run:${cmd} ${args.join(' ')}`)
        if (cmd.endsWith('oxfmt') && args.includes('.') && failOxfmt) {
          throw Object.assign(new Error('Command failed: oxfmt'), {
            stderr: 'upstream/file.ts unformatted',
          })
        }
        if (cmd === 'git' && args[0] === 'rev-parse') {
          return 'a'.repeat(40)
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
          return JSON.stringify([
            {
              databaseId: 70,
              headSha: 'a'.repeat(40),
              headBranch: 'main',
              status: 'completed',
              conclusion: 'success',
            },
          ])
        }
        if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
          return '+ @example/core@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
        }
        if (cmd === 'pnpm' && args[0] === 'stage' && args[1] === 'approve') {
          throw new Error('401 Unauthorized')
        }
        return ''
      },
      verifyRegistry: async () => false,
      sleep: async () => {},
      log: () => {},
    }

    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        deps,
      ),
      /Command failed: oxfmt/,
    )
    assert.equal(writes, 0)
    assert.equal(JSON.parse(files.get('package.json')!).version, '0.2.4')
    assert.equal(JSON.parse(files.get('.config/release.json')!).tag, 'v0.2.4')

    failOxfmt = false
    events.length = 0
    const res = await runPublishNpm(
      {
        releaseAs: 'minor',
        dryRun: false,
        json: true,
        repo: 'org/repo',
        ref: 'main',
      },
      deps,
    )
    assert.equal(res.version, '0.3.0')
    const oxfmtIdx = events.findIndex(e => e.includes('oxfmt --check .'))
    const oxlintIdx = events.findIndex(e => e.includes('oxlint'))
    const tscIdx = events.findIndex(e => e.includes('tsc'))
    const firstWriteIdx = events.findIndex(e => e.startsWith('write:'))
    assert.ok(oxfmtIdx >= 0)
    assert.ok(oxlintIdx > oxfmtIdx)
    assert.ok(tscIdx > oxlintIdx)
    assert.ok(firstWriteIdx > tscIdx)
  })

  it('rolls back files, git index, and local commit on build, commit, push, and partial-rollback failures', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pulk-publish-rollback-'))
    const runGit = (gitArgs: readonly string[]) =>
      execFileSync('git', [...gitArgs], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      })
    try {
      runGit(['init', '-b', 'main'])
      runGit(['config', 'user.email', 'test@example.com'])
      runGit(['config', 'user.name', 'Test User'])
      runGit(['config', 'commit.gpgsign', 'false'])
      mkdirSync(path.join(dir, '.config'), { recursive: true })
      writeFileSync(
        path.join(dir, 'package.json'),
        `${JSON.stringify({ name: '@example/core', version: '0.2.4' }, null, 2)}\n`,
        'utf8',
      )
      writeFileSync(
        path.join(dir, '.config/release.json'),
        `${JSON.stringify({ tag: 'v0.2.4', assets: [] }, null, 2)}\n`,
        'utf8',
      )
      runGit(['add', 'package.json', '.config/release.json'])
      runGit(['commit', '-m', 'chore: initial'])
      const initialHead = runGit(['rev-parse', 'HEAD']).trim()

      const makeDeps = (failStage: 'build' | 'commit' | 'push') => ({
        readText: (p: string) => readFileSync(path.join(dir, p), 'utf8'),
        writeText: (p: string, c: string) =>
          writeFileSync(path.join(dir, p), c, 'utf8'),
        run: (cmd: string, args: readonly string[]) => {
          if (
            failStage === 'build' &&
            cmd === 'node' &&
            args[0] === 'scripts/build.mts'
          ) {
            throw new Error('build failed')
          }
          if (cmd === 'git') {
            if (args[0] === failStage) {
              throw new Error(`simulated git ${failStage} failure`)
            }
            return runGit(args)
          }
          return ''
        },
        verifyRegistry: async () => false,
        sleep: async () => {},
        log: () => {},
      })

      for (const stage of ['build', 'commit', 'push'] as const) {
        await assert.rejects(
          runPublishNpm(
            {
              releaseAs: 'minor',
              dryRun: false,
              json: true,
              repo: 'org/repo',
              ref: 'main',
            },
            makeDeps(stage),
          ),
        )
        assert.equal(runGit(['rev-parse', 'HEAD']).trim(), initialHead)
        assert.equal(runGit(['status', '--porcelain']).trim(), '')
        assert.equal(
          JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'))
            .version,
          '0.2.4',
        )
        assert.equal(
          JSON.parse(
            readFileSync(path.join(dir, '.config/release.json'), 'utf8'),
          ).tag,
          'v0.2.4',
        )
      }
      // Post-commit wrapper failure after HEAD moved still rolls back HEAD.
      await assert.rejects(
        runPublishNpm(
          {
            releaseAs: 'minor',
            dryRun: false,
            json: true,
            repo: 'org/repo',
            ref: 'main',
          },
          {
            readText: p => readFileSync(path.join(dir, p), 'utf8'),
            writeText: (p, c) => writeFileSync(path.join(dir, p), c, 'utf8'),
            run: (cmd, args) => {
              if (cmd === 'git') {
                if (args[0] === 'commit') {
                  runGit(args)
                  throw new Error('post-commit wrapper failure')
                }
                return runGit(args)
              }
              return ''
            },
            verifyRegistry: async () => false,
            sleep: async () => {},
            log: () => {},
          },
        ),
        /post-commit wrapper failure/,
      )
      assert.equal(runGit(['rev-parse', 'HEAD']).trim(), initialHead)
      assert.equal(runGit(['status', '--porcelain']).trim(), '')
      // Detached HEAD is rejected before any checks or writes.
      runGit(['checkout', '--detach', 'HEAD'])
      let detachedWrites = 0
      await assert.rejects(
        runPublishNpm(
          {
            releaseAs: 'minor',
            dryRun: false,
            json: true,
            repo: 'org/repo',
            ref: 'main',
          },
          {
            readText: p => readFileSync(path.join(dir, p), 'utf8'),
            writeText: (p, c) => {
              detachedWrites += 1
              writeFileSync(path.join(dir, p), c, 'utf8')
            },
            run: (cmd, args) => (cmd === 'git' ? runGit(args) : ''),
            verifyRegistry: async () => false,
            sleep: async () => {},
            log: () => {},
          },
        ),
        /detached HEAD/,
      )
      assert.equal(detachedWrites, 0)
      // Partial rollback failure restores files and surfaces both errors.
      const partialFiles = new Map<string, string>([
        [
          'package.json',
          `${JSON.stringify({ name: '@example/core', version: '0.2.4' }, null, 2)}\n`,
        ],
      ])
      const originalPkg = partialFiles.get('package.json')!
      await assert.rejects(
        runPublishNpm(
          {
            releaseAs: 'minor',
            dryRun: false,
            json: true,
            repo: 'org/repo',
            ref: 'main',
          },
          {
            readText: p => partialFiles.get(p)!,
            writeText: (p, c) => {
              partialFiles.set(p, c)
            },
            run: (cmd, args) => {
              if (cmd === 'git' && args[0] === 'push') {
                throw new Error('push down')
              }
              if (cmd === 'git' && args[0] === 'reset') {
                throw new Error('lock held')
              }
              return ''
            },
            verifyRegistry: async () => false,
            sleep: async () => {},
            log: () => {},
          },
        ),
        /push down[\s\S]*Rollback for v0\.3\.0 was incomplete[\s\S]*lock held/,
      )
      assert.equal(partialFiles.get('package.json'), originalPkg)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('retries transient CI polling/log errors, rejects mismatched stage versions, and formats stderr/stdout', async () => {
    assert.equal(
      formatErrorMessage(
        Object.assign(new Error('Command failed'), {
          stderr: Buffer.from('format mismatch\n'),
          stdout: 'extra detail',
        }),
      ),
      'Command failed\nformat mismatch\nextra detail',
    )

    const files = new Map<string, string>([
      [
        'package.json',
        JSON.stringify({ name: '@example/core', version: '0.2.4' }),
      ],
    ])
    let listCalls = 0
    let viewCalls = 0
    const res = await runPublishNpm(
      {
        releaseAs: 'minor',
        dryRun: false,
        json: true,
        repo: 'org/repo',
        ref: 'main',
      },
      {
        readText: p => files.get(p)!,
        writeText: (p, c) => {
          files.set(p, c)
        },
        run: (cmd, args) => {
          if (cmd === 'git' && args[0] === 'rev-parse') {
            return 'a'.repeat(40)
          }
          if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
            listCalls += 1
            if (listCalls <= 2) {
              throw new Error('502 Bad Gateway')
            }
            return JSON.stringify([
              {
                databaseId: 80,
                headSha: 'a'.repeat(40),
                headBranch: 'main',
                status: 'completed',
                conclusion: 'success',
              },
            ])
          }
          if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
            viewCalls += 1
            if (viewCalls === 1) {
              throw new Error('log pending')
            }
            return '+ @example/core@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
          }
          if (cmd === 'pnpm' && args[0] === 'stage' && args[1] === 'approve') {
            throw new Error('401 Unauthorized')
          }
          return ''
        },
        verifyRegistry: async () => false,
        sleep: async () => {},
        log: () => {},
      },
    )
    assert.equal(res.verdict, 'awaiting-approval')
    assert.equal(res.version, '0.3.0')
    assert.ok(listCalls >= 3)
    assert.equal(viewCalls, 2)

    const mismatchFiles = new Map<string, string>([
      [
        'package.json',
        JSON.stringify({ name: '@example/core', version: '0.2.4' }),
      ],
    ])
    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        {
          readText: p => mismatchFiles.get(p)!,
          writeText: (p, c) => {
            mismatchFiles.set(p, c)
          },
          run: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'rev-parse') {
              return 'b'.repeat(40)
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
              return JSON.stringify([
                {
                  databaseId: 81,
                  headSha: 'b'.repeat(40),
                  headBranch: 'main',
                  status: 'completed',
                  conclusion: 'success',
                },
              ])
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
              return '+ @example/core@0.4.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
            }
            return ''
          },
          verifyRegistry: async () => false,
          sleep: async () => {},
          log: () => {},
        },
      ),
      /does not match expected target version 0\.3\.0/,
    )
  })

  it('validates repo slug, release.json type, workspace ranges, JSON indent, post-bump order, registry lag, missing staged pkg, and local tag idempotency', async () => {
    let repoErrCmds = 0
    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: '',
          ref: 'main',
        },
        {
          readText: () =>
            JSON.stringify({ name: '@example/core', version: '0.2.4' }),
          writeText: () => {
            throw new Error('must not write')
          },
          run: () => {
            repoErrCmds += 1
            return ''
          },
          verifyRegistry: async () => false,
          sleep: async () => {},
          log: () => {},
        },
      ),
      /Could not resolve GitHub repository slug/,
    )
    assert.equal(repoErrCmds, 0)

    for (const badRelease of ['[]', 'null']) {
      let badWrites = 0
      const files = new Map<string, string>([
        [
          'package.json',
          JSON.stringify({ name: '@example/core', version: '0.2.4' }),
        ],
        ['.config/release.json', badRelease],
      ])
      await assert.rejects(
        runPublishNpm(
          {
            releaseAs: 'minor',
            dryRun: false,
            json: true,
            repo: 'org/repo',
            ref: 'main',
          },
          {
            readText: p => files.get(p)!,
            writeText: () => {
              badWrites += 1
            },
            run: () => '',
            verifyRegistry: async () => false,
            sleep: async () => {},
            log: () => {},
          },
        ),
        /Invalid \.config\/release\.json: expected a JSON object/,
      )
      assert.equal(badWrites, 0)
    }

    const files = new Map<string, string>([
      [
        'package.json',
        `${JSON.stringify({ name: '@example/core', version: '0.2.4' }, null, 4)}\n`,
      ],
      [
        '.config/release.json',
        `${JSON.stringify({ tag: 'v0.2.4', assets: [] }, null, 4)}\n`,
      ],
    ])
    const commands: string[] = []
    let approved = false
    let polls = 0
    const res = await runPublishNpm(
      {
        releaseAs: 'minor',
        dryRun: false,
        json: true,
        repo: 'org/repo',
        ref: 'main',
      },
      {
        readText: p => files.get(p)!,
        writeText: (p, c) => {
          files.set(p, c)
        },
        run: (cmd, args) => {
          commands.push(`${cmd} ${args.join(' ')}`)
          if (cmd === 'git' && args[0] === 'rev-parse') {
            return 'e'.repeat(40)
          }
          if (cmd === 'git' && args[0] === 'rev-list') {
            return `${'e'.repeat(40)}\n`
          }
          if (cmd === 'pnpm' && args[0] === 'stage' && args[1] === 'approve') {
            approved = true
          }
          if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
            const isTag = args.includes('release-github.yml')
            return JSON.stringify([
              {
                databaseId: 82,
                headSha: 'e'.repeat(40),
                headBranch: isTag ? 'v0.3.0' : 'main',
                status: 'completed',
                conclusion: 'success',
              },
            ])
          }
          if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
            return '+ @example/core@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
          }
          return ''
        },
        verifyRegistry: async () => {
          if (!approved) {
            return false
          }
          polls += 1
          if (polls === 1) {
            throw new Error('HTTP 503')
          }
          return polls >= 3
        },
        sleep: async () => {},
        log: () => {},
      },
    )
    assert.equal(res.verdict, 'published')
    assert.match(files.get('package.json')!, / {4}"version": "0\.3\.0"/)
    assert.equal(polls, 3)
    const checkPublishIdx = commands.findIndex(c => c.includes('check:publish'))
    const buildIdx = commands.findIndex(c => c.includes('scripts/build.mts'))
    const checkReleaseIdx = commands.findIndex(c => c.includes('check:release'))
    assert.ok(checkPublishIdx >= 0)
    assert.ok(buildIdx > checkPublishIdx)
    assert.ok(checkReleaseIdx > buildIdx)
    assert.equal(
      commands.some(c => c.startsWith('git tag')),
      false,
    )
    assert.ok(commands.includes('git push origin v0.3.0'))

    // Mismatched local tag SHA is rejected.
    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: '0.3.0',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        {
          readText: p => {
            if (p !== 'package.json') {
              throw new Error('ENOENT')
            }
            return JSON.stringify({ name: '@example/core', version: '0.3.0' })
          },
          writeText: () => {},
          run: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'rev-parse') {
              return 'a'.repeat(40)
            }
            if (cmd === 'git' && args[0] === 'rev-list') {
              return `${'f'.repeat(40)}\n`
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
              return JSON.stringify([
                {
                  databaseId: 83,
                  headSha: 'a'.repeat(40),
                  headBranch: 'main',
                  status: 'completed',
                  conclusion: 'success',
                },
              ])
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
              return '+ @example/core@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
            }
            return ''
          },
          verifyRegistry: async () => true,
          sleep: async () => {},
          log: () => {},
        },
      ),
      /Local tag v0\.3\.0 already exists at/,
    )

    // Missing expected package in staged log is rejected.
    const missingFiles = new Map<string, string>([
      [
        'package.json',
        JSON.stringify({ name: '@example/core', version: '0.2.4' }),
      ],
    ])
    await assert.rejects(
      runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        {
          readText: p => missingFiles.get(p)!,
          writeText: (p, c) => {
            missingFiles.set(p, c)
          },
          run: (cmd, args) => {
            if (cmd === 'git' && args[0] === 'rev-parse') {
              return 'd'.repeat(40)
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
              return JSON.stringify([
                {
                  databaseId: 84,
                  headSha: 'd'.repeat(40),
                  headBranch: 'main',
                  status: 'completed',
                  conclusion: 'success',
                },
              ])
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
              return '+ @example/other@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
            }
            return ''
          },
          verifyRegistry: async () => false,
          sleep: async () => {},
          log: () => {},
        },
      ),
      /Expected staged package @example\/core@0\.3\.0 was missing/,
    )
  })

  it('scopes release commits with --only, repairs partial manifest drift, and verifies remote tag SHAs', async () => {
    // 1. Real git: `git commit --only -- ...updatedPaths` prevents unrelated staged files
    // from leaking into `chore(release): vX.Y.Z` even if a post-bump step dirties the index.
    const dir = mkdtempSync(path.join(tmpdir(), 'pulk-publish-scoped-commit-'))
    const runGit = (gitArgs: readonly string[]) =>
      execFileSync('git', [...gitArgs], {
        cwd: dir,
        encoding: 'utf8',
        stdio: 'pipe',
      })
    try {
      runGit(['init', '-b', 'main'])
      runGit(['config', 'user.email', 'test@example.com'])
      runGit(['config', 'user.name', 'Test User'])
      runGit(['config', 'commit.gpgsign', 'false'])
      mkdirSync(path.join(dir, '.config'), { recursive: true })
      writeFileSync(
        path.join(dir, 'package.json'),
        `${JSON.stringify({ name: '@example/core', version: '0.2.4' }, null, 2)}\n`,
        'utf8',
      )
      writeFileSync(
        path.join(dir, '.config/release.json'),
        `${JSON.stringify({ tag: 'v0.2.4', assets: [] }, null, 2)}\n`,
        'utf8',
      )
      writeFileSync(path.join(dir, '.oxfmtrc.json'), '{"ignorePatterns":[]}\n')
      runGit(['add', '.'])
      runGit(['commit', '-m', 'chore: initial'])

      let releaseHead = ''
      const res = await runPublishNpm(
        {
          releaseAs: 'minor',
          dryRun: false,
          json: true,
          repo: 'org/repo',
          ref: 'main',
        },
        {
          readText: p => readFileSync(path.join(dir, p), 'utf8'),
          writeText: (p, c) => writeFileSync(path.join(dir, p), c, 'utf8'),
          run: (cmd, args) => {
            if (cmd === 'node' && args[0] === 'scripts/build.mts') {
              writeFileSync(
                path.join(dir, '.oxfmtrc.json'),
                '{"ignorePatterns":["upstream/**"]}\n',
              )
              runGit(['add', '.oxfmtrc.json'])
              return ''
            }
            if (cmd === 'git') {
              if (args[0] === 'push') {
                releaseHead = runGit(['rev-parse', 'HEAD']).trim()
                return ''
              }
              if (args[0] === 'ls-remote') {
                return `${'9'.repeat(40)}\trefs/tags/v0.3.0\n${releaseHead}\trefs/tags/v0.3.0^{}\n`
              }
              return runGit(args)
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
              return JSON.stringify([
                {
                  databaseId: 808,
                  headSha: releaseHead,
                  headBranch: 'main',
                  status: 'completed',
                  conclusion: 'success',
                },
              ])
            }
            if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
              return '+ @example/core@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
            }
            return ''
          },
          verifyRegistry: async () => releaseHead.length > 0,
          sleep: async () => {},
          log: () => {},
        },
      )
      assert.equal(res.verdict, 'published')
      const committedFiles = runGit([
        'diff-tree',
        '--no-commit-id',
        '--name-only',
        '-r',
        'HEAD',
      ])
        .trim()
        .split('\n')
        .toSorted()
      assert.deepEqual(committedFiles, ['.config/release.json', 'package.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }

    // 2. Partial drift when root package.json already matches targetVersion repairs
    // drifted workspace package + .config/release.json instead of silently skipping.
    const driftedFiles = new Map<string, string>([
      [
        'package.json',
        `${JSON.stringify({ name: '@example/core', version: '0.3.0' }, null, 2)}\n`,
      ],
      [
        'packages/ship/package.json',
        `${JSON.stringify({ name: '@example/ship', version: '0.2.4' }, null, 2)}\n`,
      ],
      [
        '.config/release.json',
        `${JSON.stringify({ tag: 'v0.2.4', assets: [] }, null, 2)}\n`,
      ],
    ])
    const driftCommands: string[] = []
    const driftRes = await runPublishNpm(
      {
        releaseAs: '0.3.0',
        dryRun: false,
        json: true,
        repo: 'org/repo',
        ref: 'main',
      },
      {
        readText: p => {
          const val = driftedFiles.get(p)
          if (val === undefined) {
            throw new Error('ENOENT')
          }
          return val
        },
        writeText: (p, c) => {
          driftedFiles.set(p, c)
        },
        run: (cmd, args) => {
          driftCommands.push(`${cmd} ${args.join(' ')}`)
          if (cmd === 'git' && args[0] === 'rev-parse') {
            return 'a'.repeat(40)
          }
          if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
            return JSON.stringify([
              {
                databaseId: 809,
                headSha: 'a'.repeat(40),
                headBranch: 'main',
                status: 'completed',
                conclusion: 'success',
              },
            ])
          }
          if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
            return [
              '+ @example/core@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)',
              '+ @example/ship@0.3.0 (staged with id 22222222-2222-2222-2222-222222222222)',
            ].join('\n')
          }
          if (cmd === 'pnpm' && args[0] === 'stage' && args[1] === 'approve') {
            throw new Error('401 Unauthorized')
          }
          return ''
        },
        verifyRegistry: async () => false,
        sleep: async () => {},
        log: () => {},
      },
    )
    assert.equal(driftRes.verdict, 'awaiting-approval')
    assert.equal(
      JSON.parse(driftedFiles.get('packages/ship/package.json')!).version,
      '0.3.0',
    )
    assert.equal(
      JSON.parse(driftedFiles.get('.config/release.json')!).tag,
      'v0.3.0',
    )
    assert.ok(
      driftCommands.some(c =>
        c.startsWith('git commit --only -m chore(release): v0.3.0 -- '),
      ),
    )

    // 3. Mismatched remote tag SHA (both lightweight and peeled annotated) is rejected
    // before dispatching release-github.yml.
    for (const remoteTagOutput of [
      `${'f'.repeat(40)}\trefs/tags/v0.3.0\n`,
      `${'1'.repeat(40)}\trefs/tags/v0.3.0\n${'f'.repeat(40)}\trefs/tags/v0.3.0^{}\n`,
    ]) {
      const dispatched: string[] = []
      await assert.rejects(
        runPublishNpm(
          {
            releaseAs: '0.3.0',
            dryRun: false,
            json: true,
            repo: 'org/repo',
            ref: 'main',
          },
          {
            readText: p => {
              if (p !== 'package.json') {
                throw new Error('ENOENT')
              }
              return JSON.stringify({ name: '@example/core', version: '0.3.0' })
            },
            writeText: () => {
              throw new Error('minified matching package must not rewrite')
            },
            run: (cmd, args) => {
              if (cmd === 'gh' && args[0] === 'workflow') {
                dispatched.push(args.join(' '))
              }
              if (cmd === 'git' && args[0] === 'rev-parse') {
                return 'a'.repeat(40)
              }
              if (cmd === 'git' && args[0] === 'ls-remote') {
                return remoteTagOutput
              }
              if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
                return JSON.stringify([
                  {
                    databaseId: 810,
                    headSha: 'a'.repeat(40),
                    headBranch: 'main',
                    status: 'completed',
                    conclusion: 'success',
                  },
                ])
              }
              if (cmd === 'gh' && args[0] === 'run' && args[1] === 'view') {
                return '+ @example/core@0.3.0 (staged with id 11111111-1111-1111-1111-111111111111)\n'
              }
              return ''
            },
            verifyRegistry: async () => true,
            sleep: async () => {},
            log: () => {},
          },
        ),
        new RegExp(
          `Remote tag v0\\.3\\.0 on origin already points to ${'f'.repeat(40)}, expected ${'a'.repeat(40)}`,
        ),
      )
      assert.equal(
        dispatched.some(d => d.includes('release-github.yml')),
        false,
      )
    }
  })
})

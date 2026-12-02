import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const repoRoot = fileURLToPath(new URL('../../../../../../..', import.meta.url))
const scriptsDir = path.join(
  repoRoot,
  'packages/ai/catalog/skills/pulk/setting-up-private-github-apps/scripts',
)

describe('setting-up-private-github-apps check-bot scripts', () => {
  it('register.mts builds a read-only check-bot registration URL with zero write permissions', () => {
    const output = execFileSync(
      process.execPath,
      [
        path.join(scriptsDir, 'register.mts'),
        '--repo',
        'aiahpkg/aiah',
        '--role',
        'check',
        '--organization',
      ],
      { encoding: 'utf8' },
    ).trim()

    const parsed = new URL(output)
    expect(parsed.origin + parsed.pathname).toBe(
      'https://github.com/organizations/aiahpkg/settings/apps/new',
    )
    expect(parsed.searchParams.get('name')).toBe('@aiahpkg/check-bot')
    expect(parsed.searchParams.get('url')).toBe(
      'https://github.com/aiahpkg/aiah',
    )
    expect(parsed.searchParams.get('public')).toBe('false')
    expect(parsed.searchParams.get('webhook_active')).toBe('false')
    expect(parsed.searchParams.get('administration')).toBe('read')
    expect(parsed.searchParams.get('actions_variables')).toBe('read')
    expect(parsed.searchParams.get('contents')).toBeNull()
    expect(parsed.searchParams.get('pull_requests')).toBeNull()
  })

  it('register.mts preserves PR and Release permission query parameters', () => {
    const prUrl = new URL(
      execFileSync(
        process.execPath,
        [
          path.join(scriptsDir, 'register.mts'),
          '--repo',
          'aiahpkg/aiah',
          '--role',
          'pr',
        ],
        { encoding: 'utf8' },
      ).trim(),
    )
    expect(prUrl.searchParams.get('contents')).toBe('write')
    expect(prUrl.searchParams.get('pull_requests')).toBe('write')
    expect(prUrl.searchParams.get('administration')).toBeNull()

    const releaseUrl = new URL(
      execFileSync(
        process.execPath,
        [
          path.join(scriptsDir, 'register.mts'),
          '--repo',
          'aiahpkg/aiah',
          '--role',
          'release',
        ],
        { encoding: 'utf8' },
      ).trim(),
    )
    expect(releaseUrl.searchParams.get('contents')).toBe('write')
    expect(releaseUrl.searchParams.get('pull_requests')).toBeNull()
    expect(releaseUrl.searchParams.get('administration')).toBeNull()
  })

  it('setup.mts and credentials.mts expose check role in usage/help output', () => {
    const setupHelp = execFileSync(
      process.execPath,
      [path.join(scriptsDir, 'setup.mts'), '--help'],
      { encoding: 'utf8' },
    )
    expect(setupHelp).toMatch(/--check-pem FILE/)

    expect(() => {
      execFileSync(
        process.execPath,
        [path.join(scriptsDir, 'credentials.mts')],
        {
          encoding: 'utf8',
          stdio: 'pipe',
        },
      )
    }).toThrow(/--role pr\|release\|check/)
  })
})

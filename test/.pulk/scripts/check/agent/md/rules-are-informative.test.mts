import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import { after, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const TARGET_PATH = fileURLToPath(
  new URL(
    '../../../../../../.pulk/scripts/check/agent/md/rules-are-informative.mts',
    import.meta.url,
  ),
)

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'pulk-informative-'))
after(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

interface MockState {
  repoRoot: string
  stderrChunks: string[]
  stdoutChunks: string[]
}

const MOCK_KEY = Symbol.for('pulk.test.rulesAreInformativeMocks')
const mockState: MockState = {
  repoRoot: tmpRoot,
  stderrChunks: [],
  stdoutChunks: [],
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_KEY] = mockState

const hooks = registerHooks({
  load(url, context, nextLoad) {
    if (url === 'mock:informative-paths') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.rulesAreInformativeMocks')]
          export const REPO_ROOT = state.repoRoot
        `,
      }
    }
    if (url === 'mock:informative-script-output') {
      return {
        format: 'module',
        shortCircuit: true,
        source: `
          const state = globalThis[Symbol.for('pulk.test.rulesAreInformativeMocks')]
          const logger = {
            write(chunk) {
              state.stdoutChunks.push(String(chunk))
              return true
            },
          }
          export function getScriptLogger() {
            return logger
          }
          export function writeScriptStderr(chunk) {
            state.stderrChunks.push(String(chunk))
            return true
          }
        `,
      }
    }
    return nextLoad(url, context)
  },
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.endsWith(
        '/.pulk/scripts/check/agent/md/rules-are-informative.mts',
      )
    ) {
      if (specifier === '../../../paths.mts') {
        return { shortCircuit: true, url: 'mock:informative-paths' }
      }
      if (specifier === '../../../process/script-output.mts') {
        return { shortCircuit: true, url: 'mock:informative-script-output' }
      }
    }
    return nextResolve(specifier, context)
  },
})

const { audit, main } =
  await import('../../../../../../.pulk/scripts/check/agent/md/rules-are-informative.mts')

after(() => {
  hooks.deregister()
})

function resetAgentsMd(): string {
  const mdPath = path.join(tmpRoot, 'AGENTS.md')
  rmSync(mdPath, { force: true })
  return mdPath
}

describe('rules-are-informative', () => {
  it('audits only column-0 bullets inside the pulk block across all anchor kinds', () => {
    const longRule = 'A'.repeat(70)
    const content = [
      '- Outside before block without anchor',
      '<!-- <pulk> -->',
      '### Heading inside block',
      '  - Indented sub-bullet without anchor',
      '',
      '- Hook rule (enforced by `.claude/hooks/pulk/guard.mts`)',
      '- Docs rule [details](docs/pulk/agents.md/style.md)',
      '- Skill rule `.claude/skills/pulk/check/SKILL.md`',
      '- Advisory inline rule (advisory, no enforcement)',
      '- Advisory comment rule <!-- advisory -->',
      `- ${longRule}`,
      '<!-- </pulk> -->',
      '- Outside after block without anchor',
    ].join('\r\n')

    const result = audit(content)
    assert.equal(result.totalSections, 6)
    assert.equal(result.enforcedSections, 5)
    assert.deepEqual(result.findings, [
      { line: 11, heading: longRule.slice(0, 60) },
    ])
  })

  it('exits with code 0 when AGENTS.md is absent', t => {
    const prevExitCode = process.exitCode
    t.after(() => {
      process.exitCode = prevExitCode
      resetAgentsMd()
    })

    resetAgentsMd()
    mockState.stdoutChunks.length = 0
    mockState.stderrChunks.length = 0
    process.exitCode = 1
    main()
    assert.equal(process.exitCode, 0)
    assert.deepEqual(mockState.stdoutChunks, [])
    assert.deepEqual(mockState.stderrChunks, [])
  })

  it('prints --score for empty and non-empty pulk blocks, and default summary otherwise', t => {
    const prevArgv = process.argv
    const prevExitCode = process.exitCode
    t.after(() => {
      process.argv = prevArgv
      process.exitCode = prevExitCode
      resetAgentsMd()
    })

    const mdPath = resetAgentsMd()
    writeFileSync(mdPath, '# Empty\n', 'utf8')
    mockState.stdoutChunks.length = 0
    mockState.stderrChunks.length = 0
    process.argv = ['node', TARGET_PATH, '--score']
    process.exitCode = undefined
    main()
    assert.match(mockState.stdoutChunks.join(''), /0\/0 sections \(100%\)/)

    writeFileSync(
      mdPath,
      [
        '<!-- <pulk> -->',
        '- Rule one [docs](docs/rule-one.md)',
        '- Rule two <!-- advisory -->',
        '<!-- </pulk> -->',
      ].join('\n'),
      'utf8',
    )
    mockState.stdoutChunks.length = 0
    process.argv = ['node', TARGET_PATH, '--score']
    main()
    assert.match(mockState.stdoutChunks.join(''), /2\/2 sections \(100%\)/)

    mockState.stdoutChunks.length = 0
    process.argv = ['node', TARGET_PATH]
    main()
    assert.match(
      mockState.stdoutChunks.join(''),
      /all 2 pulk sections anchor to an enforcer, docs link, or advisory opt-out\./,
    )
  })

  it('reports singular and plural findings to stderr and sets exitCode 1', t => {
    const prevArgv = process.argv
    const prevExitCode = process.exitCode
    t.after(() => {
      process.argv = prevArgv
      process.exitCode = prevExitCode
      resetAgentsMd()
    })

    const mdPath = resetAgentsMd()
    writeFileSync(
      mdPath,
      ['<!-- <pulk> -->', '- Bare prose rule', '<!-- </pulk> -->'].join('\n'),
      'utf8',
    )
    mockState.stderrChunks.length = 0
    process.argv = ['node', TARGET_PATH]
    process.exitCode = undefined
    main()
    assert.equal(process.exitCode, 1)
    const singularOut = mockState.stderrChunks.join('')
    assert.match(singularOut, /1 section in the pulk block lack any of:/)
    assert.match(singularOut, /line 2: - Bare prose rule/)

    writeFileSync(
      mdPath,
      [
        '<!-- <pulk> -->',
        '- First unanchored rule',
        '- Second unanchored rule',
        '<!-- </pulk> -->',
      ].join('\n'),
      'utf8',
    )
    mockState.stderrChunks.length = 0
    process.exitCode = undefined
    main()
    assert.equal(process.exitCode, 1)
    const pluralOut = mockState.stderrChunks.join('')
    assert.match(pluralOut, /2 sections in the pulk block lack any of:/)
    assert.match(pluralOut, /line 2: - First unanchored rule/)
    assert.match(pluralOut, /line 3: - Second unanchored rule/)
  })

  it('exits 0 on --help when executed as CLI entrypoint', () => {
    const res = spawnSync(process.execPath, [TARGET_PATH, '--help'], {
      encoding: 'utf8',
    })
    assert.equal(res.status, 0)
    assert.match(res.stdout, /rules-are-informative\.mts/)
  })
})

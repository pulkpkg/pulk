import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  checkPackageReadmeText,
  checkPackageReadmes,
  classifyPackageArchetype,
  runCheckPackageReadmesCli,
} from '../../../../../packages/check/codify/checks/package-readmes.mts'
import { measureReadability } from '../../../../../packages/check/codify/readability.mts'

test('classifyPackageArchetype classifies all 6 package archetypes', () => {
  assert.equal(classifyPackageArchetype({ name: '@pulk/cli' }), 'cli')
  assert.equal(
    classifyPackageArchetype({
      name: '@pulk/guard-darwin-arm64',
      os: ['darwin'],
      cpu: ['arm64'],
    }),
    'native-leaf',
  )
  assert.equal(
    classifyPackageArchetype({ name: '@pulk/bun-security-scanner' }),
    'scanner',
  )
  assert.equal(
    classifyPackageArchetype({ name: '@pulk/core-security-scanner' }),
    'library',
  )
  assert.equal(
    classifyPackageArchetype({ name: '@pulk/claude-security-plugin' }),
    'plugin',
  )
  assert.equal(
    classifyPackageArchetype({
      name: '@pulk/fmt',
      exports: { '.': './dist/index.cjs', './presets': './dist/presets.cjs' },
    }),
    'preset',
  )
  assert.equal(
    classifyPackageArchetype({
      name: '@pulk/purl',
      exports: { '.': './dist/index.cjs' },
    }),
    'library',
  )
})

test('checkPackageReadmeText accepts clean 3rd-grade READMEs and flags anti-patterns', () => {
  const cleanPreset = [
    '# @pulk/fmt',
    '',
    'Format code and shrink image files in your repo.',
    '',
    '## Install',
    '',
    'Use the Pulk CLI. It adds this package as a pinned dev dependency.',
    '',
    '```sh',
    'npx pulk setup --presets fmt --apply',
    '```',
    '',
    '## Usage',
    '',
    '```sh',
    'pnpm run format',
    '```',
    '',
    '## License',
    '',
    'MIT',
    '',
  ].join('\n')

  assert.deepEqual(
    checkPackageReadmeText({
      pkg: {
        name: '@pulk/fmt',
        exports: {
          '.': './dist/index.cjs',
          './presets': './dist/presets.cjs',
          './package.json': './package.json',
        },
      },
      relPath: 'packages/fmt/README.md',
      markdown: cleanPreset,
    }),
    [],
  )

  const bad = checkPackageReadmeText({
    pkg: {
      name: '@pulk/demo',
      exports: { '.': './dist/index.cjs', './presets': './dist/presets.cjs' },
    },
    relPath: 'packages/demo/README.md',
    mode: 'packed',
    markdown: [
      '# Wrong Name',
      '',
      'Simply use this tool — e.g. for things (with a very long parenthetical aside here).',
      'Read [here](docs/guide.md) or https://raw.githubusercontent.com/pulkpkg/pulk/HEAD/assets/a.svg',
      '',
      '```sh',
      'cargo test',
      '```',
      '',
      '```sh',
      'cargo test',
      '```',
    ].join('\n'),
  })

  const rules = new Set(bad.map(v => v.rule))
  for (const expected of [
    'readme-h1-mismatch',
    'readme-missing-install',
    'readme-missing-archetype-section',
    'readme-missing-license',
    'readme-contributor-command',
    'readme-em-dash',
    'readme-long-parenthetical',
    'readme-style-violation',
    'readme-relative-link',
    'readme-unpinned-head-ref',
    'readme-duplicate-code-block',
    'readme-gate-missing-cli-flow',
  ] as const) {
    assert.ok(rules.has(expected), `expected rule ${expected}`)
  }
})

test('checkPackageReadmes and CLI handle clean and failing temp repos', () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-pkg-readmes-'))
  try {
    mkdirSync(path.join(tmp, 'packages', 'fmt'), { recursive: true })
    writeFileSync(
      path.join(tmp, 'packages', 'fmt', 'package.json'),
      JSON.stringify({ name: '@pulk/fmt', version: '0.1.0' }),
    )
    writeFileSync(
      path.join(tmp, 'packages', 'fmt', 'README.md'),
      '# @pulk/fmt\n\nFormat files.\n\n## Install\n\n```sh\npnpm add -D @pulk/fmt\n```\n\n## Usage\n\n```ts\nimport "@pulk/fmt"\n```\n\n## License\n\nMIT\n',
    )

    const okSummary = checkPackageReadmes({ rootDir: tmp })
    assert.equal(okSummary.ok, true)
    assert.equal(okSummary.checkedFiles, 1)
    assert.equal(runCheckPackageReadmesCli(['--json'], { rootDir: tmp }), 0)

    writeFileSync(
      path.join(tmp, 'packages', 'fmt', 'README.md'),
      '# Wrong\n\nNo sections.\n',
    )
    assert.equal(runCheckPackageReadmesCli([], { rootDir: tmp }), 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  const desc = spawnSync(
    process.execPath,
    ['packages/check/codify/checks/package-readmes.mts', '--describe'],
    { encoding: 'utf8' },
  )
  assert.equal(desc.status, 0)
})

test('checkPackageReadmeText requires host wiring for plugins and scanners', () => {
  const missingHost = checkPackageReadmeText({
    pkg: { name: '@pulk/opencode-security-plugin' },
    relPath: 'packages/opencode-security-plugin/README.md',
    markdown: [
      '# @pulk/opencode-security-plugin',
      '',
      'OpenCode security plugin.',
      '',
      '## Install',
      '',
      '```sh',
      'pnpm add @pulk/opencode-security-plugin',
      '```',
      '',
      '## Usage',
      '',
      '```js',
      "export { PulkSecurityPlugin } from '@pulk/opencode-security-plugin'",
      '```',
      '',
      '## License',
      '',
      'MIT',
      '',
    ].join('\n'),
  })
  assert.ok(
    missingHost.some(v => v.rule === 'readme-plugin-missing-host-wiring'),
  )
})

test('checkPackageReadmeText enforces Pulk CLI pinned dev-dep flow for gate packages', () => {
  const pkg = {
    name: '@pulk/check',
    exports: { '.': './dist/index.cjs', './presets': './dist/presets.cjs' },
  }
  const missingCli = checkPackageReadmeText({
    pkg,
    relPath: 'packages/check/README.md',
    markdown: [
      '# @pulk/check',
      '',
      'Run repo checks.',
      '',
      '## Install',
      '',
      'Add as a pinned dev dependency.',
      '',
      '```sh',
      'pnpm add -D @pulk/check',
      '```',
      '',
      '## Usage',
      '',
      '```sh',
      'pnpm run check',
      '```',
      '',
      '## License',
      '',
      'MIT',
      '',
    ].join('\n'),
  })
  assert.ok(missingCli.some(v => v.rule === 'readme-gate-missing-cli-flow'))

  const missingPinned = checkPackageReadmeText({
    pkg,
    relPath: 'packages/check/README.md',
    markdown: [
      '# @pulk/check',
      '',
      'Run repo checks.',
      '',
      '## Install',
      '',
      'Use the Pulk CLI.',
      '',
      '```sh',
      'npx pulk setup --presets check --apply',
      '```',
      '',
      '## Usage',
      '',
      '```sh',
      'pnpm run check',
      '```',
      '',
      '## License',
      '',
      'MIT',
      '',
    ].join('\n'),
  })
  assert.ok(missingPinned.some(v => v.rule === 'readme-gate-missing-cli-flow'))

  const validMultiPreset = checkPackageReadmeText({
    pkg,
    relPath: 'packages/check/README.md',
    markdown: [
      '# @pulk/check',
      '',
      'Run repo checks.',
      '',
      '## Install',
      '',
      'Use the Pulk CLI. It adds this package as a pinned dev dependency.',
      '',
      '```sh',
      'npx pulk setup --presets fmt,check --apply',
      '```',
      '',
      '## Usage',
      '',
      '```sh',
      'pnpm run check',
      '```',
      '',
      '## License',
      '',
      'MIT',
      '',
    ].join('\n'),
  })
  assert.deepEqual(validMultiPreset, [])

  const hyphenatedFalsePositive = checkPackageReadmeText({
    pkg,
    relPath: 'packages/check/README.md',
    markdown: [
      '# @pulk/check',
      '',
      'Run repo checks.',
      '',
      '## Install',
      '',
      'Use the Pulk CLI. It adds this package as a pinned dev dependency.',
      '',
      '```sh',
      'npx pulk setup --presets check-other --apply',
      '```',
      '',
      '## Usage',
      '',
      '```sh',
      'pnpm run check',
      '```',
      '',
      '## License',
      '',
      'MIT',
      '',
    ].join('\n'),
  })
  assert.ok(
    hyphenatedFalsePositive.some(
      v => v.rule === 'readme-gate-missing-cli-flow',
    ),
  )

  for (const cmd of [
    'npx pulk setup --presets=check --apply',
    'npx pulk setup --apply --presets check',
  ]) {
    const validVariant = checkPackageReadmeText({
      pkg,
      relPath: 'packages/check/README.md',
      markdown: [
        '# @pulk/check',
        '',
        'Run repo checks.',
        '',
        '## Install',
        '',
        'Use the Pulk CLI. It adds this package as a pinned dev dependency.',
        '',
        '```sh',
        cmd,
        '```',
        '',
        '## Usage',
        '',
        '```sh',
        'pnpm run check',
        '```',
        '',
        '## License',
        '',
        'MIT',
        '',
      ].join('\n'),
    })
    assert.deepEqual(validVariant, [], `Expected valid CLI command: ${cmd}`)
  }
})

test('measureReadability handles empty prose, fences, tables, and multi-syllable words', () => {
  assert.deepEqual(
    measureReadability(
      [
        '# Heading',
        '',
        '```sh',
        'echo ignored prose inside code fence',
        '```',
        '',
        '| a | b |',
        '---',
        '<!-- comment -->',
        '<details><summary>ignored</summary></details>',
        'One two.',
      ].join('\n'),
    ),
    {
      words: 0,
      sentences: 0,
      syllables: 0,
      gradeLevel: 0,
      longestSentenceWords: 0,
    },
  )

  const metrics = measureReadability(
    [
      '- Run the fast tool in your repo.',
      '> Rhythm myths stay calm and brief.',
    ].join('\n'),
  )
  assert.equal(metrics.sentences, 2)
  assert.ok(metrics.words >= 12)
  assert.ok(metrics.syllables >= metrics.words)
  assert.ok(metrics.longestSentenceWords >= 6)
})

test('checkPackageReadmeText covers missing/multiple H1, word budget, native-leaf, exports, readability, and root CLI', () => {
  const noH1 = checkPackageReadmeText({
    pkg: { name: '@pulk/lib' },
    relPath: 'packages/lib/README.md',
    markdown: 'No title.\n\n## Install\n\n## Usage\n\n## License\n\nMIT\n',
  })
  assert.ok(noH1.some(v => v.rule === 'readme-missing-h1'))

  const multiH1AndExports = checkPackageReadmeText({
    pkg: {
      name: '@pulk/lib',
      exports: {
        '.': './dist/index.cjs',
        './sub': './dist/sub.cjs',
        './package.json': './package.json',
      },
    },
    relPath: 'packages/lib/README.md',
    markdown: [
      '# @pulk/lib',
      '',
      '# Extra heading',
      '',
      'Implementation sophistication necessitates extraordinary architectural rationalization across multifaceted multidisciplinary organizational methodologies and hyperdimensional computational infrastructure paradigms today.',
      'This single sentence intentionally contains far more than twenty two separate plain English words so that the sentence length readability guard reliably fires during automated testing.',
      '',
      '## Install',
      '',
      '```sh',
      '',
      '```',
      '',
      '## Usage',
      '',
      '## Exports',
      '',
      'Only root export.',
      '',
      '## License',
      '',
      'MIT',
      '',
      'word '.repeat(150),
    ].join('\n'),
  })
  const rules = new Set(multiH1AndExports.map(v => v.rule))
  assert.ok(rules.has('readme-multiple-h1'))
  assert.ok(rules.has('readme-word-budget'))
  assert.ok(rules.has('readme-undocumented-export'))
  assert.ok(rules.has('readme-readability'))

  const cleanLeaf = checkPackageReadmeText({
    pkg: {
      name: '@pulk/guard-linux-x64-gnu',
      os: ['linux'],
      cpu: ['x64'],
    },
    relPath: 'packages/guard-linux-x64-gnu/README.md',
    markdown: '# @pulk/guard-linux-x64-gnu\n\nNative binary.\n',
  })
  assert.deepEqual(cleanLeaf, [])

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'pulk-pkg-readmes-root-'))
  try {
    writeFileSync(
      path.join(tmp, 'package.json'),
      JSON.stringify({ name: '@pulk/cli', version: '0.1.0' }),
    )
    writeFileSync(
      path.join(tmp, 'README.md'),
      '# @pulk/cli\n\nRun Pulk.\n\n## Install\n\n```sh\npnpm add @pulk/cli\n```\n\n## Usage\n\n```sh\nnpx pulk guide\n```\n\n## License\n\nMIT\n',
    )
    assert.equal(
      runCheckPackageReadmesCli(['--include-root'], { rootDir: tmp }),
      0,
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

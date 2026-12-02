import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  detectPublishEcosystems,
  repositoryScripts,
  scriptNames,
  updateStages,
} from '../../../src/pulk/repo-scripts.mts'
import { plan, apply } from '../../../src/pulk/plan.mts'
import { sha256 } from '../../../src/pulk/files.mts'

function fixture(manifest: object) {
  const root = mkdtempSync(join(tmpdir(), 'pulk-commands-'))
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest))
  return root
}

test('adoption supplies complete commands and exact tools without running or changing existing scripts', () => {
  const root = fixture({
    name: 'example',
    scripts: {
      test: 'custom-test',
      lint: 'eslint .',
      cover: 'custom-coverage',
    },
    devDependencies: {
      eslint: '9.0.0',
      oxfmt: '0.65.0',
      prettier: '3.0.0',
    },
  })
  try {
    const changes = repositoryScripts(root)
    const manifest = JSON.parse(changes[0]!.after)
    for (const name of scriptNames) {
      assert.equal(typeof manifest.scripts[name], 'string')
    }
    assert.equal(manifest.scripts.test, 'custom-test')
    assert.equal(manifest.scripts.lint, 'eslint .')
    assert.equal(manifest.scripts.cover, 'custom-coverage')
    assert.equal(
      manifest.scripts.coverage,
      'node .pulk/scripts/repository/commands.mts coverage',
    )
    assert.equal(
      manifest.scripts['canon'],
      'node .pulk/scripts/repository/commands.mts canon',
    )
    assert.equal(
      manifest.scripts['canon:cover'],
      'node .pulk/scripts/repository/commands.mts canon:cover',
    )
    assert.equal(
      manifest.scripts['check:docs'],
      'node .pulk/scripts/repository/commands.mts check:docs',
    )
    const canonConfig = JSON.parse(changes[3]!.after)
    assert.equal(canonConfig.schemaVersion, 1)
    assert.equal(canonConfig.pillars.cover.budgetPath, 'data/cover/budget.json')
    assert.deepEqual(JSON.parse(changes[1]!.after).tasks.check, [
      ['pnpm', 'run', 'format:check'],
      ['pnpm', 'run', 'lint'],
      ['pnpm', 'run', 'check:docs'],
      ['pnpm', 'run', 'canon'],
      ['pnpm', 'run', 'test'],
    ])
    assert.equal(JSON.parse(changes[1]!.after).tasks.coverage, undefined)
    assert.deepEqual(JSON.parse(changes[1]!.after).tasks.format, [
      ['pnpm', 'exec', 'prettier', '--write', '.'],
    ])
    assert.deepEqual(JSON.parse(changes[1]!.after).tasks['format:check'], [
      ['pnpm', 'exec', 'prettier', '--check', '.'],
    ])
    assert.equal(manifest.devDependencies.oxfmt, '0.65.0')
    assert.equal(manifest.devDependencies['oxlint-plugin-slimdeer'], '0.6.1')
    assert.equal(manifest.devDependencies.c8, '12.0.0')
    assert.equal(
      JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).scripts.fix,
      undefined,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('repository command adoption requires an existing package manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-commands-no-package-'))
  try {
    assert.throws(() => repositoryScripts(root), /require package\.json/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('adoption creates one canonical coverage command without replacing a custom coverage script', () => {
  const root = fixture({
    scripts: {
      cover: 'node scripts/custom-cover.mjs --all',
      'coverage:report': 'node scripts/report-coverage.mjs',
    },
  })
  try {
    const changes = repositoryScripts(root)
    const manifest = JSON.parse(changes[0]!.after)
    assert.equal(manifest.scripts.cover, 'node scripts/custom-cover.mjs --all')
    assert.equal(
      manifest.scripts.coverage,
      'node .pulk/scripts/repository/commands.mts coverage',
    )
    assert.equal(
      manifest.scripts['canon'],
      'node .pulk/scripts/repository/commands.mts canon',
    )
    assert.equal(
      manifest.scripts['canon:cover'],
      'node .pulk/scripts/repository/commands.mts canon:cover',
    )
    assert.equal(
      manifest.scripts['check:docs'],
      'node .pulk/scripts/repository/commands.mts check:docs',
    )
    const canonConfig = JSON.parse(changes[3]!.after)
    assert.equal(canonConfig.schemaVersion, 1)
    assert.equal(canonConfig.pillars.cover.budgetPath, 'data/cover/budget.json')
    assert.equal(
      manifest.scripts['coverage:report'],
      'node scripts/report-coverage.mjs',
    )
    assert.doesNotMatch(manifest.scripts.coverage, /run cover(?:\s|$)/)
    assert.equal(JSON.parse(changes[1]!.after).tasks.coverage, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('adoption preserves a repository-defined canonical coverage command', () => {
  const root = fixture({
    scripts: {
      cover: 'node scripts/custom-cover.mjs',
      coverage: 'node scripts/coverage.mjs --full',
    },
  })
  try {
    const manifest = JSON.parse(repositoryScripts(root)[0]!.after)
    assert.equal(manifest.scripts.cover, 'node scripts/custom-cover.mjs')
    assert.equal(manifest.scripts.coverage, 'node scripts/coverage.mjs --full')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('plan applies editable manifest/config, preserves custom recipes, and is idempotent', () => {
  const root = fixture({ name: 'example' })
  try {
    const preview = plan(root, ['repository/commands'])
    assert.ok(preview.changes.some(change => change.file === 'package.json'))
    apply(preview)
    assert.ok(plan(root).changes.every(change => change.status === 'unchanged'))
    const file = join(root, '.config/repository-commands.json')
    writeFileSync(
      file,
      JSON.stringify({ tasks: { check: [['custom-check']] } }),
    )
    assert.equal(repositoryScripts(root)[1]!.after, readFileSync(file, 'utf8'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('adoption respects existing coverage scope and detects Vitest and fuzz scripts', () => {
  const root = fixture({
    scripts: { 'test:fuzz': 'property-runner' },
    devDependencies: { vitest: '5.1.0' },
  })
  try {
    mkdirSync(join(root, '.config'))
    writeFileSync(join(root, '.config/coverage.json'), '{"threshold":99}')
    const changes = repositoryScripts(root)
    const config = JSON.parse(changes[1]!.after)
    assert.deepEqual(config.tasks.test, [['pnpm', 'exec', 'vitest', 'run']])
    assert.deepEqual(config.tasks.fuzz, [['pnpm', 'run', 'test:fuzz']])
    assert.equal(changes[2]!.after, '{"threshold":99}')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('invalid manifests and changes after preview fail before writing', () => {
  const root = fixture({ scripts: [] })
  try {
    assert.throws(() => repositoryScripts(root), /scripts must/)
    writeFileSync(join(root, 'package.json'), '{}')
    const preview = plan(root, ['repository/commands'])
    writeFileSync(join(root, 'package.json'), '{"name":"changed"}')
    assert.throws(() => apply(preview), /changed since preview/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('setup automatically adopts commands and the inlined test entrypoint executes a real test', () => {
  const root = fixture({ name: 'new-project' })
  try {
    assert.equal(spawnSync('git', ['init', '--quiet', root]).status, 0)
    const entry = new URL('../../../bin/pulk.mts', import.meta.url).pathname
    const setup = spawnSync(
      process.execPath,
      [
        entry,
        'setup',
        '--root',
        root,
        '--snippets',
        'settings/editorconfig',
        '--json',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(setup.status, 0, setup.stderr)
    assert.ok(JSON.parse(setup.stdout).snippets.includes('repository/commands'))
    mkdirSync(join(root, 'test'))
    writeFileSync(
      join(root, 'test/behavior.test.mts'),
      "import {test} from 'node:test'; import assert from 'node:assert/strict'; test('real behavior', () => assert.equal(2 + 2, 4));",
    )
    const run = spawnSync(
      process.execPath,
      ['.pulk/scripts/repository/commands.mts', 'test'],
      {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, NODE_TEST_CONTEXT: undefined },
      },
    )
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /real behavior/)
    const fuzz = spawnSync(
      process.execPath,
      ['.pulk/scripts/repository/commands.mts', 'fuzz'],
      { cwd: root, encoding: 'utf8' },
    )
    assert.equal(fuzz.status, 1)
    assert.match(fuzz.stderr, /No fuzz tests found/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('update reuses the gated shared updater without inventing unsupported bypass or preview flags', () => {
  const root = fixture({})
  try {
    mkdirSync(join(root, '.pulk/scripts'), { recursive: true })
    writeFileSync(
      join(root, '.pulk/scripts/update.mts'),
      '// existing gated updater',
    )
    const config = JSON.parse(repositoryScripts(root)[1]!.after)
    assert.deepEqual(config.updateStages[0].gate, [['pnpm', 'run', 'check']])
    assert.deepEqual(config.updateStages[0].apply, [
      ['node', '.pulk/scripts/update.mts'],
    ])
    assert.equal(config.updateStages[1].name, 'pulk')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('fresh setup keeps native lint in the shared flow and does not add watch or native aliases', () => {
  const root = fixture({})
  try {
    const changes = repositoryScripts(root, [
      'settings/clang-tidy',
      'settings/clang-format',
    ])
    const manifest = JSON.parse(changes[0]!.after)
    const config = JSON.parse(changes[1]!.after)
    assert.equal(Object.hasOwn(manifest.scripts, 'test:watch'), false)
    assert.equal(Object.hasOwn(manifest.scripts, 'lint:native'), false)
    assert.ok(manifest.scripts['check:publish'])
    assert.ok(manifest.scripts['check:release'])
    assert.ok(config.fileTools.lint.some(tool => tool.name === 'C/C++'))
    assert.ok(config.fileTools.format.some(tool => tool.name === 'C/C++'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dependency update stages prefer explicit scripts and use shared fallbacks', t => {
  const root = mkdtempSync(join(tmpdir(), 'pulk-update-stages-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const update = () => updateStages(root, {})[0]

  assert.deepEqual(update().gate, [])
  assert.deepEqual(update().apply, [])

  mkdirSync(join(root, '.pulk/scripts'), { recursive: true })
  writeFileSync(join(root, '.pulk/scripts/update.mts'), '')
  assert.deepEqual(update().gate, [['pnpm', 'run', 'check']])
  assert.deepEqual(update().apply, [['node', '.pulk/scripts/update.mts']])

  const explicit = updateStages(root, {
    'update:check': 'custom:check',
    'update:dependencies': 'custom:update',
  })[0]
  assert.deepEqual(explicit.gate, [['pnpm', 'run', 'update:check']])
  assert.deepEqual(explicit.apply, [['pnpm', 'run', 'update:dependencies']])
})

test('fresh setup with Rust settings registers Rust lint and format fileTools', () => {
  const root = fixture({})
  try {
    const changes = repositoryScripts(root, [
      'settings/clippy',
      'settings/rustfmt',
    ])
    const config = JSON.parse(changes[1]!.after)
    assert.ok(config.fileTools.lint.some(tool => tool.name === 'Rust'))
    assert.ok(config.fileTools.format.some(tool => tool.name === 'Rust'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('default oxlint and oxfmt fileTools include --no-error-on-unmatched-pattern while eslint and prettier omit it', () => {
  const oxcRoot = fixture({ name: 'oxc-repo' })
  const legacyRoot = fixture({
    name: 'legacy-repo',
    devDependencies: { eslint: '9.0.0', prettier: '3.0.0' },
  })
  try {
    const oxcConfig = JSON.parse(repositoryScripts(oxcRoot)[1]!.after)
    const oxcLint = oxcConfig.fileTools.lint[0]
    const oxcFormat = oxcConfig.fileTools.format[0]
    assert.ok(oxcLint.check.includes('--no-error-on-unmatched-pattern'))
    assert.ok(oxcLint.fix.includes('--no-error-on-unmatched-pattern'))
    assert.ok(oxcFormat.check.includes('--no-error-on-unmatched-pattern'))
    assert.ok(oxcFormat.fix.includes('--no-error-on-unmatched-pattern'))

    const legacyConfig = JSON.parse(repositoryScripts(legacyRoot)[1]!.after)
    const legacyLint = legacyConfig.fileTools.lint[0]
    const legacyFormat = legacyConfig.fileTools.format[0]
    assert.equal(
      legacyLint.check.includes('--no-error-on-unmatched-pattern'),
      false,
    )
    assert.equal(
      legacyLint.fix.includes('--no-error-on-unmatched-pattern'),
      false,
    )
    assert.equal(
      legacyFormat.check.includes('--no-error-on-unmatched-pattern'),
      false,
    )
    assert.equal(
      legacyFormat.fix.includes('--no-error-on-unmatched-pattern'),
      false,
    )
  } finally {
    rmSync(oxcRoot, { recursive: true, force: true })
    rmSync(legacyRoot, { recursive: true, force: true })
  }
})

test('detectPublishEcosystems identifies npm, cargo, and brew ecosystems accurately', () => {
  const npmRoot = fixture({ name: 'public-pkg' })
  try {
    assert.deepEqual(detectPublishEcosystems(npmRoot), {
      npm: true,
      cargo: false,
      brew: false,
    })
  } finally {
    rmSync(npmRoot, { recursive: true, force: true })
  }

  const privateRoot = fixture({ name: 'private-pkg', private: true })
  try {
    assert.deepEqual(detectPublishEcosystems(privateRoot), {
      npm: false,
      cargo: false,
      brew: false,
    })
    mkdirSync(join(privateRoot, 'packages/pub'), { recursive: true })
    writeFileSync(
      join(privateRoot, 'packages/pub/package.json'),
      JSON.stringify({ name: '@scope/pub' }),
    )
    assert.equal(detectPublishEcosystems(privateRoot).npm, true)
  } finally {
    rmSync(privateRoot, { recursive: true, force: true })
  }

  const cargoRoot = fixture({ name: 'cargo-pkg', private: true })
  try {
    writeFileSync(
      join(cargoRoot, 'Cargo.toml'),
      '[package]\nname = "demo"\nversion = "0.1.0"\n',
    )
    assert.deepEqual(detectPublishEcosystems(cargoRoot), {
      npm: false,
      cargo: true,
      brew: false,
    })
    writeFileSync(
      join(cargoRoot, 'Cargo.toml'),
      '[package]\nname = "demo"\nversion = "0.1.0"\npublish = false\n',
    )
    assert.equal(detectPublishEcosystems(cargoRoot).cargo, false)
  } finally {
    rmSync(cargoRoot, { recursive: true, force: true })
  }

  const brewRoot = fixture({ name: 'brew-pkg', private: true })
  try {
    mkdirSync(join(brewRoot, 'Formula'))
    assert.equal(detectPublishEcosystems(brewRoot).brew, true)
  } finally {
    rmSync(brewRoot, { recursive: true, force: true })
  }
})

test('repositoryScripts and plan gate publish:npm, publish:cargo, and publish:brew by ecosystem', () => {
  const npmOnly = fixture({ name: 'npm-only' })
  try {
    const manifest = JSON.parse(
      repositoryScripts(npmOnly, ['workflow/publish-npm'])[0]!.after,
    )
    assert.equal(
      manifest.scripts['publish:npm'],
      'node .pulk/scripts/publish/npm.mts',
    )
    assert.equal(manifest.scripts['publish:cargo'], undefined)
    assert.equal(manifest.scripts['publish:brew'], undefined)
    assert.throws(
      () => plan(npmOnly, ['workflow/publish-cargo']),
      /requires a publishable Cargo\.toml/,
    )
  } finally {
    rmSync(npmOnly, { recursive: true, force: true })
  }

  const privateCargo = fixture({ name: 'cargo-repo', private: true })
  try {
    writeFileSync(
      join(privateCargo, 'Cargo.toml'),
      '[package]\nname = "demo"\nversion = "0.1.0"\n',
    )
    assert.throws(
      () => plan(privateCargo, ['workflow/publish-npm']),
      /requires at least one publishable package\.json/,
    )
    const manifest = JSON.parse(
      repositoryScripts(privateCargo, ['workflow/publish-cargo'])[0]!.after,
    )
    assert.equal(
      manifest.scripts['publish:cargo'],
      'node .pulk/scripts/publish/cargo.mts',
    )
    assert.equal(manifest.scripts['publish:npm'], undefined)
  } finally {
    rmSync(privateCargo, { recursive: true, force: true })
  }

  const brewRepo = fixture({ name: 'brew-repo', private: true })
  try {
    const manifest = JSON.parse(
      repositoryScripts(brewRepo, ['workflow/publish-brew'])[0]!.after,
    )
    assert.equal(
      manifest.scripts['publish:brew'],
      'node .pulk/scripts/publish/brew.mts',
    )
    assert.equal(
      manifest.scripts['publish:brew:setup'],
      'node .pulk/scripts/publish/setup-brew.mts',
    )
  } finally {
    rmSync(brewRepo, { recursive: true, force: true })
  }
})

test('detectPublishEcosystems reads declared channels and tolerates missing or broken manifests', () => {
  const declaredRoot = fixture({ name: 'declared-repo', private: true })
  try {
    mkdirSync(join(declaredRoot, '.config/repo'), { recursive: true })
    writeFileSync(
      join(declaredRoot, '.config/repo/pulk.json'),
      JSON.stringify({
        build: { from: 'npm-registry' },
        secondaries: [{ from: 'cargo-registry' }, { from: 'brew' }],
      }),
    )
    assert.deepEqual(detectPublishEcosystems(declaredRoot), {
      npm: true,
      cargo: true,
      brew: true,
    })

    writeFileSync(join(declaredRoot, '.config/repo/pulk.json'), '{')
    mkdirSync(join(declaredRoot, 'packages/empty'), { recursive: true })
    mkdirSync(join(declaredRoot, 'packages/broken'), { recursive: true })
    writeFileSync(join(declaredRoot, 'packages/broken/package.json'), '{')
    mkdirSync(join(declaredRoot, 'crates/broken/Cargo.toml'), {
      recursive: true,
    })
    assert.deepEqual(detectPublishEcosystems(declaredRoot), {
      npm: false,
      cargo: false,
      brew: false,
    })
  } finally {
    rmSync(declaredRoot, { recursive: true, force: true })
  }
})

test('plan preserves lock-synced repo customizations when upstream is unchanged and flags 3-way conflicts when upstream changes', () => {
  const root = fixture({ name: 'customized-adopter' })
  try {
    apply(plan(root, ['settings/editorconfig', 'utility/sha256']))
    const editorconfigPath = join(root, '.editorconfig')
    const sha256UtilPath = join(root, '.pulk/scripts/lib/sha256.mts')
    const lockPath = join(root, '.pulk/snippets.lock.json')

    // 1. Simulate a repo-customized .editorconfig whose custom hash was synced
    // into lock.files while lock.sources still records the upstream catalog hash.
    const customEditorconfig = 'root = true\n# repo-specific customization\n'
    chmodSync(editorconfigPath, 0o644)
    writeFileSync(editorconfigPath, customEditorconfig)

    // 2. Simulate an outdated upstream render on .pulk/scripts/lib/sha256.mts
    // (disk == lock.files == lock.sources != current upstream).
    const staleUpstream = '// previous upstream version\n'
    const staleSha = sha256(staleUpstream)
    chmodSync(sha256UtilPath, 0o644)
    writeFileSync(sha256UtilPath, staleUpstream)
    chmodSync(sha256UtilPath, 0o444)

    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    lock.files['.editorconfig'] = { sha256: sha256(customEditorconfig) }
    lock.files['.pulk/scripts/lib/sha256.mts'] = { sha256: staleSha }
    lock.sources['utility/sha256']['packages/pasta/src/sha256.mts'] = staleSha
    // Also exercise dist-style schema key fallback ('config.schema.json').
    const schemaHash =
      lock.sources['pulk-config-schema']['src/pulk/config.schema.json']
    lock.sources['pulk-config-schema'] = { 'config.schema.json': schemaHash }
    chmodSync(lockPath, 0o644)
    writeFileSync(lockPath, JSON.stringify(lock, null, 2) + '\n')
    chmodSync(lockPath, 0o444)

    // Re-planning + adding a new snippet updates stale utility/sha256 and creates
    // utility/read-json WITHOUT clobbering customized .editorconfig or its mode.
    const preview = plan(root, ['utility/read-json'])
    const editorChange = preview.changes.find(c => c.file === '.editorconfig')
    const shaChange = preview.changes.find(
      c => c.file === '.pulk/scripts/lib/sha256.mts',
    )
    assert.equal(editorChange?.status, 'unchanged')
    assert.equal(shaChange?.status, 'update')

    apply(preview)
    assert.equal(readFileSync(editorconfigPath, 'utf8'), customEditorconfig)
    assert.notEqual(statSync(editorconfigPath).mode & 0o200, 0)
    assert.notEqual(readFileSync(sha256UtilPath, 'utf8'), staleUpstream)
    const updatedLock = JSON.parse(readFileSync(lockPath, 'utf8'))
    assert.equal(
      updatedLock.files['.editorconfig'].sha256,
      sha256(customEditorconfig),
    )

    // 3. When upstream ALSO moved away from lock.sources while the consumer has
    // a lock-synced customization (priorFileSha !== priorSourceSha !== afterSha),
    // plan() reports a 3-way conflict instead of silently clobbering.
    updatedLock.sources['settings/editorconfig'][
      'packages/lint/settings/editorconfig'
    ] = '0'.repeat(64)
    updatedLock.sources['utility/read-json'] = {}
    chmodSync(lockPath, 0o644)
    writeFileSync(lockPath, JSON.stringify(updatedLock, null, 2) + '\n')
    chmodSync(lockPath, 0o444)

    const threeWay = plan(root)
    assert.equal(
      threeWay.changes.find(c => c.file === '.editorconfig')?.status,
      'conflict',
    )
    assert.throws(() => apply(threeWay), /conflict/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

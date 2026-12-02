import assert from 'node:assert/strict'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import {
  FONT_CONSTANTS_DATA_REL,
  FONT_CONSTANTS_OUT_REL,
  FONT_CONSTANTS_RUST_OUT_REL,
  renderFontConstantsModule,
  renderRustFontConstantsModule,
  runFontConstantsCliIfMain,
  runFontConstantsGen,
  verifyRustFontConstantsParity,
  type FontConstantsSpec,
} from '../../../scripts/gen/font-constants.mts'

test('font-constants generator renders TypeScript + Rust modules, verifies live Pulk repo parity, and catches drift across CLI modes', () => {
  const repoRoot = process.cwd()
  assert.equal(runFontConstantsGen(['--check'], repoRoot), 0)

  const spec = JSON.parse(
    readFileSync(path.join(repoRoot, FONT_CONSTANTS_DATA_REL), 'utf8'),
  ) as FontConstantsSpec
  assert.deepEqual(verifyRustFontConstantsParity(repoRoot, spec), [])
  const renderedTs = renderFontConstantsModule(spec)
  assert.ok(renderedTs.includes('export const MAX_INPUT_BYTES = 33_554_432'))
  assert.ok(renderedTs.includes('FONT_MAGIC_U32_SET'))

  const renderedRust = renderRustFontConstantsModule(spec)
  assert.ok(
    renderedRust.includes('pub const MAX_INPUT_BYTES: usize = 33_554_432;'),
  )
  assert.ok(
    renderedRust.includes(
      'pub const EXPANSION_RATIO_MIN_BYTES: usize = 1_048_576;',
    ),
  )
  assert.ok(
    renderedRust.includes('pub const MAX_EXPANSION_RATIO: f64 = 100.0;'),
  )
  assert.ok(renderedRust.includes('pub const fn is_all_required_feature'))
  assert.ok(renderedRust.includes('pub const WOFF2_KNOWN_TAGS: &[[u8; 4]]'))
  assert.ok(renderedRust.includes('pub const fn is_font_magic_u32'))

  const tmp = mkdtempSync(path.join(tmpdir(), 'pulk-font-consts-'))
  try {
    const miniSpec: FontConstantsSpec = {
      schemaVersion: 1,
      numbers: {
        MAX_INPUT_BYTES: 33_554_432,
        MAX_EXPANSION_RATIO: 100,
        GSUB_REVIEW_RATIO_THRESHOLD: 0.25,
        NEGATIVE_SENTINEL: -20_000,
      },
      sets: { CORE_REQUIRED_FEATURES: ['ccmp', 'locl'] },
      lists: {
        SAFE_XML_NS_URLS: ['http://www.w3.org/2000/svg'],
        WOFF2_KNOWN_TAGS: ['cmap', 'head'],
        FONT_MAGIC_TAGS: ['OTTO'],
      },
    }
    mkdirSync(path.join(tmp, 'data/font'), { recursive: true })
    writeFileSync(
      path.join(tmp, FONT_CONSTANTS_DATA_REL),
      `${JSON.stringify(miniSpec, null, 2)}\n`,
    )

    // Missing TS generated file => --check fails first, then TS-only generate + --check pass
    assert.equal(runFontConstantsGen(['--check'], tmp), 1)
    assert.equal(runFontConstantsGen([], tmp), 0)
    assert.equal(runFontConstantsGen(['--check'], tmp), 0)
    assert.deepEqual(verifyRustFontConstantsParity(tmp, miniSpec), [])

    // Add Rust directory with drift => human and JSON --check and generate fail (exit 1)
    mkdirSync(path.join(tmp, 'packages/guard/src/font_inspector'), {
      recursive: true,
    })
    writeFileSync(
      path.join(tmp, 'packages/guard/src/font_inspector/container.rs'),
      'pub const MAX_INPUT_BYTES: usize = 16 * 1024 * 1024;\n',
    )
    assert.equal(runFontConstantsGen(['--check'], tmp), 1)
    assert.equal(runFontConstantsGen(['--check', '--json'], tmp), 1)
    assert.equal(runFontConstantsGen([], tmp), 1)

    // Remove hand-authored Rust drift, regenerate both TS and Rust outputs, verify --check
    rmSync(path.join(tmp, 'packages/guard/src/font_inspector/container.rs'))
    assert.equal(runFontConstantsGen(['--json'], tmp), 0)
    assert.ok(
      readFileSync(path.join(tmp, FONT_CONSTANTS_OUT_REL), 'utf8').includes(
        'NEGATIVE_SENTINEL = -20_000',
      ),
    )
    assert.ok(
      readFileSync(
        path.join(tmp, FONT_CONSTANTS_RUST_OUT_REL),
        'utf8',
      ).includes('pub const MAX_INPUT_BYTES: usize = 33_554_432;'),
    )
    assert.equal(runFontConstantsGen(['--check', '--json'], tmp), 0)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }

  // Exercise CLI entrypoint guard helper
  assert.equal(
    runFontConstantsCliIfMain('file:///nonexistent/other.mts'),
    false,
  )
  const scriptPath = path.resolve(repoRoot, 'scripts/gen/font-constants.mts')
  const prevArgv1 = process.argv[1]
  const prevExitCode = process.exitCode
  try {
    process.argv[1] = scriptPath
    assert.equal(
      runFontConstantsCliIfMain(pathToFileURL(scriptPath).href, [
        '--describe',
        '--json',
      ]),
      true,
    )
  } finally {
    process.argv[1] = prevArgv1!
    process.exitCode = prevExitCode
  }
})

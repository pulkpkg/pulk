import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib'

import {
  SMARTFONT_DETECTOR_CODES,
  loadSmartfontCatalog,
  runSmartfontCatalogCli,
  validateSmartfontCatalog,
} from '../../../../packages/check/font/catalog.mts'
import {
  DEFAULT_FONT_ALLOWLIST_REL,
  enforceFonts,
  extractInlineDataFonts,
  runFontEnforceCli,
} from '../../../../packages/check/font/enforce.mts'
import {
  inspectFontBytes,
  inspectFontFile,
  sha256Hex,
} from '../../../../packages/check/font/inspect.mts'

function u16(v: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeUInt16BE(v, 0)
  return b
}

function u32(v: number): Buffer {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(v >>> 0, 0)
  return b
}

function buildSfnt(
  flavor: Buffer,
  tables: ReadonlyArray<readonly [string, Buffer]>,
): Buffer {
  const sorted = [...tables].toSorted((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0,
  )
  const header = Buffer.concat([
    flavor,
    u16(sorted.length),
    u16(0),
    u16(0),
    u16(0),
  ])
  let offset = 12 + sorted.length * 16
  const dirParts: Buffer[] = []
  const bodyParts: Buffer[] = []
  for (const [tag, data] of sorted) {
    dirParts.push(
      Buffer.concat([
        Buffer.from(tag, 'ascii'),
        u32(0),
        u32(offset),
        u32(data.length),
      ]),
    )
    const padLen = (4 - (data.length % 4)) % 4
    const padded =
      padLen === 0 ? data : Buffer.concat([data, Buffer.alloc(padLen)])
    offset += padded.length
    bodyParts.push(padded)
  }
  return Buffer.concat([header, ...dirParts, ...bodyParts])
}

function buildMaxp(numGlyphs: number): Buffer {
  return Buffer.concat([u32(0x00_01_00_00), u16(numGlyphs)])
}

function buildCmapFormat12(
  startChar: number,
  endChar: number,
  startGlyph: number,
): Buffer {
  return Buffer.concat([
    u16(0),
    u16(1),
    u16(3),
    u16(10),
    u32(12),
    u16(12),
    u16(0),
    u32(28),
    u32(0),
    u32(1),
    u32(startChar),
    u32(endChar),
    u32(startGlyph),
  ])
}

function buildSvgTable(doc: Buffer): Buffer {
  return Buffer.concat([
    u16(0),
    u32(10),
    u32(0),
    u16(1),
    u16(1),
    u16(1),
    u32(14),
    u32(doc.length),
    doc,
  ])
}

function buildWoff1(tables: ReadonlyArray<readonly [string, Buffer]>): Buffer {
  const entries = tables.map(([tag, data]) => {
    const comp = deflateSync(data)
    const stored = comp.length < data.length ? comp : data
    return { tag, stored, origLen: data.length }
  })
  const dirEnd = 44 + entries.length * 20
  let totalSfntSize = 12 + entries.length * 16
  const dirParts: Buffer[] = []
  const bodyParts: Buffer[] = []
  let bodyLen = 0
  for (const e of entries) {
    totalSfntSize += Math.ceil(e.origLen / 4) * 4
    dirParts.push(
      Buffer.concat([
        Buffer.from(e.tag, 'ascii'),
        u32(dirEnd + bodyLen),
        u32(e.stored.length),
        u32(e.origLen),
        u32(0),
      ]),
    )
    const padLen = (4 - (e.stored.length % 4)) % 4
    const padded =
      padLen === 0 ? e.stored : Buffer.concat([e.stored, Buffer.alloc(padLen)])
    bodyParts.push(padded)
    bodyLen += padded.length
  }
  const header = Buffer.concat([
    Buffer.from('wOFF', 'ascii'),
    Buffer.from([0, 1, 0, 0]),
    u32(dirEnd + bodyLen),
    u16(entries.length),
    u16(0),
    u32(totalSfntSize),
    u16(1),
    u16(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
  ])
  return Buffer.concat([header, ...dirParts, ...bodyParts])
}

function encodeUIntBase128(value: number): Buffer {
  const bytes: number[] = [value & 0x7f]
  let v = value >>> 7
  while (v > 0) {
    bytes.push((v & 0x7f) | 0x80)
    v >>>= 7
  }
  bytes.reverse()
  return Buffer.from(bytes)
}

function buildWoff2(tables: ReadonlyArray<readonly [string, Buffer]>): Buffer {
  const dirParts: Buffer[] = []
  const rawParts: Buffer[] = []
  let totalSfntSize = 12 + tables.length * 16
  for (const [tag, data] of tables) {
    dirParts.push(
      Buffer.from([63]),
      Buffer.from(tag, 'ascii'),
      encodeUIntBase128(data.length),
    )
    rawParts.push(data)
    totalSfntSize += Math.ceil(data.length / 4) * 4
  }
  const dir = Buffer.concat(dirParts)
  const comp = brotliCompressSync(Buffer.concat(rawParts))
  const header = Buffer.concat([
    Buffer.from('wOF2', 'ascii'),
    Buffer.from([0, 1, 0, 0]),
    u32(48 + dir.length + comp.length),
    u16(tables.length),
    u16(0),
    u32(totalSfntSize),
    u32(comp.length),
    u16(1),
    u16(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
  ])
  return Buffer.concat([header, dir, comp])
}

function buildGsubExt7(
  featureTag: string,
  innerTypes: readonly number[],
  ruleCount: number,
): Buffer {
  const featureTableLen = 2 + 6 + 4 + innerTypes.length * 2
  const lookupListOff = 12 + featureTableLen
  const parts: Buffer[] = [
    u16(1),
    u16(0),
    u16(10),
    u16(12),
    u16(lookupListOff),
    u16(0),
    u16(1),
    Buffer.from(featureTag, 'ascii'),
    u16(8),
    u16(0),
    u16(innerTypes.length),
    ...innerTypes.map((_, idx) => u16(idx)),
  ]
  const lookupBlocks: Buffer[] = []
  const offsets: number[] = []
  let cursor = 2 + innerTypes.length * 2
  for (const innerType of innerTypes) {
    offsets.push(cursor)
    let inner: Buffer
    if (innerType === 2) {
      inner = Buffer.concat([u16(1), u16(0), u16(ruleCount)])
    } else if (innerType === 5 || innerType === 6) {
      inner = Buffer.concat([u16(1), u16(0), u16(1), u16(8), u16(ruleCount)])
    } else if (innerType === 8) {
      inner = Buffer.concat([u16(1), u16(0), u16(0), u16(0), u16(ruleCount)])
    } else {
      inner = Buffer.concat([u16(1), u16(0)])
    }
    const block = Buffer.concat([
      u16(7),
      u16(0),
      u16(1),
      u16(8),
      u16(1),
      u16(innerType),
      u32(8),
      inner,
    ])
    lookupBlocks.push(block)
    cursor += block.length
  }
  parts.push(
    u16(innerTypes.length),
    ...offsets.map(o => u16(o)),
    ...lookupBlocks,
  )
  return Buffer.concat(parts)
}

test('inspectFontBytes handles benign SFNT/WOFF1/WOFF2 and blocks Wasm + active SVG', () => {
  const maxp = buildMaxp(100)
  const cmap = buildCmapFormat12(0x41, 0x9a, 1)
  const head = Buffer.alloc(54)
  const baseTables: ReadonlyArray<readonly [string, Buffer]> = [
    ['cmap', cmap],
    ['head', head],
    ['maxp', maxp],
  ]

  for (const [bytes, expected] of [
    [buildSfnt(Buffer.from([0, 1, 0, 0]), baseTables), 'sfnt_true_type'],
    [buildSfnt(Buffer.from('OTTO', 'ascii'), baseTables), 'sfnt_open_type_cff'],
    [buildWoff1(baseTables), 'woff1'],
    [buildWoff2(baseTables), 'woff2'],
  ] as const) {
    const res = inspectFontBytes(bytes)
    assert.equal(res.ok, true)
    if (!res.ok) {
      continue
    }
    assert.equal(res.report.container, expected)
    assert.equal(res.report.verdict, 'allow')
    assert.equal(res.report.findings.length, 0)
  }

  // Wasm table in WOFF2
  const wasmWoff2 = buildWoff2([
    ...baseTables,
    ['Wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])],
  ])
  const wasmRes = inspectFontBytes(wasmWoff2)
  assert.equal(wasmRes.ok, true)
  if (wasmRes.ok) {
    assert.equal(wasmRes.report.verdict, 'block')
    assert.equal(wasmRes.report.hasWasmTable, true)
  }

  // Static SVG allowed; gzipped SVG <script> and external ref blocked
  const benignSvg = buildSfnt(Buffer.from([0, 1, 0, 0]), [
    ...baseTables,
    [
      'SVG ',
      buildSvgTable(
        Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0h5v5z"/></svg>',
        ),
      ),
    ],
  ])
  const benignSvgRes = inspectFontBytes(benignSvg)
  assert.equal(benignSvgRes.ok, true)
  if (benignSvgRes.ok) {
    assert.equal(benignSvgRes.report.verdict, 'allow')
  }

  const gzScriptSvg = buildSfnt(Buffer.from([0, 1, 0, 0]), [
    ...baseTables,
    [
      'SVG ',
      buildSvgTable(
        gzipSync(
          Buffer.from(
            '<svg onload="x()"><foreignObject/><a href="javascript:1"/><image href="https://evil.example/a"/><script>1</script></svg>',
          ),
        ),
      ),
    ],
  ])
  const svgRes = inspectFontBytes(gzScriptSvg)
  assert.equal(svgRes.ok, true)
  if (svgRes.ok) {
    assert.equal(svgRes.report.verdict, 'block')
    assert.equal(svgRes.report.svg.hasScript, true)
    assert.equal(svgRes.report.svg.hasEventHandler, true)
    assert.equal(svgRes.report.svg.hasForeignObject, true)
    assert.equal(svgRes.report.svg.hasJavascriptUri, true)
    assert.equal(svgRes.report.svg.hasExternalRef, true)
  }

  // Decompression bomb header
  const bomb = Buffer.alloc(64)
  bomb.write('wOFF', 0, 'ascii')
  bomb.writeUInt16BE(1, 12)
  bomb.writeUInt32BE(100 * 1024 * 1024, 16)
  const bombRes = inspectFontBytes(bomb)
  assert.equal(bombRes.ok, true)
  if (bombRes.ok) {
    assert.equal(bombRes.report.verdict, 'block')
    assert.ok(
      bombRes.report.findings.some(f => f.code === 'decompression_bomb'),
    )
  }
})

test('inspectFontBytes unwraps GSUB LookupType 7 and flags active shaping + COLR highlighter', () => {
  const maxp = buildMaxp(400)
  const cmap = buildCmapFormat12(0x20, 0x7e, 1)
  const pad = Buffer.alloc(4096)
  const gsub = buildGsubExt7('ccmp', [2, 5, 6, 8], 10)
  const sfnt = buildSfnt(Buffer.from([0, 1, 0, 0]), [
    ['GSUB', gsub],
    ['cmap', cmap],
    ['glyf', pad],
    ['maxp', maxp],
  ])
  const res = inspectFontBytes(sfnt)
  assert.equal(res.ok, true)
  if (!res.ok) {
    return
  }
  assert.equal(res.report.verdict, 'review')
  assert.equal(res.report.gsub.extensionWrapperCount, 4)
  assert.equal(res.report.gsub.hasMultipleSubst, true)
  assert.equal(res.report.gsub.hasContextSubst, true)
  assert.equal(res.report.gsub.hasChainContextSubst, true)
  assert.equal(res.report.gsub.hasReverseChainSubst, true)
  assert.deepEqual(res.report.gsub.requiredActiveLookupFeatures, ['ccmp'])

  const colrFont = buildSfnt(Buffer.from([0, 1, 0, 0]), [
    ['COLR', Buffer.from([0, 1, 0, 0, 0, 0, 0, 0])],
    ['CPAL', Buffer.from([0, 0, 0, 8, 0, 1, 0, 8])],
    ['GSUB', buildGsubExt7('calt', [6], 4)],
    ['cmap', cmap],
    ['glyf', pad],
    ['maxp', maxp],
  ])
  const colrRes = inspectFontBytes(colrFont)
  assert.equal(colrRes.ok, true)
  if (colrRes.ok) {
    assert.equal(colrRes.report.verdict, 'review')
    assert.deepEqual(colrRes.report.gsub.optionalActiveLookupFeatures, ['calt'])
    assert.ok(
      colrRes.report.findings.some(
        f => f.code === 'colr_active_shaping_unmapped_glyphs',
      ),
    )
  }
})

test('enforceFonts validates SHA-256 allowlist, tamper detection, and inline CSS @font-face data URIs', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-font-enforce-'))
  try {
    mkdirSync(path.join(root, '.config'), { recursive: true })
    mkdirSync(path.join(root, 'assets'), { recursive: true })
    mkdirSync(path.join(root, 'styles'), { recursive: true })

    const maxp = buildMaxp(400)
    const cmap = buildCmapFormat12(0x20, 0x7e, 1)
    const pad = Buffer.alloc(4096)
    const activeFont = buildSfnt(Buffer.from([0, 1, 0, 0]), [
      ['GSUB', buildGsubExt7('ccmp', [6], 20)],
      ['cmap', cmap],
      ['glyf', pad],
      ['maxp', maxp],
    ])
    const activeHash = sha256Hex(activeFont)
    writeFileSync(path.join(root, 'assets/masked.ttf'), activeFont)

    // Without allowlist -> fails loud
    const unapproved = enforceFonts({ rootDir: root })
    assert.equal(unapproved.ok, false)
    assert.ok(
      unapproved.violations.some(v => v.rule === 'font-unapproved-smartfont'),
    )

    // With matching SHA-256 allowlist -> passes
    writeFileSync(
      path.join(root, DEFAULT_FONT_ALLOWLIST_REL),
      JSON.stringify({
        schemaVersion: 1,
        allowlist: [
          {
            path: 'assets/masked.ttf',
            sha256: activeHash,
            reason: 'Intentional test masking font',
          },
        ],
      }),
    )
    const approved = enforceFonts({ rootDir: root })
    assert.equal(approved.ok, true)
    assert.equal(approved.audited[0]?.allowlisted, true)

    // Tampered allowlisted font -> fails loud with hash mismatch
    writeFileSync(
      path.join(root, 'assets/masked.ttf'),
      Buffer.concat([activeFont, Buffer.from([0, 0, 0, 0])]),
    )
    const tampered = enforceFonts({ rootDir: root })
    assert.equal(tampered.ok, false)
    assert.ok(
      tampered.violations.some(v => v.rule === 'font-allowlist-hash-mismatch'),
    )

    // Restore pinned font and add inline CSS @font-face with Wasm font -> fails loud
    writeFileSync(path.join(root, 'assets/masked.ttf'), activeFont)
    const wasmFont = buildSfnt(Buffer.from([0, 1, 0, 0]), [
      ['Wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])],
      ['cmap', cmap],
      ['maxp', maxp],
    ])
    const css = `@font-face {\n  font-family: "Sneaky";\n  src: url("data:font/ttf;base64,${wasmFont.toString('base64')}");\n}\n`
    assert.equal(extractInlineDataFonts(css).length, 1)
    writeFileSync(path.join(root, 'styles/site.css'), css)

    const inlineBlocked = enforceFonts({ rootDir: root })
    assert.equal(inlineBlocked.ok, false)
    assert.equal(inlineBlocked.scannedInlineFonts, 1)
    assert.ok(
      inlineBlocked.violations.some(
        v => v.rule === 'font-inline-data-uri-blocked' && v.line === 3,
      ),
    )

    // Even if a Wasm font is placed in allowlist, hard-block cannot be bypassed
    rmSync(path.join(root, 'styles/site.css'))
    writeFileSync(path.join(root, 'assets/evil.ttf'), wasmFont)
    writeFileSync(
      path.join(root, DEFAULT_FONT_ALLOWLIST_REL),
      JSON.stringify({
        schemaVersion: 1,
        allowlist: [
          {
            path: 'assets/masked.ttf',
            sha256: activeHash,
            reason: 'Intentional test masking font',
          },
          {
            path: 'assets/evil.ttf',
            sha256: sha256Hex(wasmFont),
            reason: 'Attempted bypass',
          },
        ],
      }),
    )
    const unbypassable = enforceFonts({ rootDir: root })
    assert.equal(unbypassable.ok, false)
    assert.ok(
      unbypassable.violations.some(v => v.rule === 'font-executable-table'),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('live Pulk repo passes font enforcement and CLI metadata works', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..')
  const maskedPath = path.join(
    repoRoot,
    'assets/fonts/pulk-mono-masked/PulkMonoMasked[wght].ttf',
  )
  const res = inspectFontFile(maskedPath)
  assert.equal(res.ok, true)
  if (res.ok) {
    assert.equal(
      res.report.sha256,
      'dd892f371761449a471e46c6c4b356579218e0c666bd523a489aac2fcb5e8caf',
    )
    assert.equal(res.report.isSmartfont, true)
    assert.equal(res.report.verdict, 'review')
    assert.equal(res.report.gsub.hasChainContextSubst, true)
    assert.ok(res.report.gsub.requiredActiveLookupFeatures.includes('ccmp'))
  }

  const summary = enforceFonts({ rootDir: repoRoot })
  assert.equal(summary.ok, true, JSON.stringify(summary.violations))
  assert.ok(summary.scannedFontFiles >= 2)
  assert.equal(runFontEnforceCli(['--json'], repoRoot), 0)

  const describe = spawnSync(
    process.execPath,
    [
      path.join(repoRoot, 'packages/check/font/enforce.mts'),
      '--describe',
      '--json',
    ],
    { encoding: 'utf8' },
  )
  assert.equal(describe.status, 0)
  const meta = JSON.parse(describe.stdout) as {
    describe?: string
    json?: string
  }
  assert.equal(meta.json, 'native')
  assert.ok(typeof meta.describe === 'string' && meta.describe.length > 0)

  // CLI rejects unknown flags and missing flag arguments
  assert.equal(runFontEnforceCli(['--bogus'], repoRoot), 1)
  assert.equal(runFontEnforceCli(['--root'], repoRoot), 1)
  assert.equal(runFontEnforceCli(['--allowlist'], repoRoot), 1)
})

test('Node parser matches Rust on WOFF2 known tags 47/53/58/62, obfuscated SVG, SVG gzip bomb, and ScriptList requiredFeatureIndex', () => {
  const maxp = buildMaxp(100)
  const cmap = buildCmapFormat12(0x41, 0x5a, 1)

  // 1) WOFF2 known tag indices: 0=cmap, 4=maxp, 47=fvar, 53=morx, 58=Silf, 62=Sill
  const morx = Buffer.alloc(16)
  morx.writeUInt32BE(2, 4)
  const silf = Buffer.alloc(16)
  silf.writeUInt16BE(3, 0)
  silf.writeUInt16BE(4, 8)
  const fvar = Buffer.alloc(16)
  const sill = Buffer.alloc(8)
  const knownEntries: ReadonlyArray<readonly [number, Buffer]> = [
    [0, cmap],
    [4, maxp],
    [47, fvar],
    [53, morx],
    [58, silf],
    [62, sill],
  ]
  const dirParts: Buffer[] = []
  const rawParts: Buffer[] = []
  let totalSfntSize = 12 + knownEntries.length * 16
  for (const [idx, data] of knownEntries) {
    dirParts.push(Buffer.from([idx]), encodeUIntBase128(data.length))
    rawParts.push(data)
    totalSfntSize += Math.ceil(data.length / 4) * 4
  }
  const dir = Buffer.concat(dirParts)
  const comp = brotliCompressSync(Buffer.concat(rawParts))
  const woff2 = Buffer.concat([
    Buffer.from('wOF2', 'ascii'),
    Buffer.from([0, 1, 0, 0]),
    u32(48 + dir.length + comp.length),
    u16(knownEntries.length),
    u16(0),
    u32(totalSfntSize),
    u32(comp.length),
    u16(1),
    u16(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    dir,
    comp,
  ])
  const woff2Res = inspectFontBytes(woff2)
  assert.equal(woff2Res.ok, true)
  if (woff2Res.ok) {
    assert.ok(woff2Res.report.tables.includes('fvar'))
    assert.ok(woff2Res.report.tables.includes('morx'))
    assert.ok(woff2Res.report.tables.includes('Silf'))
    assert.ok(woff2Res.report.tables.includes('Sill'))
    assert.equal(woff2Res.report.stateMachines.hasMorx, true)
    assert.equal(woff2Res.report.stateMachines.morxChains, 2)
    assert.equal(woff2Res.report.stateMachines.hasSilf, true)
    assert.equal(woff2Res.report.stateMachines.silfSubtables, 4)
  }

  // 2) Obfuscated SVG payloads + UTF-16LE + >4 MiB gzipped SVG bomb
  const utf16Script = Buffer.concat([
    Buffer.from([0xff, 0xfe]),
    Buffer.from('<svg><script>alert(1)</script></svg>', 'utf16le'),
  ])
  const svgVectors: ReadonlyArray<readonly [Buffer, string]> = [
    [
      Buffer.from('<svg><a href="&#x6a;avascript:alert(1)"/></svg>'),
      'svg_javascript_uri',
    ],
    [
      Buffer.from('<svg><a href="java&#x09;script:alert(1)"/></svg>'),
      'svg_javascript_uri',
    ],
    [
      Buffer.from('<svg><image href="&#104;ttps://evil.example/b.png"/></svg>'),
      'svg_external_ref',
    ],
    [
      Buffer.from(
        '<svg xmlns:s="http://www.w3.org/2000/svg"><s:script>1</s:script></svg>',
      ),
      'svg_script',
    ],
    [
      Buffer.from(
        '<svg xmlns:x="http://www.w3.org/2000/svg"><x:foreignObject/></svg>',
      ),
      'svg_foreign_object',
    ],
    [Buffer.from('<svg id="1"onload="alert(1)"/>'), 'svg_event_handler'],
    [
      Buffer.from(
        '<svg><style>@import "https://evil.example/a.css";</style></svg>',
      ),
      'svg_external_ref',
    ],
    [
      Buffer.from('<!DOCTYPE svg SYSTEM "https://evil.example/x.dtd"><svg/>'),
      'svg_external_ref',
    ],
    [utf16Script, 'svg_script'],
  ]
  for (const [doc, expectedCode] of svgVectors) {
    const sfnt = buildSfnt(Buffer.from([0, 1, 0, 0]), [
      ['SVG ', buildSvgTable(doc)],
      ['cmap', cmap],
      ['maxp', maxp],
    ])
    const res = inspectFontBytes(sfnt)
    assert.equal(res.ok, true)
    if (res.ok) {
      assert.equal(
        res.report.verdict,
        'block',
        `expected block for ${expectedCode}`,
      )
      assert.ok(
        res.report.findings.some(f => f.code === expectedCode),
        `expected ${expectedCode}`,
      )
    }
  }

  const bigSvg = Buffer.concat([
    Buffer.from('<svg>'),
    Buffer.alloc(4 * 1024 * 1024 + 16, 0x20),
    Buffer.from('<script>alert(1)</script></svg>'),
  ])
  const bombSfnt = buildSfnt(Buffer.from([0, 1, 0, 0]), [
    ['SVG ', buildSvgTable(gzipSync(bigSvg))],
    ['cmap', cmap],
    ['maxp', maxp],
  ])
  const bombRes = inspectFontBytes(bombSfnt)
  assert.equal(bombRes.ok, true)
  if (bombRes.ok) {
    assert.equal(bombRes.report.verdict, 'block')
    assert.ok(
      bombRes.report.findings.some(f => f.code === 'decompression_bomb'),
    )
  }

  // 3) GSUB locl active shaping + ScriptList requiredFeatureIndex
  const pad = Buffer.alloc(4096)
  const loclRes = inspectFontBytes(
    buildSfnt(Buffer.from([0, 1, 0, 0]), [
      ['GSUB', buildGsubExt7('locl', [6], 20)],
      ['cmap', cmap],
      ['glyf', pad],
      ['maxp', maxp],
    ]),
  )
  assert.equal(loclRes.ok, true)
  if (loclRes.ok) {
    assert.equal(loclRes.report.verdict, 'review')
    assert.deepEqual(loclRes.report.gsub.requiredActiveLookupFeatures, ['locl'])
  }

  const reqGsub = Buffer.concat([
    u16(1),
    u16(0),
    u16(10),
    u16(28),
    u16(42),
    // ScriptList at 10 (18 bytes)
    u16(1),
    Buffer.from('DFLT', 'ascii'),
    u16(8),
    u16(4),
    u16(0),
    u16(0),
    u16(0), // requiredFeatureIndex = 0 (`xxxx`)
    u16(0),
    // FeatureList at 28 (14 bytes)
    u16(1),
    Buffer.from('xxxx', 'ascii'),
    u16(8),
    u16(0),
    u16(1),
    u16(0),
    // LookupList at 42
    u16(1),
    u16(4),
    u16(6),
    u16(0),
    u16(1),
    u16(8),
    u16(1),
    u16(0),
    u16(1),
    u16(8),
    u16(20),
  ])
  const reqRes = inspectFontBytes(
    buildSfnt(Buffer.from([0, 1, 0, 0]), [
      ['GSUB', reqGsub],
      ['cmap', cmap],
      ['glyf', pad],
      ['maxp', maxp],
    ]),
  )
  assert.equal(reqRes.ok, true)
  if (reqRes.ok) {
    assert.equal(reqRes.report.verdict, 'review')
    assert.deepEqual(reqRes.report.gsub.requiredActiveLookupFeatures, ['xxxx'])
  }
})

test('enforceFonts catches generic @font-face data URIs, generated CSS, unquoted URIs, and allowlist errors', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'pulk-font-edge-'))
  try {
    mkdirSync(path.join(root, '.config'), { recursive: true })
    mkdirSync(path.join(root, 'styles'), { recursive: true })

    const maxp = buildMaxp(10)
    const cmap = buildCmapFormat12(0x41, 0x48, 1)
    const wasmFont = buildSfnt(Buffer.from([0, 1, 0, 0]), [
      ['Wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])],
      ['cmap', cmap],
      ['maxp', maxp],
    ])
    const b64 = wasmFont.toString('base64')

    // Unquoted data:font/ttf followed by space + CSS text must not eat trailing text
    const unquotedCss = `--font: data:font/ttf;base64,${b64} font-display: swap;\n`
    const unquoted = extractInlineDataFonts(unquotedCss)
    assert.equal(unquoted.length, 1)
    assert.equal(unquoted[0]?.base64, b64)

    // @font-face with application/octet-stream, text/plain, and empty MIME type inside .generated.css
    const sneakyCss = [
      `@font-face { src: url("data:application/octet-stream;base64,${b64}"); }`,
      `@font-face { src: url("data:text/plain;base64,${b64}"); }`,
      `@font-face { src: url(data:;base64,${b64}); }`,
    ].join('\n')
    assert.equal(extractInlineDataFonts(sneakyCss).length, 3)
    writeFileSync(path.join(root, 'styles/theme.generated.css'), sneakyCss)

    const summary = enforceFonts({ rootDir: root })
    assert.equal(summary.ok, false)
    assert.equal(summary.scannedInlineFonts, 3)
    assert.equal(
      summary.violations.filter(v => v.rule === 'font-inline-data-uri-blocked')
        .length,
      3,
    )

    // Explicitly specified missing allowlist fails loud
    rmSync(path.join(root, 'styles/theme.generated.css'))
    const missingAllowlist = enforceFonts({
      rootDir: root,
      allowlistPath: '.config/does-not-exist.json',
    })
    assert.equal(missingAllowlist.ok, false)
    assert.ok(
      missingAllowlist.violations.some(
        v => v.rule === 'font-allowlist-invalid',
      ),
    )

    // Duplicate allowlist path fails loud
    writeFileSync(
      path.join(root, '.config/dup.json'),
      JSON.stringify({
        schemaVersion: 1,
        allowlist: [
          {
            path: 'assets/a.ttf',
            sha256: 'a'.repeat(64),
            reason: 'first',
          },
          {
            path: './assets/a.ttf',
            sha256: 'b'.repeat(64),
            reason: 'duplicate',
          },
        ],
      }),
    )
    const dupAllowlist = enforceFonts({
      rootDir: root,
      allowlistPath: '.config/dup.json',
    })
    assert.equal(dupAllowlist.ok, false)
    assert.ok(
      dupAllowlist.violations.some(v => v.rule === 'font-allowlist-invalid'),
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function buildFvar(axes: readonly string[]): Buffer {
  const parts: Buffer[] = [
    u16(1),
    u16(0),
    u16(16),
    u16(2),
    u16(axes.length),
    u16(20),
    u16(0),
    u16(0),
  ]
  for (const tag of axes) {
    parts.push(Buffer.from(tag, 'ascii'), Buffer.alloc(16))
  }
  return Buffer.concat(parts)
}

function buildGsubWithScriptsAndSubtable(
  scripts: readonly string[],
  featureTag: string,
  lookupType: number,
  wrapExt7: boolean,
  subtable: Buffer,
): Buffer {
  const scriptListOff = 10
  const scriptListLen = 2 + scripts.length * 6 + 4
  const featureListOff = scriptListOff + scriptListLen
  const featureListLen = 2 + 6 + 6
  const lookupListOff = featureListOff + featureListLen
  const emptyScriptRel = 2 + scripts.length * 6
  const parts: Buffer[] = [
    u16(1),
    u16(0),
    u16(scriptListOff),
    u16(featureListOff),
    u16(lookupListOff),
    u16(scripts.length),
    ...scripts.flatMap(tag => [Buffer.from(tag, 'ascii'), u16(emptyScriptRel)]),
    u16(0),
    u16(0),
    u16(1),
    Buffer.from(featureTag, 'ascii'),
    u16(8),
    u16(0),
    u16(1),
    u16(0),
    u16(1),
    u16(4),
  ]
  if (wrapExt7) {
    parts.push(u16(7), u16(0), u16(1), u16(8), u16(1), u16(lookupType), u32(8))
  } else {
    parts.push(u16(lookupType), u16(0), u16(1), u16(8))
  }
  parts.push(subtable)
  return Buffer.concat(parts)
}

function buildLigatureSubtable(componentCounts: readonly number[]): Buffer {
  const header = Buffer.concat([u16(1), u16(0), u16(1), u16(8)])
  const ligCount = componentCounts.length
  const ligOffsets: number[] = []
  const ligBlocks: Buffer[] = []
  let cursor = 2 + ligCount * 2
  for (const [idx, compCount] of componentCounts.entries()) {
    ligOffsets.push(cursor)
    const compParts: Buffer[] = [u16(10 + idx), u16(compCount)]
    for (let c = 1; c < compCount; c += 1) {
      compParts.push(u16(c))
    }
    const block = Buffer.concat(compParts)
    ligBlocks.push(block)
    cursor += block.length
  }
  return Buffer.concat([
    header,
    u16(ligCount),
    ...ligOffsets.map(o => u16(o)),
    ...ligBlocks,
  ])
}

function buildMultipleSubstSubtable(
  expansionLengths: readonly number[],
): Buffer {
  const seqCount = expansionLengths.length
  const seqOffsets: number[] = []
  const seqBlocks: Buffer[] = []
  let cursor = 6 + seqCount * 2
  for (const glyphCount of expansionLengths) {
    seqOffsets.push(cursor)
    const parts: Buffer[] = [u16(glyphCount)]
    for (let g = 0; g < glyphCount; g += 1) {
      parts.push(u16(g + 1))
    }
    const block = Buffer.concat(parts)
    seqBlocks.push(block)
    cursor += block.length
  }
  return Buffer.concat([
    u16(1),
    u16(0),
    u16(seqCount),
    ...seqOffsets.map(o => u16(o)),
    ...seqBlocks,
  ])
}

function buildGposWithLookup(
  featureTag: string,
  lookupType: number,
  wrapExt9: boolean,
  ruleCount: number,
): Buffer {
  const parts: Buffer[] = [
    u16(1),
    u16(0),
    u16(10),
    u16(12),
    u16(26),
    u16(0),
    u16(1),
    Buffer.from(featureTag, 'ascii'),
    u16(8),
    u16(0),
    u16(1),
    u16(0),
    u16(1),
    u16(4),
  ]
  if (wrapExt9) {
    parts.push(u16(9), u16(0), u16(1), u16(8), u16(1), u16(lookupType), u32(8))
  } else {
    parts.push(u16(lookupType), u16(0), u16(1), u16(8))
  }
  if (lookupType === 2) {
    parts.push(u16(1), u16(0), u16(0), u16(0), u16(1), u16(12), u16(ruleCount))
  } else if (lookupType === 7 || lookupType === 8) {
    parts.push(u16(1), u16(0), u16(1), u16(8), u16(ruleCount))
  } else {
    parts.push(u16(1), u16(0))
  }
  return Buffer.concat(parts)
}

function buildOverflowLookupTable(lookupCount: number): Buffer {
  const dummyRel = 2 + lookupCount * 2
  const offsets: Buffer[] = []
  for (let i = 0; i < lookupCount; i += 1) {
    offsets.push(u16(dummyRel))
  }
  return Buffer.concat([
    u16(1),
    u16(0),
    u16(10),
    u16(12),
    u16(14),
    u16(0),
    u16(0),
    u16(lookupCount),
    ...offsets,
    u16(1),
    u16(0),
    u16(0),
  ])
}

function buildOverlappingRuleSetBomb(
  lookupType: number,
  lookupCount: number,
  setCount: number,
): Buffer {
  const lookupRel = 2 + lookupCount * 2
  const lookupOffsets: Buffer[] = []
  for (let i = 0; i < lookupCount; i += 1) {
    lookupOffsets.push(u16(lookupRel))
  }
  const ruleSetRel = 6 + setCount * 2
  const setOffsets: Buffer[] = []
  for (let i = 0; i < setCount; i += 1) {
    setOffsets.push(u16(ruleSetRel))
  }
  return Buffer.concat([
    u16(1),
    u16(0),
    u16(10),
    u16(12),
    u16(14),
    u16(0),
    u16(0),
    u16(lookupCount),
    ...lookupOffsets,
    u16(lookupType),
    u16(0),
    u16(1),
    u16(8),
    u16(1),
    u16(0),
    u16(setCount),
    ...setOffsets,
    u16(1),
  ])
}

function buildWoff2Collection(
  tables: ReadonlyArray<readonly [string, Buffer]>,
  faces: ReadonlyArray<readonly number[]>,
): Buffer {
  const dirParts: Buffer[] = []
  const rawParts: Buffer[] = []
  let totalSfntSize = 12 + tables.length * 16
  for (const [tag, data] of tables) {
    dirParts.push(
      Buffer.from([63]),
      Buffer.from(tag, 'ascii'),
      encodeUIntBase128(data.length),
    )
    rawParts.push(data)
    totalSfntSize += Math.ceil(data.length / 4) * 4
  }
  dirParts.push(u32(0x00_01_00_00), Buffer.from([faces.length]))
  for (const idxs of faces) {
    dirParts.push(
      Buffer.from([idxs.length]),
      Buffer.from([0, 1, 0, 0]),
      Buffer.from(idxs),
    )
  }
  const dir = Buffer.concat(dirParts)
  const comp = brotliCompressSync(Buffer.concat(rawParts))
  const header = Buffer.concat([
    Buffer.from('wOF2', 'ascii'),
    Buffer.from('ttcf', 'ascii'),
    u32(48 + dir.length + comp.length),
    u16(tables.length),
    u16(0),
    u32(totalSfntSize),
    u32(comp.length),
    u16(1),
    u16(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
    u32(0),
  ])
  return Buffer.concat([header, dir, comp])
}

function buildChainContextFmt3Subtable(
  backCount: number,
  inCount: number,
  lookCount: number,
): Buffer {
  return Buffer.concat([
    u16(3),
    u16(backCount),
    Buffer.alloc(backCount * 2),
    u16(inCount),
    Buffer.alloc(inCount * 2),
    u16(lookCount),
    Buffer.alloc(lookCount * 2),
    u16(0),
  ])
}

function buildMultiLookupChainGsub(
  featureTag: string,
  lookupCount: number,
  subtable: Buffer,
): Buffer {
  const lookupListOff = 24 + lookupCount * 2
  const singleLookupRel = 2 + lookupCount * 2
  const indices: Buffer[] = []
  const rels: Buffer[] = []
  for (let i = 0; i < lookupCount; i += 1) {
    indices.push(u16(i))
    rels.push(u16(singleLookupRel))
  }
  return Buffer.concat([
    u16(1),
    u16(0),
    u16(10),
    u16(12),
    u16(lookupListOff),
    u16(0),
    u16(1),
    Buffer.from(featureTag, 'ascii'),
    u16(8),
    u16(0),
    u16(lookupCount),
    ...indices,
    u16(lookupCount),
    ...rels,
    u16(6),
    u16(0),
    u16(1),
    u16(8),
    subtable,
  ])
}

function buildAllContextFormatsGsub(): Buffer {
  const sub5Fmt1 = Buffer.concat([
    u16(1),
    u16(0),
    u16(1),
    u16(8),
    u16(1),
    u16(4),
    u16(6),
    u16(0),
  ])
  const sub5Fmt2 = Buffer.concat([
    u16(2),
    u16(0),
    u16(0),
    u16(1),
    u16(10),
    u16(1),
    u16(4),
    u16(7),
    u16(0),
  ])
  const sub5Fmt3 = Buffer.concat([u16(3), u16(6), u16(0)])
  const sub6Fmt1 = Buffer.concat([
    u16(1),
    u16(0),
    u16(1),
    u16(8),
    u16(1),
    u16(4),
    u16(2),
    u16(1),
    u16(2),
    u16(2),
    u16(3),
    u16(2),
    u16(4),
    u16(5),
    u16(0),
  ])
  const sub6Fmt2 = Buffer.concat([
    u16(2),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    u16(1),
    u16(14),
    u16(1),
    u16(4),
    u16(1),
    u16(1),
    u16(3),
    u16(2),
    u16(3),
    u16(3),
    u16(4),
    u16(5),
    u16(6),
    u16(0),
  ])
  const sub8Fmt1 = Buffer.concat([
    u16(1),
    u16(0),
    u16(3),
    u16(0),
    u16(0),
    u16(0),
    u16(2),
    u16(0),
    u16(0),
    u16(1),
    u16(1),
  ])
  const lookups: ReadonlyArray<readonly [number, Buffer]> = [
    [5, sub5Fmt1],
    [5, sub5Fmt2],
    [5, sub5Fmt3],
    [6, sub6Fmt1],
    [6, sub6Fmt2],
    [8, sub8Fmt1],
  ]
  const lookupListOff = 24 + lookups.length * 2
  const lookupBlocks: Buffer[] = []
  const offsets: number[] = []
  let cursor = 2 + lookups.length * 2
  for (const [ty, sub] of lookups) {
    offsets.push(cursor)
    const blk = Buffer.concat([u16(ty), u16(0), u16(1), u16(8), sub])
    lookupBlocks.push(blk)
    cursor += blk.length
  }
  return Buffer.concat([
    u16(1),
    u16(0),
    u16(10),
    u16(12),
    u16(lookupListOff),
    u16(0),
    u16(1),
    Buffer.from('liga', 'ascii'),
    u16(8),
    u16(0),
    u16(lookups.length),
    ...lookups.map((_, idx) => u16(idx)),
    u16(lookups.length),
    ...offsets.map(o => u16(o)),
    ...lookupBlocks,
  ])
}

function buildFeatureVariationsTable(activeLookupType: number): Buffer {
  return Buffer.concat([
    u16(1),
    u16(1),
    u16(14),
    u16(16),
    u16(28),
    u32(46),
    // ScriptList at 14 (2 bytes)
    u16(0),
    // FeatureList at 16 (12 bytes): 1 feature 'calt' with 0 base lookups
    u16(1),
    Buffer.from('calt', 'ascii'),
    u16(8),
    u16(0),
    u16(0),
    // LookupList at 28 (18 bytes): Lookup 0 at 32, subtable Format 3 at 40
    u16(1),
    u16(4),
    u16(activeLookupType),
    u16(0),
    u16(1),
    u16(8),
    u16(3),
    u16(0),
    u16(0),
    // FeatureVariations at 46
    u16(1),
    u16(0),
    u32(1),
    u32(0),
    u32(16),
    // FeatureTableSubstitution at 62
    u16(1),
    u16(0),
    u16(2),
    u16(0),
    u32(18),
    u16(99),
    u32(18),
    // Alternate FeatureTable at 80 -> lookup 0
    u16(0),
    u16(1),
    u16(0),
  ])
}

function buildWordSwapPipelineGsub(): Buffer {
  const ligSub = buildLigatureSubtable([3])
  const multSub = buildMultipleSubstSubtable([3])
  const lookups: ReadonlyArray<readonly [number, Buffer]> = [
    [4, ligSub],
    [2, multSub],
  ]
  const lookupListOff = 24 + lookups.length * 2
  const lookupBlocks: Buffer[] = []
  const offsets: number[] = []
  let cursor = 2 + lookups.length * 2
  for (const [ty, sub] of lookups) {
    offsets.push(cursor)
    const blk = Buffer.concat([u16(ty), u16(0), u16(1), u16(8), sub])
    lookupBlocks.push(blk)
    cursor += blk.length
  }
  return Buffer.concat([
    u16(1),
    u16(0),
    u16(10),
    u16(12),
    u16(lookupListOff),
    u16(0),
    u16(1),
    Buffer.from('calt', 'ascii'),
    u16(8),
    u16(0),
    u16(lookups.length),
    u16(0),
    u16(1),
    u16(lookups.length),
    ...offsets.map(o => u16(o)),
    ...lookupBlocks,
  ])
}

function buildHardeningFixtures(): ReadonlyArray<readonly [string, Buffer]> {
  const maxp = buildMaxp(120)
  const cmap = buildCmapFormat12(0x20, 0x7e, 1)
  const pad = Buffer.alloc(4096)
  const revSub = Buffer.from([0, 1, 0, 0, 0, 0, 0, 0, 0, 2])
  const advSvgDocs = [
    '<svg><a><animate attributeName="href" to="javascript:alert(1)"/></a></svg>',
    '<svg><use><set attributeName="xlink:href" to="data:text/plain;base64,QQ=="/></use></svg>',
    '<svg><image><animate attributeName="href" values="https://evil.example/a;https://evil.example/b"/></image></svg>',
    '<svg><set attributeName="onload" to="alert(1)"/></svg>',
    '<svg><handler type="application/ecmascript">alert(1)</handler></svg>',
    '<svg><a href="data:text/html;base64,PGI+"/></svg>',
    '<svg><image href="data:image/svg+xml;base64,PHN2Zy8+"/></svg>',
    '<svg><a href="vbscript:msgbox(1)"/></svg>',
    '<?xml-stylesheet type="text/css" href="https://evil.example/x.css"?><svg/>',
    '<svg><a href="&amp;#x6a;avascript:alert(1)"/></svg>',
    '<svg>&amp;lt;script&amp;gt;alert(1)&amp;lt;/script&amp;gt;</svg>',
    '<svg><style>rect{fill:url(\\68\\74\\74\\70\\73://evil.example/a)}</style></svg>',
    '<svg><style>@\\69 mport "\\68 ttps://evil.example/a.css";</style></svg>',
    '<svg data-x=">" onload="alert(1)"/>',
    '<svg><set data-x=">" attributeName="onload" to="alert(1)"/></svg>',
    '<svg><image><animate data-x=">" attributeName="href" to="https://evil.example/a"/></image></svg>',
    '<svg onload="alert(1)"',
    '<svg><a href="&#x000000006a;avascript:alert(1)"/></svg>',
    '<svg><a href="&#00000000106;avascript:alert(1)"/></svg>',
    '<svg><image><animate attributeName="href" to=https://evil.example/a /></image></svg>',
    '<svg><set attributeName=onload/></svg>',
    '<svg><style>@import https://evil.example/a.css;</style></svg>',
  ]
  return [
    [
      'sfnt-poly.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'SVG ',
          buildSvgTable(Buffer.from('<svg><script>alert(1)</script></svg>')),
        ],
        [
          'SVG ',
          buildSvgTable(Buffer.from('<svg><path d="M0 0h1v1z"/></svg>')),
        ],
        ['cmap', cmap],
        ['maxp', maxp],
      ]),
    ],
    [
      'woff1-poly.woff',
      buildWoff1([
        ['Wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0])],
        ['Wasm', Buffer.alloc(0)],
        ['cmap', cmap],
        ['maxp', maxp],
      ]),
    ],
    [
      'woff2-poly.woff2',
      buildWoff2([
        ['GSUB', buildGsubExt7('calt', [6], 4)],
        [
          'GSUB',
          Buffer.from([0, 1, 0, 0, 0, 10, 0, 12, 0, 14, 0, 0, 0, 0, 0, 0]),
        ],
        ['cmap', cmap],
        ['maxp', maxp],
      ]),
    ],
    [
      'coding-lig.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildGsubWithScriptsAndSubtable(
            ['DFLT', 'latn'],
            'liga',
            4,
            false,
            buildLigatureSubtable([2, 3, 4]),
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'spoof-lig.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildGsubWithScriptsAndSubtable(
            ['latn'],
            'liga',
            4,
            true,
            buildLigatureSubtable([3, 8]),
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'lisp-expand.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildGsubWithScriptsAndSubtable(
            ['latn'],
            'calt',
            2,
            false,
            buildMultipleSubstSubtable([5]),
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'arab-ok.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildGsubWithScriptsAndSubtable(
            ['DFLT', 'arab'],
            'init',
            8,
            false,
            revSub,
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'latn-rev.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildGsubWithScriptsAndSubtable(
            ['DFLT', 'latn'],
            'ss01',
            8,
            false,
            revSub,
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'gpos-active.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['GPOS', buildGposWithLookup('kern', 8, true, 20)],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'gsub-overflow.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['GSUB', buildOverflowLookupTable(4097)],
        ['cmap', cmap],
        ['glyf', Buffer.alloc(65_536)],
        ['maxp', maxp],
      ]),
    ],
    [
      'svg-overflow.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['SVG ', Buffer.concat([u16(0), u32(10), u32(0), u16(4097)])],
        ['cmap', cmap],
        ['maxp', maxp],
      ]),
    ],
    [
      'fvar-colr.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['COLR', Buffer.from([0, 1, 0, 0, 0, 0, 0, 0])],
        ['cmap', cmap],
        ['fvar', buildFvar(['wght', 'DRIP', 'THME'])],
        ['maxp', maxp],
      ]),
    ],
    [
      'arab-rclt-rev.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildGsubWithScriptsAndSubtable(
            ['DFLT', 'arab'],
            'rclt',
            8,
            false,
            revSub,
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'gsub-ruleset-bomb.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['GSUB', buildOverlappingRuleSetBomb(6, 500, 1000)],
        ['cmap', cmap],
        ['glyf', Buffer.alloc(65_536)],
        ['maxp', maxp],
      ]),
    ],
    [
      'gpos-ruleset-bomb.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['GPOS', buildOverlappingRuleSetBomb(8, 500, 1000)],
        ['cmap', cmap],
        ['glyf', Buffer.alloc(65_536)],
        ['maxp', maxp],
      ]),
    ],
    [
      'woff2-col-dup.woff2',
      buildWoff2Collection(
        [
          ['cmap', cmap],
          ['maxp', maxp],
          [
            'SVG ',
            buildSvgTable(Buffer.from('<svg><script>alert(1)</script></svg>')),
          ],
          [
            'SVG ',
            buildSvgTable(Buffer.from('<svg><path d="M0 0h1v1z"/></svg>')),
          ],
        ],
        [
          [0, 1],
          [0, 1, 2, 3],
        ],
      ),
    ],
    [
      'svg-doctype-word-boundary.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'SVG ',
          buildSvgTable(
            Buffer.from('<!DOCTYPE mypublic "https://evil.example/x"><svg/>'),
          ),
        ],
        ['cmap', cmap],
        ['maxp', maxp],
      ]),
    ],
    [
      'smartfont-wide-ctx3.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildGsubWithScriptsAndSubtable(
            ['DFLT', 'latn'],
            'calt',
            6,
            false,
            buildChainContextFmt3Subtable(2, 1, 4),
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'smartfont-wide-ctx12.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['GSUB', buildAllContextFormatsGsub()],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'smartfont-chain48.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildMultiLookupChainGsub(
            'calt',
            48,
            buildChainContextFmt3Subtable(1, 1, 1),
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'smartfont-featvar.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['GPOS', buildFeatureVariationsTable(8)],
        ['GSUB', buildFeatureVariationsTable(6)],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'smartfont-word-swap.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        ['GSUB', buildWordSwapPipelineGsub()],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    [
      'smartfont-dlig-chain48.ttf',
      buildSfnt(Buffer.from([0, 1, 0, 0]), [
        [
          'GSUB',
          buildMultiLookupChainGsub(
            'dlig',
            48,
            buildChainContextFmt3Subtable(1, 1, 1),
          ),
        ],
        ['cmap', cmap],
        ['glyf', pad],
        ['maxp', maxp],
      ]),
    ],
    ...advSvgDocs.map(
      (doc, idx) =>
        [
          `adv-svg-${idx}.ttf`,
          buildSfnt(Buffer.from([0, 1, 0, 0]), [
            ['SVG ', buildSvgTable(Buffer.from(doc))],
            ['cmap', cmap],
            ['maxp', maxp],
          ]),
        ] as const,
    ),
  ]
}

test('hardening: duplicate table tags, long ligatures, Type 2 expansion, and stealth reversesub', () => {
  const fixtures = new Map(buildHardeningFixtures())

  const sfntPolyRes = inspectFontBytes(fixtures.get('sfnt-poly.ttf')!)
  assert.equal(sfntPolyRes.ok, true)
  assert.equal(sfntPolyRes.report.verdict, 'block')
  assert.deepEqual(sfntPolyRes.report.duplicateTables, ['SVG '])
  assert.equal(sfntPolyRes.report.svg.hasScript, true)
  assert.ok(
    sfntPolyRes.report.findings.some(f => f.code === 'duplicate_table_tag'),
  )
  assert.ok(sfntPolyRes.report.findings.some(f => f.code === 'svg_script'))

  const woff1PolyRes = inspectFontBytes(fixtures.get('woff1-poly.woff')!)
  assert.equal(woff1PolyRes.ok, true)
  assert.equal(woff1PolyRes.report.verdict, 'block')
  assert.deepEqual(woff1PolyRes.report.duplicateTables, ['Wasm'])
  assert.equal(woff1PolyRes.report.hasWasmTable, true)
  assert.equal(woff1PolyRes.report.wasmBytes, 8)

  const woff2PolyRes = inspectFontBytes(fixtures.get('woff2-poly.woff2')!)
  assert.equal(woff2PolyRes.ok, true)
  assert.equal(woff2PolyRes.report.verdict, 'block')
  assert.deepEqual(woff2PolyRes.report.duplicateTables, ['GSUB'])
  assert.equal(woff2PolyRes.report.gsub.hasChainContextSubst, true)

  const codingRes = inspectFontBytes(fixtures.get('coding-lig.ttf')!)
  assert.equal(codingRes.ok, true)
  assert.equal(codingRes.report.verdict, 'allow')
  assert.equal(codingRes.report.gsub.maxLigatureComponents, 4)
  assert.deepEqual(codingRes.report.gsub.scripts, ['DFLT', 'latn'])

  const spoofRes = inspectFontBytes(fixtures.get('spoof-lig.ttf')!)
  assert.equal(spoofRes.ok, true)
  assert.equal(spoofRes.report.verdict, 'review')
  assert.equal(spoofRes.report.gsub.maxLigatureComponents, 8)
  assert.equal(spoofRes.report.gsub.longLigatureCount, 1)
  assert.ok(
    spoofRes.report.findings.some(f => f.code === 'gsub_long_word_ligature'),
  )

  const lispRes = inspectFontBytes(fixtures.get('lisp-expand.ttf')!)
  assert.equal(lispRes.ok, true)
  assert.equal(lispRes.report.verdict, 'review')
  assert.equal(lispRes.report.gsub.maxMultipleSubstExpansion, 5)
  assert.ok(
    lispRes.report.findings.some(
      f => f.code === 'gsub_multiple_subst_expansion',
    ),
  )

  const arabOkRes = inspectFontBytes(fixtures.get('arab-ok.ttf')!)
  assert.equal(arabOkRes.ok, true)
  assert.equal(arabOkRes.report.verdict, 'allow')

  const latnRevRes = inspectFontBytes(fixtures.get('latn-rev.ttf')!)
  assert.equal(latnRevRes.ok, true)
  assert.equal(latnRevRes.report.verdict, 'review')
  assert.ok(
    latnRevRes.report.findings.some(f => f.code === 'gsub_reverse_chain_subst'),
  )
})

test('hardening: GPOS active positioning, cap overflow, custom fvar axes, and advanced SVG vectors', () => {
  const fixtures = new Map(buildHardeningFixtures())

  const gposRes = inspectFontBytes(fixtures.get('gpos-active.ttf')!)
  assert.equal(gposRes.ok, true)
  assert.equal(gposRes.report.verdict, 'review')
  assert.equal(gposRes.report.gpos.extensionWrapperCount, 1)
  assert.equal(gposRes.report.gpos.hasChainContextPos, true)
  assert.deepEqual(gposRes.report.gpos.requiredActiveLookupFeatures, ['kern'])
  assert.ok(
    gposRes.report.findings.some(
      f => f.code === 'gpos_required_active_positioning',
    ),
  )

  const gsubOvRes = inspectFontBytes(fixtures.get('gsub-overflow.ttf')!)
  assert.equal(gsubOvRes.ok, true)
  assert.equal(gsubOvRes.report.verdict, 'review')
  assert.equal(gsubOvRes.report.gsub.capOverflow, true)
  assert.ok(
    gsubOvRes.report.findings.some(
      f => f.code === 'table_cap_overflow' && f.table === 'GSUB',
    ),
  )

  const svgOvRes = inspectFontBytes(fixtures.get('svg-overflow.ttf')!)
  assert.equal(svgOvRes.ok, true)
  assert.equal(svgOvRes.report.verdict, 'block')
  assert.equal(svgOvRes.report.svg.capOverflow, true)
  assert.equal(svgOvRes.report.svg.documentCount, 4097)
  assert.ok(
    svgOvRes.report.findings.some(
      f => f.code === 'table_cap_overflow' && f.table === 'SVG ',
    ),
  )

  const fvarRes = inspectFontBytes(fixtures.get('fvar-colr.ttf')!)
  assert.equal(fvarRes.ok, true)
  assert.equal(fvarRes.report.verdict, 'review')
  assert.deepEqual(fvarRes.report.variation.customAxes, ['DRIP', 'THME'])
  assert.ok(
    fvarRes.report.findings.some(
      f => f.code === 'fvar_custom_axes_active_shaping',
    ),
  )

  const expectedSvgCodes = [
    'svg_javascript_uri',
    'svg_javascript_uri',
    'svg_external_ref',
    'svg_event_handler',
    'svg_script',
    'svg_javascript_uri',
    'svg_javascript_uri',
    'svg_javascript_uri',
    'svg_external_ref',
    'svg_javascript_uri',
    'svg_script',
    'svg_external_ref',
    'svg_external_ref',
    'svg_event_handler',
    'svg_event_handler',
    'svg_external_ref',
    'svg_event_handler',
    'svg_javascript_uri',
    'svg_javascript_uri',
    'svg_external_ref',
    'svg_event_handler',
    'svg_external_ref',
  ]
  for (const [idx, expectedCode] of expectedSvgCodes.entries()) {
    const res = inspectFontBytes(fixtures.get(`adv-svg-${idx}.ttf`)!)
    assert.equal(res.ok, true)
    assert.equal(res.report.verdict, 'block', `expected block for idx ${idx}`)
    assert.ok(
      res.report.findings.some(f => f.code === expectedCode),
      `expected ${expectedCode} for idx ${idx}`,
    )
  }

  const arabRcltRes = inspectFontBytes(fixtures.get('arab-rclt-rev.ttf')!)
  assert.equal(arabRcltRes.ok, true)
  assert.equal(arabRcltRes.report.verdict, 'review')
  assert.ok(
    arabRcltRes.report.findings.some(
      f => f.code === 'gsub_reverse_chain_subst',
    ),
  )

  for (const [name, tbl] of [
    ['gsub-ruleset-bomb.ttf', 'GSUB'],
    ['gpos-ruleset-bomb.ttf', 'GPOS'],
  ] as const) {
    const bombRes = inspectFontBytes(fixtures.get(name)!)
    assert.equal(bombRes.ok, true)
    assert.equal(bombRes.report.verdict, 'review')
    assert.ok(
      bombRes.report.findings.some(
        f => f.code === 'table_cap_overflow' && f.table === tbl,
      ),
    )
  }

  const colDupRes = inspectFontBytes(fixtures.get('woff2-col-dup.woff2')!)
  assert.equal(colDupRes.ok, true)
  assert.equal(colDupRes.report.verdict, 'block')
  assert.deepEqual(colDupRes.report.duplicateTables, ['SVG '])
  assert.equal(colDupRes.report.svg.hasScript, true)

  const wordBoundaryRes = inspectFontBytes(
    fixtures.get('svg-doctype-word-boundary.ttf')!,
  )
  assert.equal(wordBoundaryRes.ok, true)
  assert.equal(wordBoundaryRes.report.isSmartfont, false)
  assert.equal(wordBoundaryRes.report.verdict, 'allow')

  // Smartfont showcase vectors (taylor.fyi/smartfonts):
  // 1) Wide Format 3 chained context (e.g., Geist Hex #RRGGBB = 7 glyphs / Obel Mono / Geist Secrets)
  const wideCtx3Res = inspectFontBytes(fixtures.get('smartfont-wide-ctx3.ttf')!)
  assert.equal(wideCtx3Res.ok, true)
  assert.equal(wideCtx3Res.report.isSmartfont, true)
  assert.equal(wideCtx3Res.report.verdict, 'review')
  assert.equal(wideCtx3Res.report.gsub.maxContextSpan, 7)
  assert.equal(wideCtx3Res.report.gsub.wideContextRuleCount, 1)
  assert.ok(
    wideCtx3Res.report.findings.some(f => f.code === 'gsub_wide_context_rule'),
  )

  // 2) Wide context across Type 5 Fmt 1/2/3, Type 6 Fmt 1/2, and Type 8 Fmt 1
  const wideCtx12Res = inspectFontBytes(
    fixtures.get('smartfont-wide-ctx12.ttf')!,
  )
  assert.equal(wideCtx12Res.ok, true)
  assert.equal(wideCtx12Res.report.isSmartfont, true)
  assert.equal(wideCtx12Res.report.verdict, 'review')
  assert.equal(wideCtx12Res.report.gsub.maxContextSpan, 7)
  assert.equal(wideCtx12Res.report.gsub.wideContextRuleCount, 6)

  // 3) Multi-pass 48-lookup calt state machine (e.g., Abacus / BrainFont / Paywall Sans / Geist Markdown)
  const chain48Res = inspectFontBytes(fixtures.get('smartfont-chain48.ttf')!)
  assert.equal(chain48Res.ok, true)
  assert.equal(chain48Res.report.isSmartfont, true)
  assert.equal(chain48Res.report.verdict, 'review')
  assert.equal(chain48Res.report.gsub.chainedContextLookupCount, 48)
  assert.ok(
    chain48Res.report.findings.some(
      f => f.code === 'gsub_smartfont_state_machine',
    ),
  )

  // 4) GSUB/GPOS 1.1 FeatureVariations alternate-feature active lookup attribution (e.g., Datatype)
  const featVarRes = inspectFontBytes(fixtures.get('smartfont-featvar.ttf')!)
  assert.equal(featVarRes.ok, true)
  assert.equal(featVarRes.report.isSmartfont, true)
  assert.equal(featVarRes.report.verdict, 'review')
  assert.equal(featVarRes.report.gsub.featureVariationCount, 1)
  assert.equal(featVarRes.report.gpos.featureVariationCount, 1)
  assert.deepEqual(featVarRes.report.gsub.optionalActiveLookupFeatures, [
    'calt',
  ])
  assert.deepEqual(featVarRes.report.gsub.requiredActiveLookupFeatures, [
    'rvrn',
  ])
  assert.ok(
    featVarRes.report.findings.some(
      f => f.code === 'gsub_feature_variations_active_shaping',
    ),
  )

  // 5) starter.py 3-letter word-swap pipeline (`sub t e h by box; sub box by t h.ink e;`)
  const wordSwapRes = inspectFontBytes(fixtures.get('smartfont-word-swap.ttf')!)
  assert.equal(wordSwapRes.ok, true)
  assert.equal(wordSwapRes.report.isSmartfont, true)
  assert.equal(wordSwapRes.report.verdict, 'review')
  assert.equal(wordSwapRes.report.gsub.maxLigatureComponents, 3)
  assert.equal(wordSwapRes.report.gsub.maxMultipleSubstExpansion, 3)
  assert.ok(
    wordSwapRes.report.findings.some(f => f.code === 'gsub_word_swap_pipeline'),
  )

  // 6) Opt-in feature (`dlig` / `ss02`, e.g., Fontemon / Arc Font) 48-lookup state machine
  const dligChainRes = inspectFontBytes(
    fixtures.get('smartfont-dlig-chain48.ttf')!,
  )
  assert.equal(dligChainRes.ok, true)
  assert.equal(dligChainRes.report.isSmartfont, true)
  assert.equal(dligChainRes.report.verdict, 'review')
  assert.equal(dligChainRes.report.gsub.chainedContextLookupCount, 48)
  assert.deepEqual(dligChainRes.report.gsub.optionalActiveLookupFeatures, [
    'dlig',
  ])
  assert.ok(
    dligChainRes.report.findings.some(
      f => f.code === 'gsub_smartfont_state_machine',
    ),
  )
})

test('smartfonts catalog validates all 84 references, 10 patterns, CLI modes, and live detector coverage', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..')
  const validation = validateSmartfontCatalog(repoRoot)
  assert.equal(validation.ok, true, validation.errors.join('; '))
  assert.equal(validation.patternCount, 10)
  assert.equal(validation.entryCount, 84)
  assert.equal(validation.collectionEntryCount, 80)
  assert.equal(validation.standaloneEntryCount, 4)

  // Gather every detector finding code actually emitted across PulkMonoMasked and all synthetic parity fixtures
  const exercisedCodes = new Set<string>()
  const maskedRes = inspectFontFile(
    path.join(
      repoRoot,
      'assets/fonts/pulk-mono-masked/PulkMonoMasked[wght].ttf',
    ),
  )
  assert.equal(maskedRes.ok, true)
  for (const f of maskedRes.report.findings) {
    exercisedCodes.add(f.code)
  }
  for (const [, buf] of buildHardeningFixtures()) {
    const res = inspectFontBytes(buf)
    assert.equal(res.ok, true)
    for (const f of res.report.findings) {
      exercisedCodes.add(f.code)
    }
  }

  // Every cataloged pattern and every cataloged smartfont must be covered by live, tested detectors
  const catalog = loadSmartfontCatalog(repoRoot)
  for (const pattern of catalog.patterns) {
    assert.ok(
      pattern.detectors.every(code => SMARTFONT_DETECTOR_CODES.has(code)),
    )
    assert.ok(
      pattern.detectors.some(code => exercisedCodes.has(code)),
      `Pattern "${pattern.id}" has no live exercised detector in parity fixtures`,
    )
  }
  for (const entry of catalog.entries) {
    assert.ok(
      entry.detectors.some(code => exercisedCodes.has(code)),
      `Smartfont "${entry.id}" has no live exercised detector in parity fixtures`,
    )
  }

  // CLI modes
  assert.equal(runSmartfontCatalogCli(['--check'], repoRoot), 0)
  assert.equal(runSmartfontCatalogCli(['--check', '--json'], repoRoot), 0)
  assert.equal(
    runSmartfontCatalogCli(
      ['--pattern', 'secret-and-pii-redaction', '--json'],
      repoRoot,
    ),
    0,
  )
  assert.equal(runSmartfontCatalogCli(['--id', 'obelmono'], repoRoot), 0)

  const missingRoot = mkdtempSync(path.join(os.tmpdir(), 'pulk-sf-missing-'))
  try {
    assert.equal(validateSmartfontCatalog(missingRoot).ok, false)
    assert.equal(runSmartfontCatalogCli(['--check'], missingRoot), 1)
  } finally {
    rmSync(missingRoot, { recursive: true, force: true })
  }
})

test('hardening: 1:1 bit-for-bit Rust vs Node JSON parity across PulkMonoMasked and all synthetic fixtures', () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..')
  const rustCandidates = [
    path.join(repoRoot, 'packages/guard/target/release/pulk-guard'),
    path.join(repoRoot, 'packages/guard/target/debug/pulk-guard'),
  ].filter(p => existsSync(p))
  rustCandidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  const rustBin = rustCandidates[0]
  if (!rustBin) {
    return
  }
  const parityRoot = mkdtempSync(path.join(os.tmpdir(), 'pulk-font-parity-'))
  try {
    const parityFiles: string[] = [
      path.join(
        repoRoot,
        'assets/fonts/pulk-mono-masked/PulkMonoMasked[wght].ttf',
      ),
      path.join(
        repoRoot,
        'assets/fonts/pulk-mono-masked/PulkMonoMasked-Italic[wght].ttf',
      ),
    ]
    for (const [name, buf] of buildHardeningFixtures()) {
      const filePath = path.join(parityRoot, name)
      writeFileSync(filePath, buf)
      parityFiles.push(filePath)
    }
    for (const filePath of parityFiles) {
      const rustProc = spawnSync(
        rustBin,
        ['inspect-font', '--json', filePath],
        { encoding: 'utf8' },
      )
      assert.ok(
        rustProc.status === 0 || rustProc.status === 2,
        `rust failed on ${filePath}: ${rustProc.stderr}`,
      )
      const rustObj = JSON.parse(rustProc.stdout)
      const nodeRes = inspectFontFile(filePath)
      assert.equal(nodeRes.ok, true, `node failed on ${filePath}`)
      assert.deepStrictEqual(
        nodeRes.report,
        rustObj,
        `JSON parity mismatch on ${path.basename(filePath)}`,
      )
      assert.equal(
        JSON.stringify(nodeRes.report),
        JSON.stringify(rustObj),
        `Key-order parity mismatch on ${path.basename(filePath)}`,
      )
    }
  } finally {
    rmSync(parityRoot, { recursive: true, force: true })
  }
})

import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import test, { type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(
  new URL('../../../../scripts/quality/secret/report.mts', import.meta.url),
)

function fixture(t: TestContext) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'pulk-secret-report-'))
  const root = path.join(base, 'repo')
  const bin = path.join(base, 'bin')
  mkdirSync(root)
  mkdirSync(bin)
  const git = spawnSync('git', ['init', '--quiet', root], { encoding: 'utf8' })
  assert.equal(git.status, 0, git.stderr)
  const file = path.join(root, 'README.md')
  writeFileSync(file, '<safe fixture>\n')
  const scanner = path.join(bin, 'gitleaks')
  writeFileSync(
    scanner,
    `#!/usr/bin/env node\nif(process.env.PULK_SCANNER_EXIT==='1')process.exit(2);const fs=require('node:fs');const a=process.argv;const p=a[a.indexOf('--report-path')+1];const finding={RuleID:process.env.PULK_RULE_ID||'fixture-rule',File:process.env.PULK_ABSOLUTE_FINDING==='1'?require('node:path').resolve(a[2],'README.md'):'README.md',StartLine:1};fs.writeFileSync(p,process.env.PULK_FAKE_FINDING==='1'?JSON.stringify([finding]):'[]')\n`,
  )
  chmodSync(scanner, 0o755)
  const opener = path.join(
    bin,
    process.platform === 'darwin' ? 'open' : 'xdg-open',
  )
  writeFileSync(opener, '#!/bin/sh\nprintf "%s" "$1" > "$PULK_OPEN_RECORD"\n')
  chmodSync(opener, 0o755)
  t.after(() => rmSync(base, { recursive: true, force: true }))
  return { root, bin, file }
}

function run(
  root: string,
  bin: string,
  options: {
    finding?: boolean
    scannerExit?: boolean
    absolute?: boolean
    open?: boolean
    path?: string
    rule?: string
  } = {},
) {
  return spawnSync(
    process.execPath,
    [script, ...(options.open ? [] : ['--no-open'])],
    {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: options.path ?? `${bin}${path.delimiter}${process.env.PATH}`,
        PULK_FAKE_FINDING: options.finding ? '1' : '0',
        PULK_SCANNER_EXIT: options.scannerExit ? '1' : '0',
        PULK_ABSOLUTE_FINDING: options.absolute ? '1' : '0',
        PULK_RULE_ID: options.rule,
        PULK_REPO: root,
        PULK_OPEN_RECORD: path.join(root, 'opened-report-path'),
      },
    },
  )
}

test('secret report scans a fixture repo without revealing scanner content', t => {
  const f = fixture(t)
  const clean = run(f.root, f.bin)
  assert.equal(clean.status, 0, clean.stderr)
  assert.match(clean.stdout, /1 files scanned; 0 unresolved matches/)
  const html = readFileSync(
    path.join(f.root, '.pulk/reports/secrets.html'),
    'utf8',
  )
  assert.match(html, /No secrets detected by this scan/)
  assert.doesNotMatch(html, /<safe fixture>/)

  const finding = run(f.root, f.bin, { finding: true })
  assert.equal(finding.status, 1, finding.stderr)
  assert.match(finding.stdout, /1 unresolved matches/)
  const json = readFileSync(
    path.join(f.root, '.pulk/reports/secrets.json'),
    'utf8',
  )
  assert.match(json, /fixture-rule/)
  assert.doesNotMatch(json, /safe fixture/)

  const absolute = run(f.root, f.bin, {
    finding: true,
    absolute: true,
  })
  assert.equal(absolute.status, 1, absolute.stderr)
  assert.match(
    readFileSync(path.join(f.root, '.pulk/reports/secrets.json'), 'utf8'),
    /"file": "README\.md"/,
  )

  const escaped = run(f.root, f.bin, {
    finding: true,
    rule: `fixture&<>"'`,
  })
  assert.equal(escaped.status, 1, escaped.stderr)
  assert.match(
    readFileSync(path.join(f.root, '.pulk/reports/secrets.html'), 'utf8'),
    /fixture&amp;&lt;&gt;&quot;&#39;/u,
  )
})

test('secret report skips deleted tracked files and opens its report on request', t => {
  const f = fixture(t)
  const added = spawnSync('git', ['add', 'README.md'], {
    cwd: f.root,
    encoding: 'utf8',
  })
  assert.equal(added.status, 0, added.stderr)
  rmSync(f.file)
  const result = run(f.root, f.bin, { open: true })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /0 files scanned; 0 unresolved matches/)
  assert.ok(
    readFileSync(path.join(f.root, 'opened-report-path'), 'utf8').endsWith(
      '/repo/.pulk/reports/secrets.html',
    ),
  )
})

test('secret report fails closed when Git cannot enumerate inputs', t => {
  const f = fixture(t)
  const result = run(f.root, f.bin, { path: f.bin })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /git failed; check installation and permissions/)
})

test('secret report fails closed for scanner errors and nonregular repository inputs', t => {
  const f = fixture(t)
  const failedScan = run(f.root, f.bin, { scannerExit: true })
  assert.equal(failedScan.status, 1)
  assert.match(failedScan.stderr, /No successful scan is claimed/)

  const target = path.join(f.root, 'linked-target.txt')
  writeFileSync(target, 'linked content')
  const link = path.join(f.root, 'linked-input.txt')
  symlinkSync(target, link)
  const nonregular = run(f.root, f.bin)
  assert.equal(nonregular.status, 1)
  assert.match(
    nonregular.stderr,
    /Nonregular scan input requires review: linked-input\.txt/,
  )

  rmSync(link)
  const dirTarget = path.join(f.root, 'pkg-src')
  mkdirSync(dirTarget)
  writeFileSync(path.join(dirTarget, 'index.txt'), 'ok\n')
  symlinkSync('pkg-src', path.join(f.root, 'pkg-link'))
  const inRepoDirLink = run(f.root, f.bin)
  assert.equal(inRepoDirLink.status, 0, inRepoDirLink.stderr)

  symlinkSync(os.tmpdir(), path.join(f.root, 'escape-dir'))
  const externalDirLink = run(f.root, f.bin)
  assert.equal(externalDirLink.status, 1)
  assert.match(
    externalDirLink.stderr,
    /Nonregular scan input requires review: escape-dir/,
  )

  rmSync(path.join(f.root, 'escape-dir'))
  symlinkSync('missing-target', path.join(f.root, 'dangling-link'))
  const danglingLink = run(f.root, f.bin)
  assert.equal(danglingLink.status, 1)
  assert.match(
    danglingLink.stderr,
    /Nonregular scan input requires review: dangling-link/,
  )
})

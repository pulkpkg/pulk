import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

test('distribution builder creates a self-contained output in the requested directory', async t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'pulk-dist-test-'))
  const output = path.join(temporary, 'distribution')
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/build/dist.mts')],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...process.env, PULK_DIST_DIR: output },
    },
  )
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.ok(existsSync(path.join(output, 'bin/pulk.cjs')))
  assert.ok(existsSync(path.join(output, 'bin/pulk-setup.cjs')))
  assert.ok(existsSync(path.join(output, 'src/pulk/catalog/manifest.json')))
  assert.ok(existsSync(path.join(output, 'distribution.json')))
  assert.ok(existsSync(path.join(output, 'modelcontextprotocol.LICENSE')))
  const manifest = JSON.parse(
    readFileSync(path.join(output, 'distribution.json'), 'utf8'),
  )
  const rootPkg = JSON.parse(
    readFileSync(path.join(root, 'package.json'), 'utf8'),
  ) as {
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
  }
  assert.equal(manifest.schemaVersion, 1)
  assert.match(manifest.dependencies['@optique/core'], /^\d/)
  assert.equal(
    manifest.dependencies['@modelcontextprotocol/server'],
    rootPkg.dependencies['@modelcontextprotocol/server'],
  )
  assert.equal(
    manifest.dependencies['@modelcontextprotocol/client'],
    rootPkg.devDependencies['@modelcontextprotocol/client'],
  )

  const cli = path.join(output, 'bin/pulk.cjs')
  const mcp = path.join(output, 'bin/pulk-mcp.cjs')
  const daemon = path.join(output, 'bin/pulk-daemon.cjs')
  const home = path.join(temporary, 'isolated home')
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PULK_HOME: home,
    NODE_V8_COVERAGE: '',
  }
  let server: ReturnType<typeof spawn> | undefined
  const runCli = (args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      timeout: 10_000,
      env,
    })
  t.after(async () => {
    runCli(['daemon', 'stop', '--home', home, '--json'])
    if (server && server.exitCode === null && server.signalCode === null) {
      server.kill('SIGTERM')
      await once(server, 'exit')
    }
  })

  const badDaemonArgs = spawnSync(process.execPath, [daemon, '--unknown'], {
    encoding: 'utf8',
    env,
  })
  assert.equal(badDaemonArgs.status, 1)
  assert.match(badDaemonArgs.stderr, /Usage: pulk-daemon/)
  const badMcpArgs = spawnSync(process.execPath, [mcp, '--unknown'], {
    encoding: 'utf8',
    env,
  })
  assert.equal(badMcpArgs.status, 1)
  assert.match(badMcpArgs.stderr, /Usage: pulk-mcp/)
  const stoppedBeforeStart = runCli([
    'daemon',
    'status',
    '--home',
    home,
    '--json',
  ])
  assert.equal(stoppedBeforeStart.status, 0, stoppedBeforeStart.stderr)
  assert.deepEqual(JSON.parse(stoppedBeforeStart.stdout), { running: false })

  server = spawn(process.execPath, [daemon, '--home', home], {
    stdio: 'ignore',
    env,
  })
  let status: { running: boolean; pid?: number } = { running: false }
  for (let attempt = 0; attempt < 80; attempt++) {
    const result = runCli(['daemon', 'status', '--home', home, '--json'])
    if (result.status === 0) {
      status = JSON.parse(result.stdout)
      if (status.running) break
    }
    if (server.exitCode !== null || server.signalCode !== null) {
      assert.fail(
        `built daemon exited before ready: ${server.exitCode}/${server.signalCode}`,
      )
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(status.running, true)
  assert.equal(status.pid, server.pid)
  const idempotentStart = runCli(['daemon', 'start', '--home', home, '--json'])
  assert.equal(idempotentStart.status, 0, idempotentStart.stderr)
  assert.equal(JSON.parse(idempotentStart.stdout).pid, status.pid)

  const cliCatalog = runCli(['catalog', '--json'])
  assert.equal(cliCatalog.status, 0, cliCatalog.stderr)
  const catalog = JSON.parse(cliCatalog.stdout)
  assert.ok(
    catalog.some(
      (entry: { id: string }) => entry.id === 'utility/arrays/unique',
    ),
  )

  const messages = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        clientInfo: { name: 'distribution-e2e', version: '1' },
        capabilities: {},
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'suggest_snippets',
        arguments: { query: 'array unique' },
      },
    },
  ]
  const ignoredHome = path.join(temporary, 'ignored MCP home')
  const mcpResult = spawnSync(process.execPath, [mcp, '--home', home], {
    input: messages.map(message => JSON.stringify(message)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 10_000,
    env: { ...env, PULK_HOME: ignoredHome },
  })
  assert.equal(mcpResult.status, 0, mcpResult.stderr)
  const replies = mcpResult.stdout
    .trim()
    .split('\n')
    .map(line => JSON.parse(line))
  assert.equal(replies.length, 2)
  assert.equal(replies[1].result.isError, false)
  assert.ok(replies[1].result.structuredContent.snippets.length > 0)
  assert.equal(
    JSON.parse(runCli(['daemon', 'status', '--home', home, '--json']).stdout)
      .pid,
    status.pid,
  )
  const ignoredStatus = runCli([
    'daemon',
    'status',
    '--home',
    ignoredHome,
    '--json',
  ])
  assert.equal(ignoredStatus.status, 0, ignoredStatus.stderr)
  assert.deepEqual(JSON.parse(ignoredStatus.stdout), { running: false })

  const stopped = runCli(['daemon', 'stop', '--home', home, '--json'])
  assert.equal(stopped.status, 0, stopped.stderr)
  assert.deepEqual(JSON.parse(stopped.stdout), { running: false })
  const [exitCode, signal] =
    server.exitCode === null
      ? await once(server, 'exit')
      : [server.exitCode, server.signalCode]
  assert.equal(exitCode, 0)
  assert.equal(signal, null)
  const afterStop = runCli(['daemon', 'status', '--home', home, '--json'])
  assert.equal(afterStop.status, 0, afterStop.stderr)
  assert.deepEqual(JSON.parse(afterStop.stdout), { running: false })
})

test('distribution builder refuses to clear a symlinked output directory', t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'pulk-dist-symlink-'))
  const destination = path.join(temporary, 'destination')
  const output = path.join(temporary, 'output')
  mkdirSync(destination)
  symlinkSync(destination, output)
  t.after(() => rmSync(temporary, { recursive: true, force: true }))
  const result = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/build/dist.mts')],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PULK_DIST_DIR: output },
    },
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Refusing to replace a symlink at dist/)
  assert.deepEqual(readdirSync(destination), [])
})

test('distribution builder incrementally updates existing output, prunes stale files/dirs/symlinks, and supports --all', t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const temporary = mkdtempSync(path.join(os.tmpdir(), 'pulk-dist-inc-'))
  const output = path.join(temporary, 'dist')
  t.after(() => rmSync(temporary, { recursive: true, force: true }))

  // Seed output as a regular file first to cover non-directory replacement
  writeFileSync(output, 'not-a-dir')
  const first = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/build/dist.mts')],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PULK_DIST_DIR: output },
    },
  )
  assert.equal(first.status, 0, first.stderr)

  // Inject stale top-level file, stale generated files/dirs, symlink in place of static file, and file in place of dir
  writeFileSync(path.join(output, 'stale-top.txt'), 'remove-me')
  writeFileSync(path.join(output, 'bin/stale-bin.cjs'), 'remove-me')
  mkdirSync(path.join(output, 'chunks/stale-subdir'), { recursive: true })
  writeFileSync(path.join(output, 'chunks/stale-subdir/old.cjs'), 'remove-me')
  mkdirSync(path.join(output, 'bundles/stale-bundle-dir'), { recursive: true })
  writeFileSync(path.join(output, 'bundles/stale-bundle.txt'), 'remove-me')
  rmSync(path.join(output, 'LICENSE'), { force: true })
  symlinkSync(
    path.join(output, 'distribution.json'),
    path.join(output, 'LICENSE'),
  )
  rmSync(path.join(output, 'packages/prim/src'), {
    recursive: true,
    force: true,
  })
  writeFileSync(path.join(output, 'packages/prim/src'), 'file-replacing-dir')

  const second = spawnSync(
    process.execPath,
    [path.join(root, 'scripts/build/dist.mts'), '--all'],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, PULK_DIST_DIR: output },
    },
  )
  assert.equal(second.status, 0, second.stderr)
  assert.equal(existsSync(path.join(output, 'stale-top.txt')), false)
  assert.equal(existsSync(path.join(output, 'bin/stale-bin.cjs')), false)
  assert.equal(existsSync(path.join(output, 'chunks/stale-subdir')), false)
  assert.equal(existsSync(path.join(output, 'LICENSE')), true)
  assert.equal(existsSync(path.join(output, 'packages/prim/src')), true)
})

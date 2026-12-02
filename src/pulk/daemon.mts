import type { Stats } from 'node:fs'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  unlinkSync,
} from 'node:fs'
import { createHash } from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createWarmLawEngine } from '../../packages/check/codify/laws/warm.mts'
import type { StoragePaths } from '../../packages/pasta/src/storage-paths.mts'
import { storagePaths } from '../../packages/pasta/src/storage-paths.mts'
import { DISTRIBUTION } from './catalog.mts'
import { service } from './mcp/tools.mts'
import { stateStore } from './mcp/state.mts'
import { createStateMachine } from './state-machine.mts'

const MESSAGE_LIMIT = 1_048_576
const DEFAULT_IPC_TIMEOUT_MS = 5000
const OPEN_WORLD_TOOL_TIMEOUT_MS = 30_000
const OPEN_WORLD_TOOLS = new Set(['lookup_package_metadata'])

export interface DaemonRequest {
  readonly operation: string
  readonly name?: string | undefined
  readonly args?: Record<string, unknown> | undefined
  readonly rootDir?: string | undefined
  readonly filePath?: string | undefined
  readonly content?: string | undefined
  readonly includePatch?: boolean | undefined
  readonly warnOnly?: boolean | undefined
}

export interface DaemonLocations extends StoragePaths {
  readonly socket: string
}

type WarmLawEngine = ReturnType<typeof createWarmLawEngine>
type DaemonApi = {
  readonly call: (
    name: string,
    args: Record<string, unknown>,
  ) => unknown | Promise<unknown>
}

function requestTimeoutMs(request: DaemonRequest | null | undefined): number {
  return request?.operation === 'call' &&
    typeof request.name === 'string' &&
    OPEN_WORLD_TOOLS.has(request.name)
    ? OPEN_WORLD_TOOL_TIMEOUT_MS
    : DEFAULT_IPC_TIMEOUT_MS
}

export const DAEMON_CLIENT_STATE = Object.freeze({
  CONNECTING: 'connecting',
  AWAITING_RESPONSE: 'awaiting_response',
  SETTLED: 'settled',
} as const)

type DaemonClientState =
  (typeof DAEMON_CLIENT_STATE)[keyof typeof DAEMON_CLIENT_STATE]

const CLIENT_TRANSITIONS: Readonly<
  Record<DaemonClientState, readonly DaemonClientState[]>
> = Object.freeze({
  [DAEMON_CLIENT_STATE.CONNECTING]: Object.freeze([
    DAEMON_CLIENT_STATE.AWAITING_RESPONSE,
    DAEMON_CLIENT_STATE.SETTLED,
  ]),
  [DAEMON_CLIENT_STATE.AWAITING_RESPONSE]: Object.freeze([
    DAEMON_CLIENT_STATE.SETTLED,
  ]),
  [DAEMON_CLIENT_STATE.SETTLED]: Object.freeze([]),
})

export const DAEMON_BOOT_STATE = Object.freeze({
  PROBING: 'probing',
  SPAWNING: 'spawning',
  WAITING: 'waiting',
  READY: 'ready',
  FAILED: 'failed',
} as const)

type DaemonBootState =
  (typeof DAEMON_BOOT_STATE)[keyof typeof DAEMON_BOOT_STATE]

const BOOT_TRANSITIONS: Readonly<
  Record<DaemonBootState, readonly DaemonBootState[]>
> = Object.freeze({
  [DAEMON_BOOT_STATE.PROBING]: Object.freeze([
    DAEMON_BOOT_STATE.READY,
    DAEMON_BOOT_STATE.SPAWNING,
    DAEMON_BOOT_STATE.FAILED,
  ]),
  [DAEMON_BOOT_STATE.SPAWNING]: Object.freeze([
    DAEMON_BOOT_STATE.WAITING,
    DAEMON_BOOT_STATE.FAILED,
  ]),
  [DAEMON_BOOT_STATE.WAITING]: Object.freeze([
    DAEMON_BOOT_STATE.READY,
    DAEMON_BOOT_STATE.FAILED,
  ]),
  [DAEMON_BOOT_STATE.READY]: Object.freeze([]),
  [DAEMON_BOOT_STATE.FAILED]: Object.freeze([]),
})

const defaultHome = (): string =>
  path.resolve(process.env.PULK_HOME || path.join(os.homedir(), '.pulk'))

function currentUid(): number {
  return process.getuid ? process.getuid() : 0
}

export function locations(
  home?: string,
  platform: NodeJS.Platform = process.platform,
): DaemonLocations {
  const root = path.resolve(home || defaultHome())
  const paths = storagePaths({ root })
  const socket =
    platform === 'win32'
      ? `\\\\.\\pipe\\pulk-${createHash('sha256').update(root).digest('hex').slice(0, 24)}`
      : path.join(
          '/tmp',
          `pulk-${currentUid()}-${createHash('sha256').update(root).digest('hex').slice(0, 24)}.sock`,
        )
  return { ...paths, socket }
}

function privateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('Pulk daemon state must use real directories')
  }
  chmodSync(directory, 0o700)
}

function prepare(home?: string): DaemonLocations {
  const paths = locations(home)
  privateDirectory(paths.root)
  privateDirectory(paths.state)
  return paths
}

export interface ConnectOptions {
  readonly platform?: NodeJS.Platform | undefined
  readonly createConnection?: ((socketPath: string) => net.Socket) | undefined
  readonly lstat?: ((socketPath: string) => Stats) | undefined
  readonly timeoutMs?: number | undefined
}

export function connect(
  socketPath: string,
  request: DaemonRequest,
  {
    platform = process.platform,
    createConnection = net.createConnection,
    lstat = lstatSync,
    timeoutMs = requestTimeoutMs(request),
  }: ConnectOptions = {},
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (platform !== 'win32') {
      try {
        const info = lstat(socketPath)
        if (
          !info.isSocket() ||
          info.isSymbolicLink() ||
          info.uid !== currentUid() ||
          (info.mode & 0o077) !== 0
        ) {
          reject(new Error('Pulk daemon socket is not private'))
          return
        }
      } catch (error) {
        reject(error)
        return
      }
    }
    const socket = createConnection(socketPath)
    let response = ''
    const client = createStateMachine(
      DAEMON_CLIENT_STATE.CONNECTING,
      CLIENT_TRANSITIONS,
    )
    const transition = client.transition
    const finish = (error: unknown, value?: unknown): void => {
      if (!transition(DAEMON_CLIENT_STATE.SETTLED)) {
        return
      }
      socket.destroy()
      if (error) {
        reject(error)
      } else {
        resolve(value)
      }
    }
    const closedError = (): NodeJS.ErrnoException => {
      const error = new Error(
        'Pulk daemon closed connection before responding',
      ) as NodeJS.ErrnoException
      error.code = 'ENOTCONN'
      return error
    }
    socket.setTimeout(timeoutMs, () =>
      finish(new Error('Timed out waiting for Pulk daemon')),
    )
    socket.on('error', error => finish(error))
    socket.on('end', () => finish(closedError()))
    socket.on('close', () => finish(closedError()))
    socket.on('connect', () => {
      if (transition(DAEMON_CLIENT_STATE.AWAITING_RESPONSE)) {
        socket.end(JSON.stringify(request) + '\n')
      }
    })
    socket.on('data', chunk => {
      if (client.current() !== DAEMON_CLIENT_STATE.AWAITING_RESPONSE) {
        return
      }
      response += String(chunk)
      if (Buffer.byteLength(response) > MESSAGE_LIMIT) {
        finish(new Error('Pulk daemon response exceeds 1 MiB'))
        return
      }
      const newline = response.indexOf('\n')
      if (newline < 0) {
        return
      }
      let data: { ok?: boolean; error?: string; result?: unknown }
      try {
        data = JSON.parse(response.slice(0, newline)) as {
          ok?: boolean
          error?: string
          result?: unknown
        }
      } catch {
        finish(new Error('Invalid response from Pulk daemon'))
        return
      }
      if (!data.ok) {
        finish(new Error(data.error || 'Pulk daemon request failed'))
      } else {
        finish(null, data.result)
      }
    })
  })
}

export function isRetryableStartupError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return (
    typeof code === 'string' &&
    ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTCONN', 'EPIPE'].includes(code)
  )
}

export function isRetryableConnectionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code
  return (
    typeof code === 'string' &&
    ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTCONN', 'EPIPE'].includes(code)
  )
}

export interface ConfigureSocketOptions {
  readonly chmod?: typeof chmodSync | undefined
  readonly lstat?: typeof lstatSync | undefined
  readonly info?: Stats | undefined
  readonly server?: { close: () => unknown } | undefined
}

export function configureSocket(
  socketPath: string,
  platform: NodeJS.Platform,
  operations: ConfigureSocketOptions = {},
): void {
  if (platform === 'win32') {
    return
  }
  const chmod = operations.chmod ?? chmodSync
  const lstat = operations.lstat ?? lstatSync
  chmod(socketPath, 0o600)
  const info = operations.info ?? lstat(socketPath)
  if (!info.isSocket() || info.isSymbolicLink()) {
    operations.server?.close()
    throw new Error('Pulk daemon did not create a private socket')
  }
}

export function removeStaleSocket(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
  unlink: typeof unlinkSync = unlinkSync,
): void {
  if (platform === 'win32') {
    return
  }
  let info: Stats
  try {
    info = lstatSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return
    }
    throw error
  }
  if (info.isSymbolicLink() || !info.isSocket() || info.uid !== currentUid()) {
    throw new Error('Refusing to replace an unexpected Pulk daemon socket path')
  }
  try {
    unlink(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error
    }
  }
}

export function cleanupSocket(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform === 'win32') {
    return
  }
  try {
    unlinkSync(socketPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error
    }
  }
}

function spawnDaemonProcess(
  paths: DaemonLocations,
  distribution: string,
  spawnDaemon: typeof spawn,
  fail: (error: unknown) => void,
): void {
  removeStaleSocket(paths.socket)
  const entry = path.join(distribution, 'bin/pulk-daemon.cjs')
  if (!existsSync(entry)) {
    throw new Error('Pulk daemon bundle is missing; rebuild the distribution')
  }
  let child: ReturnType<typeof spawn>
  try {
    child = spawnDaemon(process.execPath, [entry, '--home', paths.root], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        PULK_HOME: paths.root,
        ...(process.env.XDG_CACHE_HOME
          ? { XDG_CACHE_HOME: process.env.XDG_CACHE_HOME }
          : {}),
        ...(process.env.HTTP_PROXY
          ? { HTTP_PROXY: process.env.HTTP_PROXY }
          : {}),
        ...(process.env.HTTPS_PROXY
          ? { HTTPS_PROXY: process.env.HTTPS_PROXY }
          : {}),
        ...(process.env.NO_PROXY ? { NO_PROXY: process.env.NO_PROXY } : {}),
        ...(process.env.NODE_EXTRA_CA_CERTS
          ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS }
          : {}),
        ...(process.env.NODE_USE_ENV_PROXY
          ? { NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY }
          : {}),
      },
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Could not start Pulk daemon: ${message}`)
  }
  child.once('error', error => {
    fail(new Error(`Could not start Pulk daemon: ${error.message}`))
  })
  child.once('exit', (code, signal) => {
    if (code !== 0) {
      fail(
        new Error(
          `Could not start Pulk daemon: daemon exited (status ${code}, signal ${signal || 'none'})`,
        ),
      )
    }
  })
  child.unref()
}

async function awaitDaemonReady(
  paths: DaemonLocations,
  boot: ReturnType<typeof createStateMachine<DaemonBootState>>,
  connectDaemon: typeof connect,
  wait: (ms: number) => Promise<unknown>,
  fail: (error: unknown) => void,
  getBootError: () => unknown,
): Promise<unknown> {
  for (
    let attempt = 0;
    attempt < 60 && boot.current() === DAEMON_BOOT_STATE.WAITING;
    attempt += 1
  ) {
    try {
      const status = await connectDaemon(paths.socket, { operation: 'status' })
      if (boot.transition(DAEMON_BOOT_STATE.READY)) {
        return status
      }
    } catch (error) {
      if (!isRetryableConnectionError(error)) {
        fail(error)
        throw error
      }
      if (boot.current() === DAEMON_BOOT_STATE.WAITING) {
        await wait(50)
      }
    }
  }
  if (boot.current() !== DAEMON_BOOT_STATE.FAILED) {
    fail(new Error('Pulk daemon did not become ready'))
  }
  throw getBootError()
}

export async function ensureDaemon(
  home?: string,
  {
    distribution = DISTRIBUTION,
    connectDaemon = connect,
    spawnDaemon = spawn,
    wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms)),
  }: {
    distribution?: string
    connectDaemon?: typeof connect
    spawnDaemon?: typeof spawn
    wait?: (ms: number) => Promise<unknown>
  } = {},
): Promise<unknown> {
  const paths = prepare(home)
  const boot = createStateMachine(DAEMON_BOOT_STATE.PROBING, BOOT_TRANSITIONS)
  let bootError: unknown
  const fail = (error: unknown): void => {
    if (boot.transition(DAEMON_BOOT_STATE.FAILED)) {
      bootError = error
    }
  }
  try {
    const status = await connectDaemon(paths.socket, { operation: 'status' })
    boot.transition(DAEMON_BOOT_STATE.READY)
    return status
  } catch (error) {
    if (!isRetryableStartupError(error)) {
      fail(error)
      throw error
    }
    boot.transition(DAEMON_BOOT_STATE.SPAWNING)
  }
  try {
    spawnDaemonProcess(paths, distribution, spawnDaemon, fail)
    boot.transition(DAEMON_BOOT_STATE.WAITING)
  } catch (error) {
    fail(error)
    throw error
  }
  return awaitDaemonReady(
    paths,
    boot,
    connectDaemon,
    wait,
    fail,
    () => bootError,
  )
}

export async function daemonStatus(home?: string): Promise<unknown> {
  const { socket } = locations(home)
  try {
    return await connect(socket, { operation: 'status' })
  } catch (error) {
    if (isRetryableConnectionError(error)) {
      return { running: false }
    }
    throw error
  }
}

export async function startDaemon(home?: string): Promise<unknown> {
  return ensureDaemon(home)
}

export async function stopDaemon(home?: string): Promise<unknown> {
  const { socket } = locations(home)
  try {
    return await connect(socket, { operation: 'stop' })
  } catch (error) {
    if (isRetryableConnectionError(error)) {
      return { running: false }
    }
    throw error
  }
}

export async function callDaemon(
  home: string | undefined,
  name: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  await ensureDaemon(home)
  const { socket } = locations(home)
  return connect(socket, { operation: 'call', name, args })
}

async function sendWarmDaemonRequest(
  home: string | undefined,
  payload: DaemonRequest,
  connectFn: typeof connect = connect,
): Promise<unknown> {
  const { socket } = locations(home)
  try {
    return await connectFn(socket, payload)
  } catch (error) {
    if (!isRetryableConnectionError(error)) {
      throw error
    }
  }
  await ensureDaemon(home)
  return connectFn(socket, payload)
}

export async function checkEditViaDaemon(
  home: string | undefined,
  request: {
    readonly rootDir: string
    readonly filePath: string
    readonly content: string
    readonly includePatch?: boolean | undefined
    readonly warnOnly?: boolean | undefined
  },
): Promise<unknown> {
  return sendWarmDaemonRequest(home, {
    rootDir: request.rootDir,
    filePath: request.filePath,
    content: request.content,
    includePatch: request.includePatch,
    warnOnly: request.warnOnly,
    operation: 'check_edit',
  })
}

export async function warmRepoInDaemon(
  home: string | undefined,
  rootDir: string,
): Promise<unknown> {
  return sendWarmDaemonRequest(home, { operation: 'warm_repo', rootDir })
}

function handleLawDaemonRequest(
  request: DaemonRequest,
  lawEngine: WarmLawEngine,
): unknown {
  if (request.operation === 'law_status') {
    return lawEngine.status()
  }
  if (request.operation === 'warm_repo') {
    if (typeof request.rootDir !== 'string' || !request.rootDir) {
      throw new Error('Invalid warm_repo rootDir')
    }
    const ctx = lawEngine.warmRepo(request.rootDir)
    return {
      rootDir: ctx.rootDir,
      indexedFiles: ctx.index.files.length,
      warmedAt: ctx.warmedAt,
    }
  }
  if (request.operation === 'invalidate_repo') {
    if (typeof request.rootDir !== 'string' || !request.rootDir) {
      throw new Error('Invalid invalidate_repo rootDir')
    }
    return { invalidated: lawEngine.invalidateRepo(request.rootDir) }
  }
  if (
    typeof request.rootDir !== 'string' ||
    typeof request.filePath !== 'string' ||
    typeof request.content !== 'string'
  ) {
    throw new Error('Invalid check_edit request')
  }
  return lawEngine.evaluatePreEdit({
    rootDir: request.rootDir,
    filePath: request.filePath,
    content: request.content,
    includePatch: request.includePatch ?? true,
    warnOnly: Boolean(request.warnOnly),
  })
}

export async function dispatchDaemonRequest(
  request: DaemonRequest | null | undefined,
  { api, lawEngine }: { api: DaemonApi; lawEngine: WarmLawEngine },
): Promise<unknown> {
  if (!request || typeof request.operation !== 'string') {
    throw new Error('Invalid daemon request')
  }
  const op = request.operation
  if (op === 'status') {
    return { running: true, pid: process.pid }
  }
  if (op === 'ping') {
    return { running: true }
  }
  if (op === 'stop') {
    return { running: false }
  }
  if (
    op === 'law_status' ||
    op === 'warm_repo' ||
    op === 'invalidate_repo' ||
    op === 'check_edit'
  ) {
    return handleLawDaemonRequest(request, lawEngine)
  }
  if (op === 'call') {
    if (typeof request.name !== 'string') {
      throw new Error('Invalid daemon operation')
    }
    return await api.call(request.name, request.args ?? {})
  }
  throw new Error('Unknown daemon operation')
}

function awaitServerClose(
  server: net.Server,
  signal: AbortSignal,
): Promise<void> {
  return new Promise(resolve => {
    const shutdown = () => server.close()
    const cleanup = () => {
      signal.removeEventListener('abort', shutdown)
      resolve()
    }
    server.once('close', cleanup)
    if (signal.aborted) {
      shutdown()
    } else {
      signal.addEventListener('abort', shutdown, { once: true })
    }
  })
}

export async function serveDaemon(
  home?: string,
  { signal }: { signal?: AbortSignal } = {},
): Promise<void> {
  const paths = prepare(home)
  const lawEngine = createWarmLawEngine()
  const api = service(stateStore(paths.root), undefined, undefined, lawEngine)
  const server = net.createServer(socket => {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.setTimeout(DEFAULT_IPC_TIMEOUT_MS, () => socket.destroy())
    socket.on('data', async chunk => {
      buffer += String(chunk)
      if (Buffer.byteLength(buffer) > MESSAGE_LIMIT) {
        socket.end(
          JSON.stringify({ ok: false, error: 'Request exceeds 1 MiB' }) + '\n',
        )
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) {
        return
      }
      socket.removeAllListeners('data')
      try {
        const request = JSON.parse(buffer.slice(0, newline)) as DaemonRequest
        const opTimeout = requestTimeoutMs(request)
        if (opTimeout !== DEFAULT_IPC_TIMEOUT_MS) {
          socket.setTimeout(opTimeout)
        }
        const result = await dispatchDaemonRequest(request, { api, lawEngine })
        socket.end(JSON.stringify({ ok: true, result }) + '\n', () => {
          if (request?.operation === 'stop') {
            server.close(() => cleanupSocket(paths.socket))
          }
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        socket.end(JSON.stringify({ ok: false, error: message }) + '\n')
      }
    })
  })
  const shutdownController = new AbortController()
  const onSignal = () => shutdownController.abort()
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  const effectiveSignal = signal
    ? AbortSignal.any([signal, shutdownController.signal])
    : shutdownController.signal
  const previousUmask = process.umask(0o077)
  try {
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(paths.socket, () => resolve())
      })
    } finally {
      process.umask(previousUmask)
    }
    configureSocket(paths.socket, process.platform, { server })
    await awaitServerClose(server, effectiveSignal)
    cleanupSocket(paths.socket)
  } finally {
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
  }
}

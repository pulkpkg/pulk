import process from 'node:process'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import { CREDENTIAL_PROMPT_FAILURE } from './protocol.mts'
import { credentialKeychainPromptPulkPath } from '../../../paths/auth.mts'
import type { CredentialPromptCoordinatorOptions } from './protocol.mts'

export type { CredentialPromptCoordinatorOptions } from './protocol.mts'

interface HostMessage {
  readonly type: 'ready' | 'activity' | 'grant' | 'result' | 'fatal'
  readonly id?: string | undefined
  readonly ok?: boolean | undefined
  readonly active?: boolean | undefined
  readonly retryable?: boolean | undefined
  readonly value?: unknown | undefined
}

interface PendingOperation {
  readonly operation: () => Promise<unknown>
  readonly key: string | undefined
  readonly options: CredentialPromptCoordinatorOptions
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  id: string
  retries: number
  localError?: unknown | undefined
  completed: boolean
}

interface HostSession {
  readonly key: string
  readonly worker: ChildProcess
  readonly pending: Map<string, PendingOperation>
  readonly ready: Promise<void>
  readonly resolveReady: () => void
  readonly rejectReady: (error: Error) => void
  readyState: 'starting' | 'ready' | 'failed'
  remoteActive: boolean
}

const hostSessions = new Map<string, HostSession>()

export class CredentialKeychainPromptCoordinationError extends Error {
  readonly code = 'ERR_CREDENTIAL_PROMPT_ATTENTION'
  readonly retryable: boolean

  constructor(retryable = false) {
    super(CREDENTIAL_PROMPT_FAILURE)
    this.name = 'CredentialKeychainPromptCoordinationError'
    this.retryable = retryable
  }
}

export async function coordinateCredentialKeychainOperation<T>(
  key: string | undefined,
  operation: () => Promise<T>,
  options: CredentialPromptCoordinatorOptions = {},
): Promise<T> {
  if (
    (process.env['VITEST'] || process.env['VITEST_WORKER_ID']) &&
    options.socketPath === undefined
  ) {
    throw new Error(
      'Credential coordinator tests must use an isolated socket path.',
    )
  }
  const session = getCredentialPromptHostSession(options)
  return await new Promise<T>((resolve, reject) => {
    const pending: PendingOperation = {
      operation,
      key,
      options,
      resolve: value => resolve(value as T),
      reject,
      id: '',
      retries: 0,
      completed: false,
    }
    void submitCredentialPromptOperation(session, pending)
  })
}

export async function closeCredentialKeychainPromptHosts(): Promise<void> {
  const sessions = [...hostSessions.values()]
  for (let index = 0, { length } = sessions; index < length; index += 1) {
    failCredentialPromptHostSession(sessions[index]!)
  }
  await Promise.allSettled(
    sessions.map(session => {
      session.worker.kill()
      return Promise.resolve()
    }),
  )
  hostSessions.clear()
}

async function submitCredentialPromptOperation(
  session: HostSession,
  pending: PendingOperation,
): Promise<void> {
  const id = crypto.randomUUID()
  pending.id = id
  session.pending.set(id, pending)
  session.worker.ref()
  try {
    await session.ready
    if (!session.pending.has(id)) {
      return
    }
    // Null is the protocol sentinel for serialized mutations without a read key.
    let readKey: string | null
    if (pending.key === undefined) {
      // oxlint-disable-next-line pulk/prefer-undefined-over-null -- wire tag.
      readKey = null
    } else {
      readKey = crypto.createHash('sha256').update(pending.key).digest('hex')
    }
    session.worker.send({ type: 'submit', id, key: readKey })
  } catch {
    session.pending.delete(id)
    finishPendingOperation(pending, {
      ok: false,
      value: new CredentialKeychainPromptCoordinationError(),
    })
    releaseCredentialPromptWorker(session)
  }
}

function resolveCredentialPromptHostPath(): string {
  const direct = fileURLToPath(new URL('./host.mts', import.meta.url))
  if (existsSync(direct)) {
    return direct
  }
  const fromDist = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../.pulk/scripts/auth/keychain/prompt/host.mts',
  )
  if (existsSync(fromDist)) {
    return fromDist
  }
  return path.resolve(
    process.cwd(),
    '.pulk/scripts/auth/keychain/prompt/host.mts',
  )
}

function getCredentialPromptHostSession(
  config: CredentialPromptCoordinatorOptions,
): HostSession {
  const options = { __proto__: null, ...config }
  const socketPath = options.socketPath ?? credentialKeychainPromptPulkPath()
  const metadataPath =
    options.metadataPath ??
    path.join(path.dirname(socketPath), 'coordinator.json')
  const key = JSON.stringify([socketPath, metadataPath])
  const existing = hostSessions.get(key)
  if (existing && existing.readyState !== 'failed') {
    return existing
  }
  let resolveReady = (): void => undefined
  let rejectReady = (_error: Error): void => undefined
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve
    rejectReady = reject
  })
  const runtime =
    process.env['PULK_RUNTIME_TARGET'] === 'tsn' ||
    process.env['PULK_RUNTIME_TARGET'] === 'perry'
      ? 'node'
      : process.execPath
  const worker = spawn(runtime, [resolveCredentialPromptHostPath()], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: {
        ...process.env,
        PULK_CREDENTIAL_PROMPT_CONFIG: JSON.stringify(options),
      },
    },
  )
  const session: HostSession = {
    key,
    worker,
    pending: new Map(),
    ready,
    resolveReady,
    rejectReady,
    readyState: 'starting',
    remoteActive: false,
  }
  hostSessions.set(key, session)
  worker.on('message', (message: HostMessage) => {
    handleCredentialPromptHostMessage(session, message)
  })
  worker.on('error', () => failCredentialPromptHostSession(session))
  worker.on('exit', () => {
    if (session.pending.size > 0 || session.readyState === 'starting') {
      failCredentialPromptHostSession(session)
    }
  })
  return session
}

function handleCredentialPromptHostMessage(
  session: HostSession,
  message: HostMessage,
): void {
  if (message.type === 'ready') {
    if (session.readyState === 'starting') {
      session.readyState = 'ready'
      session.resolveReady()
    }
    releaseCredentialPromptWorker(session)
    return
  }
  if (message.type === 'activity') {
    session.remoteActive = message.active === true
    releaseCredentialPromptWorker(session)
    return
  }
  if (message.type === 'fatal') {
    failCredentialPromptHostSession(session)
    return
  }
  const id = message.id
  if (!id) {
    failCredentialPromptHostSession(session)
    return
  }
  const pending = session.pending.get(id)
  if (!pending) {
    return
  }
  if (message.type === 'grant') {
    void runCredentialPromptOperation(session, id, pending)
    return
  }
  if (message.retryable === true) {
    session.pending.delete(id)
    if (pending.retries === 0) {
      pending.retries += 1
      void retryCredentialPromptOperation(session, pending)
      return
    }
  }
  session.pending.delete(id)
  if (message.ok) {
    finishPendingOperation(pending, { ok: true, value: message.value })
  } else {
    finishPendingOperation(pending, {
      ok: false,
      value:
        pending.localError ??
        new CredentialKeychainPromptCoordinationError(
          message.retryable === true,
        ),
    })
  }
  releaseCredentialPromptWorker(session)
}

async function retryCredentialPromptOperation(
  failedSession: HostSession,
  pending: PendingOperation,
): Promise<void> {
  failCredentialPromptHostSession(failedSession)
  try {
    failedSession.worker.kill()
    const session = getCredentialPromptHostSession(pending.options)
    void submitCredentialPromptOperation(session, pending)
  } catch {
    finishPendingOperation(pending, {
      ok: false,
      value: new CredentialKeychainPromptCoordinationError(),
    })
  }
}

async function runCredentialPromptOperation(
  session: HostSession,
  id: string,
  pending: PendingOperation,
): Promise<void> {
  try {
    const value = await pending.operation()
    session.worker.send({ type: 'complete', id, ok: true, value })
  } catch (error) {
    pending.localError = error
    try {
      session.worker.send({ type: 'complete', id, ok: false })
    } catch {
      session.pending.delete(id)
      finishPendingOperation(pending, { ok: false, value: error })
      releaseCredentialPromptWorker(session)
    }
  }
}

function failCredentialPromptHostSession(session: HostSession): void {
  if (session.readyState === 'failed') {
    return
  }
  session.readyState = 'failed'
  const error = new CredentialKeychainPromptCoordinationError()
  session.rejectReady(error)
  for (const pending of session.pending.values()) {
    finishPendingOperation(pending, { ok: false, value: error })
  }
  session.pending.clear()
  hostSessions.delete(session.key)
  session.worker.unref()
  session.worker.kill()
}

function finishPendingOperation(
  pending: PendingOperation,
  result: { readonly ok: boolean; readonly value?: unknown | undefined },
): void {
  if (pending.completed) {
    return
  }
  pending.completed = true
  if (result.ok) {
    pending.resolve(result.value)
    return
  }
  pending.reject(result.value)
}

function releaseCredentialPromptWorker(session: HostSession): void {
  if (session.pending.size === 0 && !session.remoteActive) {
    session.worker.unref()
    return
  }
  session.worker.ref()
}

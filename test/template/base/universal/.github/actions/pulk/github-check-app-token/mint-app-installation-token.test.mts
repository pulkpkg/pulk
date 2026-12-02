import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { registerHooks } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

const TARGET_PATH = fileURLToPath(
  new URL(
    '../../../../../../../../template/base/universal/.github/actions/pulk/github-check-app-token/mint-app-installation-token.mts',
    import.meta.url,
  ),
)
const TARGET_URL = pathToFileURL(TARGET_PATH).href
const MOCK_SYMBOL = Symbol.for(
  'pulk.test.githubCheckAppToken.mintAppInstallationToken',
)

interface RecordedRequest {
  body: string
  options: Record<string, unknown>
}

interface MockHttpsResponse {
  chunks?: Array<Buffer | string>
  statusCode?: number
}

interface MockState {
  httpsHandler:
    | ((req: RecordedRequest) => {
        emitError?: Error
        response?: MockHttpsResponse
        triggerTimeout?: boolean
      })
    | undefined
}

const mockState: MockState = {
  httpsHandler: undefined,
}
;(globalThis as Record<PropertyKey, unknown>)[MOCK_SYMBOL] = mockState

const HTTPS_MOCK_URL = `data:text/javascript,${encodeURIComponent(`
import { EventEmitter } from 'node:events'
const state = globalThis[Symbol.for('pulk.test.githubCheckAppToken.mintAppInstallationToken')]
export function request(options, onResponse) {
  const req = new EventEmitter()
  const chunks = []
  let timeoutCb
  let destroyedError
  req.write = chunk => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
  }
  req.setTimeout = (_ms, cb) => {
    timeoutCb = cb
  }
  req.destroy = err => {
    destroyedError = err
    queueMicrotask(() => req.emit('error', destroyedError))
  }
  req.end = () => {
    const handler = state.httpsHandler
    if (!handler) {
      queueMicrotask(() => req.emit('error', new Error('unexpected real https call')))
      return
    }
    const outcome = handler({ body: chunks.join(''), options })
    if (outcome.triggerTimeout && timeoutCb) {
      queueMicrotask(() => timeoutCb())
      return
    }
    if (outcome.emitError) {
      queueMicrotask(() => req.emit('error', outcome.emitError))
      return
    }
    const res = new EventEmitter()
    res.statusCode = outcome.response?.statusCode
    queueMicrotask(() => {
      onResponse(res)
      for (const chunk of outcome.response?.chunks ?? []) {
        res.emit('data', typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
      }
      res.emit('end')
    })
  }
  return req
}
`)}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === TARGET_URL && specifier === 'node:https') {
      return { shortCircuit: true, url: HTTPS_MOCK_URL }
    }
    return nextResolve(specifier, context)
  },
})

const origArgv1ForInit = process.argv[1]
const origExitForInit = process.exit
const origStderrForInit = process.stderr.write.bind(process.stderr)
const initStderr: string[] = []
let resolveInitExit!: () => void
const initExitPromise = new Promise<void>(resolve => {
  resolveInitExit = resolve
})
process.argv[1] = TARGET_PATH
process.stderr.write = ((chunk, ...rest) => {
  const text =
    typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
  if (text.startsWith('[mint-app-token]')) {
    initStderr.push(text)
    return true
  }
  return (origStderrForInit as (...args: unknown[]) => boolean)(chunk, ...rest)
}) as typeof process.stderr.write
process.exit = ((_code?: number) => {
  resolveInitExit()
}) as typeof process.exit

const mod = await import(TARGET_URL)
await initExitPromise
process.argv[1] = origArgv1ForInit
process.exit = origExitForInit
process.stderr.write = origStderrForInit

const { privateKey: TEST_PRIVATE_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
  publicKeyEncoding: { format: 'pem', type: 'spki' },
})

class ExitError extends Error {
  code: number | undefined
  constructor(code: number | undefined) {
    super(`process.exit(${String(code)})`)
    this.code = code
  }
}

async function withCapturedIO(
  options: { throwOnExit?: boolean },
  fn: (io: {
    exitCodes: Array<number | undefined>
    stderr: string[]
    stdout: string[]
  }) => Promise<void> | void,
): Promise<void> {
  const stdout: string[] = []
  const stderr: string[] = []
  const exitCodes: Array<number | undefined> = []
  const origStdoutWrite = process.stdout.write.bind(process.stdout)
  const origStderrWrite = process.stderr.write.bind(process.stderr)
  const origExit = process.exit

  process.stdout.write = ((chunk, ...rest) => {
    const text =
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    if (text.startsWith('::add-mask::')) {
      stdout.push(text)
      return true
    }
    return (origStdoutWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
  }) as typeof process.stdout.write

  process.stderr.write = ((chunk, ...rest) => {
    const text =
      typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
    if (text.startsWith('[mint-app-token]')) {
      stderr.push(text)
      return true
    }
    return (origStderrWrite as (...args: unknown[]) => boolean)(chunk, ...rest)
  }) as typeof process.stderr.write

  process.exit = ((code?: number) => {
    exitCodes.push(code)
    if (options.throwOnExit !== false) {
      throw new ExitError(code)
    }
  }) as typeof process.exit

  try {
    await fn({ exitCodes, stderr, stdout })
  } finally {
    process.stdout.write = origStdoutWrite
    process.stderr.write = origStderrWrite
    process.exit = origExit
    mockState.httpsHandler = undefined
  }
}

const ENV_KEYS = [
  'CREDENTIAL_ROLE',
  'INSPECT_PERMISSIONS',
  'CLIENT_ID',
  'APP_PRIVATE_KEY',
  'PULK_CHECK_CLIENT_ID',
  'PULK_CHECK_APP_PRIVATE_KEY',
  'PULK_PR_CLIENT_ID',
  'PULK_PR_APP_PRIVATE_KEY',
  'PULK_RELEASE_CLIENT_ID',
  'PULK_RELEASE_APP_PRIVATE_KEY',
  'OWNER',
  'REPOSITORIES',
  'PERMISSIONS',
  'GITHUB_OUTPUT',
] as const

async function withEnv(
  overrides: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const saved = new Map<string, string | undefined>()
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key])
    delete process.env[key]
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  try {
    await fn()
  } finally {
    for (const [key, value] of saved.entries()) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

test('appCredentialEnvironment and appInstallationPermissionMetadata support check role and actions_variables', () => {
  assert.deepEqual(mod.appCredentialEnvironment('check'), {
    __proto__: null,
    clientId: 'PULK_CHECK_CLIENT_ID',
    privateKey: 'PULK_CHECK_APP_PRIVATE_KEY',
  })
  assert.throws(
    () => mod.appCredentialEnvironment('admin'),
    /App credential role is invalid/,
  )

  assert.deepEqual(
    mod.appInstallationPermissionMetadata({
      app_id: 42,
      app_slug: 'aiahpkg-check-bot',
      id: 99,
      permissions: {
        actions_variables: 'read',
        administration: 'read',
        metadata: 'read',
        unknown_key: 'write',
      },
      repository_selection: 'selected',
    }),
    {
      appId: 42,
      installationId: 99,
      permissions: {
        actions_variables: 'read',
        administration: 'read',
        metadata: 'read',
      },
      repositoryAccessVerified: false,
      repositorySelection: 'selected',
      slug: 'aiahpkg-check-bot',
    },
  )
})

test('runAppInstallationMinter mints read-only check token for CREDENTIAL_ROLE=check and standard mode', async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-check-mint-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const outputFile = path.join(dir, 'github_output')

  await withCapturedIO({}, async ({ stdout }) => {
    await withEnv(
      {
        APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
        CLIENT_ID: 'Iv1.checkclient',
        GITHUB_OUTPUT: outputFile,
        OWNER: 'aiahpkg',
        PERMISSIONS: '{"actions_variables":"read","administration":"read"}',
        REPOSITORIES: 'aiah',
      },
      async () => {
        mockState.httpsHandler = req => {
          if (req.options['method'] === 'GET') {
            assert.equal(req.options['path'], '/orgs/aiahpkg/installation')
            return {
              response: {
                chunks: [
                  JSON.stringify({
                    app_id: 77,
                    app_slug: 'aiahpkg-check-bot',
                    id: 88,
                    permissions: {
                      actions_variables: 'read',
                      administration: 'read',
                      metadata: 'read',
                    },
                  }),
                ],
                statusCode: 200,
              },
            }
          }
          assert.equal(req.options['method'], 'POST')
          assert.equal(
            req.options['path'],
            '/app/installations/88/access_tokens',
          )
          assert.deepEqual(JSON.parse(req.body), {
            permissions: {
              actions_variables: 'read',
              administration: 'read',
            },
            repositories: ['aiah'],
          })
          return {
            response: {
              chunks: [JSON.stringify({ token: 'ghs_check_secret' })],
              statusCode: 201,
            },
          }
        }

        await mod.runAppInstallationMinter()

        assert.deepEqual(stdout, ['::add-mask::ghs_check_secret\n'])
        assert.equal(
          readFileSync(outputFile, 'utf8'),
          'token=ghs_check_secret\napp-id=77\ninstallation-id=88\nslug=aiahpkg-check-bot\n',
        )
      },
    )
  })

  const roleOutput = path.join(dir, 'check_role_output')
  await withCapturedIO({}, async ({ stdout }) => {
    await withEnv(
      {
        CREDENTIAL_ROLE: 'check',
        GITHUB_OUTPUT: roleOutput,
        OWNER: 'aiahpkg',
        PERMISSIONS: '{"actions_variables":"read","administration":"read"}',
        REPOSITORIES: 'aiah',
        PULK_CHECK_APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
        PULK_CHECK_CLIENT_ID: 'Iv1.checkrole',
      },
      async () => {
        mockState.httpsHandler = req => {
          if (req.options['method'] === 'GET') {
            return {
              response: {
                chunks: [
                  JSON.stringify({
                    app_id: 11,
                    app_slug: 'aiahpkg-check-bot',
                    id: 22,
                    permissions: {
                      actions_variables: 'read',
                      administration: 'read',
                      metadata: 'read',
                    },
                  }),
                ],
                statusCode: 200,
              },
            }
          }
          assert.deepEqual(JSON.parse(req.body), {
            permissions: {
              actions_variables: 'read',
              administration: 'read',
            },
            repositories: ['aiah'],
          })
          return {
            response: {
              chunks: [JSON.stringify({ token: 'ghs_check_local' })],
              statusCode: 201,
            },
          }
        }

        await mod.runAppInstallationMinter()
        assert.deepEqual(stdout, [])
        assert.equal(
          readFileSync(roleOutput, 'utf8'),
          'token=ghs_check_local\napp-id=11\ninstallation-id=22\nslug=aiahpkg-check-bot\n',
        )
      },
    )
  })
})

test('runAppInstallationMinter rejects missing actions_variables grant in preflight', async () => {
  await withCapturedIO({}, async ({ stderr }) => {
    await withEnv(
      {
        APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
        CLIENT_ID: 'Iv1.checkclient',
        OWNER: 'aiahpkg',
        PERMISSIONS: '{"actions_variables":"read","administration":"read"}',
        REPOSITORIES: 'aiah',
      },
      async () => {
        await assert.rejects(
          () =>
            mod.runAppInstallationMinter(async () => ({
              body: JSON.stringify({
                app_slug: 'aiahpkg-check-bot',
                id: 9,
                permissions: { administration: 'read', metadata: 'read' },
              }),
              status: 200,
            })),
          ExitError,
        )
        assert.match(
          stderr.join(''),
          /Saw: actions_variables = <not granted>; wanted read\./,
        )
      },
    )
  })
})

test('CLI entry IIFE runs main when invoked as entry script and formats thrown values', async () => {
  assert.match(initStderr.join(''), /\[mint-app-token\]/)
  const workerCases: Array<{ expected: RegExp; thrownExpr: string }> = [
    { expected: /check-minter-boom/, thrownExpr: 'new Error("check-minter-boom")' },
    { expected: /Unknown error/, thrownExpr: 'new Error("")' },
    { expected: /Unknown error/, thrownExpr: 'null' },
    { expected: /Unknown error/, thrownExpr: 'undefined' },
    { expected: /Unknown error/, thrownExpr: '""' },
    { expected: /Unknown error/, thrownExpr: '{}' },
    { expected: /string failure/, thrownExpr: '"string failure"' },
  ]
  await Promise.all(
    workerCases.map(
      ({ expected, thrownExpr }) =>
        new Promise<void>((resolve, reject) => {
          const workerCode = `
            import crypto from 'node:crypto'
            import { parentPort, workerData } from 'node:worker_threads'
            process.argv[1] = workerData.targetPath
            process.env.CLIENT_ID = 'Iv1.test'
            process.env.APP_PRIVATE_KEY = 'unused'
            process.env.OWNER = 'acme'
            process.env.REPOSITORIES = 'repo-one'
            crypto.createSign = () => { throw (${thrownExpr}) }
            const stderr = []
            process.stderr.write = chunk => {
              stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
              return true
            }
            process.exit = code => {
              parentPort.postMessage({ code, stderr: stderr.join('') })
            }
            await import(workerData.targetUrl)
          `
          const worker = new Worker(workerCode, {
            eval: true,
            workerData: { targetPath: TARGET_PATH, targetUrl: TARGET_URL },
          })
          worker.on('message', (msg: { code: number; stderr: string }) => {
            try {
              assert.equal(msg.code, 1)
              assert.match(msg.stderr, expected)
              resolve()
            } catch (err) {
              reject(err)
            }
          })
          worker.on('error', reject)
        }),
    ),
  )
})

test('check minter helpers, retries, transport errors, and error paths reach 100% coverage', async t => {
  assert.equal(mod.parsePermissions(undefined), undefined)
  assert.equal(mod.parsePermissions('   '), undefined)
  assert.throws(
    () => mod.parsePermissions('{bad'),
    /PERMISSIONS is not valid JSON/,
  )
  for (const raw of ['null', '[]', '123', '{}']) {
    assert.throws(
      () => mod.parsePermissions(raw),
      /PERMISSIONS must be a non-empty JSON object/,
    )
  }

  assert.throws(() => mod.parseRepositories(undefined), /Saw: a blank value/)
  assert.throws(
    () => mod.parseRepositories(' , \n , '),
    /Saw: no repository names/,
  )

  assert.equal(mod.formatAppPermissionLabel('pull_requests'), 'Pull requests')
  assert.deepEqual(mod.findMissingAppPermissions(undefined), [])
  assert.deepEqual(
    mod.findMissingAppPermissions({
      granted: { contents: 'read', unknown_have: 'weird' },
      requested: {
        actions: 'read',
        contents: 'write',
        pull_requests: 'admin',
        unknown_want: 'custom',
      },
    }),
    [
      { granted: undefined, scope: 'actions', wanted: 'read' },
      { granted: 'read', scope: 'contents', wanted: 'write' },
      { granted: undefined, scope: 'pull_requests', wanted: 'admin' },
    ],
  )
  assert.match(
    mod.formatAppPermissionShortfall(undefined),
    /GitHub App installation on {2}does not grant/,
  )
  assert.match(
    mod.formatAppTokenMintFailure({
      installationId: 42,
      owner: 'acme',
      slug: 'pulk-bot',
      status: 502,
    }),
    /HTTP 502/,
  )
  assert.match(
    mod.formatAppTokenMintFailure({
      installationId: 42,
      owner: 'acme',
      slug: 'pulk-bot',
      status: 422,
    }),
    /HTTP 422/,
  )
  assert.match(
    mod.formatAppTokenMintFailure({
      installationId: 42,
      owner: 'acme',
      slug: 'pulk-bot',
      status: 403,
    }),
    /HTTP 403/,
  )

  assert.deepEqual(mod.appCredentialEnvironment('pr'), {
    __proto__: null,
    clientId: 'PULK_PR_CLIENT_ID',
    privateKey: 'PULK_PR_APP_PRIVATE_KEY',
  })
  assert.deepEqual(mod.appCredentialEnvironment('release'), {
    __proto__: null,
    clientId: 'PULK_RELEASE_CLIENT_ID',
    privateKey: 'PULK_RELEASE_APP_PRIVATE_KEY',
  })
  assert.equal(mod.appInstallationIdentityOutputs(undefined), '')
  assert.equal(mod.appInstallationIdentityOutputs({ app_id: 0, id: 10 }), '')
  assert.equal(mod.appInstallationIdentityOutputs({ app_id: 5, id: -1 }), '')
  assert.deepEqual(
    mod.appInstallationPermissionMetadata({
      app_id: 0,
      app_slug: 'Invalid Slug!',
      id: 20,
      repository_selection: 'other',
    }),
    {
      permissions: {},
      repositoryAccessVerified: false,
      repositorySelection: undefined,
      slug: undefined,
    },
  )

  let calls = 0
  const retried = await mod.requestAppInstallationToken({
    body: '{}',
    jwt: 'jwt',
    method: 'POST',
    path: '/app/installations/1/access_tokens',
    requestImpl: async () => {
      calls += 1
      return calls < 3
        ? { body: 'err', status: 500 }
        : { body: '{"token":"ok"}', status: 201 }
    },
    sleepImpl: async () => {},
  })
  assert.equal(retried.status, 201)

  const exhausted = await mod.requestAppInstallationToken({
    body: '{}',
    jwt: 'jwt',
    method: 'POST',
    path: '/app/installations/1/access_tokens',
    requestImpl: async () => ({ body: 'down', status: 504 }),
    sleepImpl: async () => {},
  })
  assert.equal(exhausted.status, 504)

  const origSetTimeout = globalThis.setTimeout
  t.after(() => {
    globalThis.setTimeout = origSetTimeout
    mockState.httpsHandler = undefined
  })
  globalThis.setTimeout = ((cb: () => void) => {
    cb()
    return 0 as unknown as ReturnType<typeof setTimeout>
  }) as typeof setTimeout

  let httpsAttempt = 0
  mockState.httpsHandler = () => {
    httpsAttempt += 1
    return httpsAttempt === 1
      ? { response: { chunks: ['retry'], statusCode: 503 } }
      : { response: { chunks: ['{"token":"ok"}'], statusCode: 201 } }
  }
  const viaDefault = await mod.requestAppInstallationToken({
    body: '{}',
    jwt: 'jwt',
    method: 'POST',
    path: '/app/installations/1/access_tokens',
  })
  assert.equal(viaDefault.status, 201)

  mockState.httpsHandler = () => ({
    response: { chunks: ['{}'], statusCode: undefined },
  })
  assert.equal(
    (
      await mod.requestAppInstallationToken({
        jwt: 'jwt',
        method: 'GET',
        path: '/orgs/acme/installation',
      })
    ).status,
    0,
  )

  mockState.httpsHandler = () => ({ triggerTimeout: true })
  await assert.rejects(() =>
    mod.requestAppInstallationToken({
      jwt: 'jwt',
      method: 'GET',
      path: '/orgs/acme/installation',
    }),
  )

  mockState.httpsHandler = () => ({ emitError: new Error('socket reset') })
  await assert.rejects(() =>
    mod.requestAppInstallationToken({
      jwt: 'jwt',
      method: 'GET',
      path: '/orgs/acme/installation',
    }),
  )

  const dir = mkdtempSync(path.join(os.tmpdir(), 'pulk-check-err-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const inspectFile = path.join(dir, 'inspect')
  await withEnv(
    {
      APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
      CLIENT_ID: 'Iv1.test',
      GITHUB_OUTPUT: inspectFile,
      INSPECT_PERMISSIONS: '1',
      OWNER: 'acme',
      REPOSITORIES: 'repo-one',
    },
    async () => {
      await mod.runAppInstallationMinter(async () => ({
        body: JSON.stringify({
          app_id: 1,
          app_slug: 'pulk-bot',
          id: 2,
          permissions: { contents: 'read' },
          repository_selection: 'all',
        }),
        status: 200,
      }))
    },
  )

  await withCapturedIO({}, async () => {
    await withEnv(
      {
        CREDENTIAL_ROLE: 'check',
        OWNER: 'acme',
        PULK_CHECK_APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
        PULK_CHECK_CLIENT_ID: 'Iv1.check',
        REPOSITORIES: 'repo-one',
      },
      async () => {
        await assert.rejects(
          () =>
            mod.runAppInstallationMinter(async () => ({
              body: 'not found',
              status: 404,
            })),
          ExitError,
        )
      },
    )
    await withEnv(
      {
        APP_PRIVATE_KEY: TEST_PRIVATE_KEY,
        CLIENT_ID: 'Iv1.test',
        OWNER: 'acme',
        REPOSITORIES: 'repo-one',
      },
      async () => {
        await assert.rejects(
          () =>
            mod.runAppInstallationMinter(async () => ({
              body: 'forbidden',
              status: 403,
            })),
          ExitError,
        )
        await assert.rejects(
          () =>
            mod.runAppInstallationMinter(async () => ({
              body: '{}',
              status: 200,
            })),
          ExitError,
        )
        mockState.httpsHandler = () => ({
          response: { chunks: ['{}'], statusCode: 422 },
        })
        await assert.rejects(
          () =>
            mod.runAppInstallationMinter(async () => ({
              body: JSON.stringify({ id: 9 }),
              status: 200,
            })),
          ExitError,
        )
        mockState.httpsHandler = () => ({
          response: { chunks: ['{}'], statusCode: 201 },
        })
        await assert.rejects(
          () =>
            mod.runAppInstallationMinter(async () => ({
              body: JSON.stringify({ id: 9 }),
              status: 200,
            })),
          ExitError,
        )
      },
    )
  })
})

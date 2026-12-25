/**
 * One OpenCode server per run, end to end: the gateway's real `launchWork` pipeline and workspace client against the
 * real workspace control API, run holder and V2 proxy, with the real binary. Skipped unless `FRO_BOT_OPENCODE_V2_BIN`
 * names the executable:
 *
 *   FRO_BOT_OPENCODE_V2_BIN=/path/to/opencode bunx vitest run scripts/gateway-workspace-server.e2e.test.ts
 *
 * It lives here and not in a package because it needs both the gateway and the workspace service, which are separate
 * containers: neither package may import the other, and the gateway image could not type-check such an import.
 *
 * Coordination is the real code over an in-memory store. Only checkout preparation, the model provider and the Discord
 * sinks are stand-ins; a sandbox replaces the agent identity and home, and no plugin is installed.
 */

import type {AddressInfo} from 'node:net'
import type {CoordinationConfig, RunState} from '@fro-bot/runtime'
import type {SupervisedStatusRef} from '../apps/workspace-agent/src/opencode-server-v2.js'
import type {BindingsStore} from '../packages/gateway/src/bindings/store.js'
import type {RepoBinding} from '../packages/gateway/src/bindings/types.js'
import type {GatewayLogger} from '../packages/gateway/src/discord/client.js'
import type {SinkThread} from '../packages/gateway/src/discord/streaming.js'
import type {LaunchWorkRequest} from '../packages/gateway/src/execute/launch-types.js'
import type {RunMentionDeps, RunTask} from '../packages/gateway/src/execute/run.js'

import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync} from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {createRun, err, getLockKey, ok, startOpenCodeV2Server, verifyPermissionRules} from '@fro-bot/runtime'
import {serve} from '@hono/node-server'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'

import {prepareKeyFiles} from '../apps/workspace-agent/src/opencode-credentials-v2.js'
import {createOpencodeProxyV2} from '../apps/workspace-agent/src/opencode-proxy-v2.js'
import {createOpencodeRunsV2, prepareRunDatabase} from '../apps/workspace-agent/src/opencode-server-v2.js'
import {createApp} from '../apps/workspace-agent/src/server.js'
import {createApprovalRegistry} from '../packages/gateway/src/approvals/registry.js'
import {abortRegistry} from '../packages/gateway/src/execute/abort-registry.js'
import {createConcurrencyRegistry} from '../packages/gateway/src/execute/concurrency.js'
import {attachOpencodeV2} from '../packages/gateway/src/execute/opencode-attach-v2.js'
import {createChannelQueue} from '../packages/gateway/src/execute/queue.js'
import {recoverStaleRuns} from '../packages/gateway/src/execute/recovery.js'
import {createRepoQuiescenceChecker} from '../packages/gateway/src/execute/repo-quiescence.js'
import {launchWork} from '../packages/gateway/src/execute/run.js'
import {toRuntimeLogger} from '../packages/gateway/src/execute/runtime-logger.js'
import {isRunOwnedByThisProcess} from '../packages/gateway/src/execute/stranded-run-sweep.js'
import {createWorkspaceClient} from '../packages/gateway/src/workspace-api/client.js'

// The gateway places every checkout under /workspace/repos, which a test cannot create: point it at a temporary root.
const e2eCheckouts = vi.hoisted((): {root: string | undefined} => ({root: undefined}))
vi.mock('../packages/gateway/src/workspace-api/client.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../packages/gateway/src/workspace-api/client.js')>()
  return {
    ...actual,
    canonicalWorkspaceTarget: (owner: string, repo: string) => {
      const target = actual.canonicalWorkspaceTarget(owner, repo)
      const {root} = e2eCheckouts
      return target === null || root === undefined
        ? target
        : {...target, directory: `${root}/${target.owner}/${target.repo}`}
    },
  }
})

const BINARY = process.env.FRO_BOT_OPENCODE_V2_BIN
const hasBinary = BINARY !== undefined && BINARY !== '' && existsSync(BINARY)

const GATEWAY_BEARER = 'e2e-gateway-bearer'
/** A prompt containing this is not answered until the test says so, which leaves the turn in flight. */
const HOLD_TEXT = 'HOLD-THE-TURN'
/** A prompt containing this starts the provider's background shell job, then is held like `HOLD_TEXT`. */
const SHELL_TEXT = 'RUN-A-BACKGROUND-JOB'
const ANSWER = 'the service answered'

const cleanups: (() => Promise<void> | void)[] = []

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
})

const silentLogger: GatewayLogger = {debug: () => {}, info: () => {}, warn: () => {}, error: () => {}}
/** The workspace service's logger takes the message first. */
const workspaceLogger = {info: () => {}, warn: () => {}, error: () => {}}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms)
  })
}

async function until(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(100)
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** An OpenAI-compatible provider: one plain answer per request, given for a held prompt only by `answerHeld`. */
async function startProvider() {
  let requests = 0
  let held: (() => void)[] = []
  let shellCommand = ''
  const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
    `data: ${JSON.stringify({
      id: 'c',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture-model',
      choices: [{index: 0, delta, finish_reason: finish}],
      ...(finish === null ? {} : {usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15}}),
    })}\n\n`
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (data: Buffer) => chunks.push(data))
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, {'content-type': 'application/json'})
        res.end(JSON.stringify({object: 'list', data: [{id: 'fixture-model', object: 'model'}]}))
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: unknown[]
        messages?: {role: string}[]
      }
      const asked = JSON.stringify((body.messages ?? []).filter(message => message.role === 'user'))
      // A request without tools is a title generation: it is answered and not counted.
      if ((body.tools?.length ?? 0) > 0) requests += 1
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'})
      res.write(chunk({role: 'assistant', content: ''}))
      const answer = (): void => {
        res.write(chunk({content: ANSWER}))
        res.write(chunk({}, 'stop'))
        res.end('data: [DONE]\n\n')
      }
      const shellRan = (body.messages ?? []).some(message => message.role === 'tool')
      if ((body.tools?.length ?? 0) > 0 && asked.includes(SHELL_TEXT) && !shellRan) {
        const args = JSON.stringify({command: shellCommand, background: true})
        res.write(
          chunk({
            tool_calls: [{index: 0, id: 'call_shell', type: 'function', function: {name: 'shell', arguments: args}}],
          }),
        )
        res.write(chunk({}, 'tool_calls'))
        res.end('data: [DONE]\n\n')
        return
      }
      if ((body.tools?.length ?? 0) > 0 && (asked.includes(HOLD_TEXT) || asked.includes(SHELL_TEXT))) held.push(answer)
      else answer()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  const {port} = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests: () => requests,
    /** The command `SHELL_TEXT` runs as a background job. */
    backgroundShell: (command: string) => {
      shellCommand = command
    },
    /** Answer every held request still open. */
    answerHeld: () => {
      const answers = held
      held = []
      for (const answer of answers) answer()
    },
  }
}

function createCheckout(directory: string): void {
  mkdirSync(directory, {recursive: true})
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@x',
  }
  writeFileSync(path.join(directory, 'a.txt'), 'hello\n')
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '.'],
    ['commit', '-qm', 'init'],
  ]) {
    execFileSync('git', args, {cwd: directory, env})
  }
}

function sandboxEnv(root: string): NodeJS.ProcessEnv {
  const home = path.join(root, 'home')
  const dir = (name: string): string => {
    const created = path.join(home, name)
    mkdirSync(created, {recursive: true})
    return created
  }
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: dir('config'),
    XDG_DATA_HOME: dir('data'),
    XDG_CACHE_HOME: dir('cache'),
    XDG_STATE_HOME: dir('state'),
    TMPDIR: dir('tmp'),
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  }
}

async function startWorkspaceService() {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'gateway-workspace-e2e-')))
  cleanups.push(() => rmSync(root, {recursive: true, force: true}))
  const reposRoot = path.join(root, 'repos')
  for (const name of ['widget', 'gadget']) createCheckout(path.join(reposRoot, 'acme', name))
  e2eCheckouts.root = reposRoot

  const env = sandboxEnv(root)
  const provider = await startProvider()
  const statusRef: SupervisedStatusRef = {status: 'starting'}
  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0
  const pids: number[] = []

  const runs = createOpencodeRunsV2({
    rootDir: reposRoot,
    logger: workspaceLogger,
    statusRef,
    binaryPath: BINARY,
    parentEnv: {},
    readyTimeoutMs: 60_000,
    deps: {
      resolveBundledSkillsDirs: async () => [],
      readAuthBlob: () => null,
      readSpawnConfig: () => ({model: 'fake/fixture-model', authenticatedProviders: ['fake']}),
      clearLeftovers: async () => {},
      prepareDatabase: async () => prepareRunDatabase({baseDir: path.join(root, 'db'), uid, gid}),
      prepareKeyFiles: async entries =>
        prepareKeyFiles({entries, logger: workspaceLogger, baseDir: path.join(root, 'keys'), uid, gid}),
      // With no plugin to wait for, the gate can read the rules before the server has applied the config.
      verifyRules: async (...args) => {
        let result = await verifyPermissionRules(...args)
        for (let attempt = 0; attempt < 40 && !result.success; attempt++) {
          await sleep(250)
          result = await verifyPermissionRules(...args)
        }
        return result
      },
      startServer: async (options, log) => {
        const sandboxed = {
          ...options,
          env: {...options.env, ...env, OPENCODE_DB: options.env?.OPENCODE_DB},
          expectedPluginIds: [],
          config: {
            ...(options.config as Record<string, unknown>),
            plugins: [],
            share: 'disabled',
            provider: {
              fake: {
                npm: '@ai-sdk/openai-compatible',
                name: 'Fake',
                options: {baseURL: provider.baseURL, apiKey: 'fake-e2e-key-not-a-credential'},
                models: {'fixture-model': {name: 'Fixture', tool_call: true, limit: {context: 100_000, output: 8000}}},
              },
            },
            model: 'fake/fixture-model',
          },
        }
        delete (sandboxed as {uid?: number}).uid
        delete (sandboxed as {gid?: number}).gid
        const started = await startOpenCodeV2Server(sandboxed, log)
        if (started.success) pids.push(started.data.pid)
        return started
      },
    },
  })

  const proxy = createOpencodeProxyV2({
    token: GATEWAY_BEARER,
    logger: workspaceLogger,
    resolveRun: runId => runs.target(runId),
  })
  await proxy.listen(0, '127.0.0.1')
  const app = createApp({
    auth: {kind: 'bearer', token: GATEWAY_BEARER},
    logger: workspaceLogger,
    opencodeRuns: runs,
    opencodeStatus: statusRef,
    proxyListening: {listening: true},
    opencodeVersion: '2.6.6',
  })
  let controlPort = 0
  const control = await new Promise<ReturnType<typeof serve>>(resolve => {
    const server = serve({fetch: app.fetch, port: 0, hostname: '127.0.0.1'}, info => {
      controlPort = info.port
      resolve(server)
    })
  })
  cleanups.push(async () => {
    await runs.close()
    proxy.server.closeAllConnections()
    await proxy.close()
    control.close()
  })
  await runs.open()

  const client = createWorkspaceClient({baseUrl: `http://127.0.0.1:${controlPort}`, token: GATEWAY_BEARER})
  const proxyUrl = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`
  return {client, proxyUrl, pids, provider, runs}
}

type Service = Awaited<ReturnType<typeof startWorkspaceService>>

/** The coordination object store, in memory, with the conditional writes the real one has. */
function createStore() {
  const objects = new Map<string, {data: string; etag: string}>()
  let version = 0
  const write = (key: string, data: string): string => {
    version += 1
    const etag = `etag-${version}`
    objects.set(key, {data, etag})
    return etag
  }
  const config: CoordinationConfig = {
    storeAdapter: {
      upload: async () => ok(undefined),
      download: async () => ok(undefined),
      list: async (prefix: string) => ok([...objects.keys()].filter(key => key.startsWith(prefix))),
      getObject: async (key: string) => {
        const found = objects.get(key)
        return found === undefined ? err(new Error('NoSuchKey')) : ok({...found})
      },
      conditionalPut: async (key: string, data: string, options: {ifNoneMatch?: string; ifMatch?: string}) => {
        const found = objects.get(key)
        if (options.ifNoneMatch === '*' && found !== undefined) return err(new Error('precondition failed'))
        if (options.ifMatch !== undefined && options.ifMatch !== found?.etag) {
          return err(new Error('precondition failed'))
        }
        return ok({etag: write(key, data)})
      },
      conditionalDelete: async (key: string, options: {ifMatch: string}) => {
        if (objects.get(key)?.etag !== options.ifMatch) return err(new Error('precondition failed'))
        objects.delete(key)
        return ok(undefined)
      },
    },
    storeConfig: {enabled: true, bucket: 'e2e', region: 'us-east-1', prefix: 'fro-bot-state'},
    lockTtlSeconds: 900,
    heartbeatIntervalMs: 30_000,
    staleThresholdMs: 60_000,
    pendingStaleThresholdMs: 30 * 60_000,
  }
  const locks = (): string[] => [...objects.keys()].filter(key => key.includes('/locks/'))
  const runRecords = (): RunState[] =>
    [...objects.entries()]
      .filter(([key]) => key.includes('/runs/'))
      .map(([, value]) => JSON.parse(value.data) as RunState)
  return {config, write, locks, runRecords}
}

function makeGateway(service: Service) {
  const store = createStore()
  const deps: RunMentionDeps = {
    coordinationConfig: store.config,
    identity: 'discord-gateway',
    checkRepoQuiescence: createRepoQuiescenceChecker({
      stopServer: service.client.stopOpencode,
      isRunOwned: isRunOwnedByThisProcess,
      logger: silentLogger,
    }),
    concurrency: createConcurrencyRegistry(3),
    queue: createChannelQueue<RunTask>(),
    attachUrl: service.proxyUrl,
    attachToken: GATEWAY_BEARER,
    runTimeoutMs: 120_000,
    runInactivityTimeoutMs: 60_000,
    botUserId: 'bot-1',
    persona: null,
    logger: silentLogger,
    approvalRegistry: createApprovalRegistry({logger: silentLogger}),
    approvalMode: 'approval-required',
    statusMode: 'typing-only',
    ensureClone: async (owner, repo) => ok(path.join(e2eCheckouts.root as string, owner, repo)),
    update: async () =>
      ok({
        kind: 'ready',
        change: 'unchanged',
        branch: 'main',
        sha: 'a'.repeat(40),
        checkedAt: new Date().toISOString(),
      }),
    previewRecovery: async () => err({kind: 'timeout'}),
    recover: async () => err({kind: 'timeout'}),
    listBackups: async () => err({kind: 'timeout'}),
    recoveryBudgetMs: 600_000,
    readyz: service.client.readyz,
    startOpencode: service.client.startOpencode,
    stopOpencode: service.client.stopOpencode,
  }
  return {deps, store}
}

async function launch(deps: RunMentionDeps, repo: string, promptText: string) {
  const sends: string[] = []
  let buffer = ''
  const request: LaunchWorkRequest = {
    promptText,
    channelId: `channel-${repo}`,
    guildId: undefined,
    surface: 'discord',
    binding: {owner: 'acme', repo, channelId: `channel-${repo}`, workspacePath: '/unused'} as RepoBinding,
    requester: {kind: 'discord-user', userId: 'user-1'},
    statusSink: {
      setReaction: () => {},
      setBusy: () => {},
      noteActivity: () => {},
      resolveToAnswer: async () => ({transition: 'delegated'}),
      resolveToFailure: async () => ({transition: 'delegated'}),
      dispose: async () => {},
    } as unknown as LaunchWorkRequest['statusSink'],
    replySink: {
      send: async (_target: string, options: {content?: string}) => {
        sends.push(options.content ?? '')
        return {success: true, data: undefined}
      },
      append: (text: string) => {
        buffer += text
      },
      flush: async () => ({kind: 'sent', charCount: buffer.length}),
      buffered: () => buffer,
      hasVisibleOutput: () => false,
      markVisibleOutputSent: () => {},
      markVisibleOutputPending: () => () => {},
    },
  }
  const admission = await launchWork(request, deps)
  if (!admission.accepted) throw new Error(`not admitted: ${admission.reason}`)
  return {runId: admission.runId, done: admission.runPromise ?? Promise.resolve(), sends, answer: () => buffer}
}

describe.skipIf(!hasBinary)('one server per run: the gateway against the real workspace service', () => {
  let service: Service

  beforeAll(async () => {
    service = await startWorkspaceService()
  }, 120_000)

  it('runs on two repositories at once and leaves no server behind', async () => {
    // #given
    const {deps, store} = makeGateway(service)
    const before = service.pids.length
    const requests = service.provider.requests()

    // #when both turns are in flight, neither answered
    const widget = await launch(deps, 'widget', HOLD_TEXT)
    const gadget = await launch(deps, 'gadget', HOLD_TEXT)
    await until(() => service.provider.requests() >= requests + 2, 'both model requests')

    // #then two servers exist at the same moment, each serving its run
    const pids = service.pids.slice(before)
    expect(pids).toHaveLength(2)
    expect(pids.filter(isProcessAlive)).toEqual(pids)
    expect(service.runs.target(widget.runId)).toMatchObject({kind: 'ready'})
    expect(service.runs.target(gadget.runId)).toMatchObject({kind: 'ready'})

    // #when
    service.provider.answerHeld()
    await Promise.all([widget.done, gadget.done])

    // #then both answered; the servers and the locks are gone
    expect(widget.answer()).toContain(ANSWER)
    expect(gadget.answer()).toContain(ANSWER)
    expect(pids.filter(isProcessAlive)).toEqual([])
    expect(service.runs.target(widget.runId)).toEqual({kind: 'unknown'})
    expect(service.runs.target(gadget.runId)).toEqual({kind: 'unknown'})
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['COMPLETED', 'COMPLETED'])
  }, 90_000)

  it('fails the run with a message when its server dies mid-turn, and the next run works', async () => {
    // #given a turn in flight, with the event stream open
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const run = await launch(deps, 'widget', HOLD_TEXT)
    await until(() => service.provider.requests() > requests, 'the model request')

    // #when
    process.kill(service.pids.at(-1) as number, 'SIGKILL')
    await run.done

    // #then
    expect(run.sends).toContainEqual(expect.stringContaining('OpenCode stopped unexpectedly'))
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    const next = await launch(deps, 'widget', 'say hello')
    await next.done
    expect(next.answer()).toContain(ANSWER)
  }, 90_000)

  // Nothing stops a shell for a server that was killed: its own teardown has to, before the lock lets another run in.
  it('leaves no shell behind when only its server is killed: the job writes nothing once the lock is free', async () => {
    // #given a turn in flight with a background job that writes a marker after a delay
    const {deps, store} = makeGateway(service)
    const checkout = path.join(e2eCheckouts.root as string, 'acme', 'widget')
    const started = path.join(checkout, 'shell-started')
    const marker = path.join(checkout, 'shell-marker')
    const delayMs = 8_000
    service.provider.backgroundShell(`touch ${started} && sleep ${delayMs / 1000} && touch ${marker}`)
    const requests = service.provider.requests()
    const run = await launch(deps, 'widget', SHELL_TEXT)
    // The model is asked again once the shell tool has returned, with the job still running.
    await until(() => service.provider.requests() >= requests + 2 && existsSync(started), 'the background job')

    // #when only the server is killed, not its process group
    process.kill(service.pids.at(-1) as number, 'SIGKILL')
    await run.done
    expect(store.locks()).toEqual([])
    expect(existsSync(marker)).toBe(false)
    await sleep(delayMs + 2_000)

    // #then
    expect(existsSync(marker)).toBe(false)
  }, 90_000)

  it('stops the server of a run cancelled mid-turn', async () => {
    // #given
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const run = await launch(deps, 'widget', HOLD_TEXT)
    await until(() => service.provider.requests() > requests, 'the model request')
    const pid = service.pids.at(-1) as number

    // #when
    abortRegistry.abort(run.runId, 'operator cancel')
    await run.done

    // #then
    expect(isProcessAlive(pid)).toBe(false)
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['CANCELLED'])
  }, 90_000)

  it('stops the server of a run cancelled while it is starting', async () => {
    // #given — cancelled shortly after the start is sent, before the server is ready
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const before = service.pids.length
    let runId = ''
    const cancelling: RunMentionDeps = {
      ...deps,
      startOpencode: async request => {
        const pending = deps.startOpencode(request)
        setTimeout(() => abortRegistry.abort(runId, 'operator cancel'), 100)
        return pending
      },
    }

    // #when
    const run = await launch(cancelling, 'widget', 'say hello')
    runId = run.runId
    await run.done

    // #then — no turn ran
    expect(service.provider.requests()).toBe(requests)
    expect(service.pids.slice(before).filter(isProcessAlive)).toEqual([])
    expect(service.runs.target(run.runId)).toEqual({kind: 'unknown'})
    expect(store.locks()).toEqual([])
    expect(store.runRecords().map(record => record.phase)).toEqual(['CANCELLED'])
  }, 90_000)

  it('stopping an old run again leaves a newer run of the same repository alone', async () => {
    // #given an old run that was started and stopped, and a newer one now running
    const {client} = service
    expect((await client.startOpencode({owner: 'acme', repo: 'widget', runId: 'run-old'})).success).toBe(true)
    expect(await client.stopOpencode('run-old')).toEqual(ok('stopped'))
    expect((await client.startOpencode({owner: 'acme', repo: 'widget', runId: 'run-new'})).success).toBe(true)
    const newPid = service.pids.at(-1) as number

    // #when
    const again = await client.stopOpencode('run-old')

    // #then
    expect(again).toEqual(ok('none'))
    expect(isProcessAlive(newPid)).toBe(true)
    expect(await client.stopOpencode('run-new')).toEqual(ok('stopped'))
    expect(isProcessAlive(newPid)).toBe(false)
  }, 90_000)

  it('after a gateway restart stops the dead run’s server, tells its thread once, and takes the next run', async () => {
    // #given what a gateway that died mid-turn leaves behind: a server with a turn in flight, a stale record and an
    // expired lock
    const {deps, store} = makeGateway(service)
    const requests = service.provider.requests()
    const directory = path.join(e2eCheckouts.root as string, 'acme', 'widget')
    expect((await service.client.startOpencode({owner: 'acme', repo: 'widget', runId: 'run-dead'})).success).toBe(true)
    const pid = service.pids.at(-1) as number
    const dead = attachOpencodeV2(service.proxyUrl, GATEWAY_BEARER, 'run-dead')
    const session = await dead.createSession({directory})
    if (!session.success) throw new Error('no session')
    await dead.prompt({sessionId: session.data.id, text: HOLD_TEXT, directory})
    await until(() => service.provider.requests() > requests, 'the model request')
    const longAgo = '2020-01-01T00:00:00.000Z'
    await createRun(
      store.config,
      'discord-gateway',
      'acme/widget',
      {
        run_id: 'run-dead',
        surface: 'discord',
        thread_id: 'thread-dead',
        entity_ref: 'acme/widget',
        phase: 'EXECUTING',
        started_at: longAgo,
        last_heartbeat: longAgo,
        holder_id: 'discord-gateway',
        details: {},
      },
      toRuntimeLogger(silentLogger),
    )
    const lockKey = getLockKey(store.config, 'acme/widget')
    if (!lockKey.success) throw lockKey.error
    store.write(
      lockKey.data,
      JSON.stringify({
        repo: 'acme/widget',
        holder_id: 'discord-gateway',
        surface: 'discord',
        acquired_at: longAgo,
        ttl_seconds: 900,
        run_id: 'run-dead',
      }),
    )
    const thread = {send: vi.fn(async (_content: unknown) => ({}))}
    const recoverDeps = {
      coordinationConfig: store.config,
      identity: 'discord-gateway',
      bindingsStore: {listBindings: async () => ok([{owner: 'acme', repo: 'widget'}])} as unknown as BindingsStore,
      resolveThread: async () => thread as unknown as SinkThread,
      checkRepoQuiescence: deps.checkRepoQuiescence,
      logger: silentLogger,
    }

    // #when
    await recoverStaleRuns(recoverDeps)
    await recoverStaleRuns(recoverDeps)

    // #then
    expect(isProcessAlive(pid)).toBe(false)
    expect(thread.send).toHaveBeenCalledOnce()
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    const next = await launch(deps, 'widget', 'say hello')
    await next.done
    expect(next.answer()).toContain(ANSWER)
    expect(store.locks()).toEqual([])
  }, 90_000)
})

// Each test closes its workspace for good, so each has its own. Only the run holder closes: the control server stays
// up, as it does in the real service until its servers are stopped.
describe.skipIf(!hasBinary)('the workspace shuts down first, before the gateway has heard anything', () => {
  const INTERRUPTED = 'interrupted because the service is restarting'

  it('during a turn: the thread reads that the service is restarting, and the lock is released', async () => {
    // #given a turn in flight
    const service = await startWorkspaceService()
    const {deps, store} = makeGateway(service)
    const run = await launch(deps, 'widget', HOLD_TEXT)
    await until(() => service.provider.requests() > 0, 'the model request')

    // #when
    await service.runs.close()
    await run.done

    // #then
    expect(run.sends).toContainEqual(expect.stringContaining(INTERRUPTED))
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    expect(store.runRecords()[0]?.details).not.toHaveProperty('failureKind')
    expect(store.locks()).toEqual([])
  }, 120_000)

  it('during a start: the thread reads the same, and nothing is held', async () => {
    // #given a workspace that closes shortly after the start is sent, before the server is ready
    const service = await startWorkspaceService()
    const {deps, store} = makeGateway(service)
    const closing: RunMentionDeps = {
      ...deps,
      startOpencode: async request => {
        const pending = deps.startOpencode(request)
        setTimeout(() => {
          // eslint-disable-next-line no-void
          void service.runs.close()
        }, 100)
        return pending
      },
    }

    // #when
    const run = await launch(closing, 'widget', 'say hello')
    await run.done

    // #then no turn ran
    expect(service.provider.requests()).toBe(0)
    expect(run.sends).toContainEqual(expect.stringContaining(INTERRUPTED))
    expect(store.runRecords().map(record => record.phase)).toEqual(['FAILED'])
    expect(store.runRecords()[0]?.details).not.toHaveProperty('failureKind')
    expect(store.locks()).toEqual([])
  }, 120_000)
})

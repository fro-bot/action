/**
 * End-to-end: the V2 run loop against the real stock OpenCode v2.2.0 binary and a scripted provider. Skipped unless
 * `FRO_BOT_OPENCODE_V2_BIN` names the executable.
 *
 * The binary must be the pinned stock release, verified against `packages/runtime/src/shared/opencode-v2-pin.json`
 * (`assets["opencode-darwin-arm64.zip"]` for the zip it came from) before use:
 *
 *   FRO_BOT_OPENCODE_V2_BIN=/path/to/opencode bun run test packages/gateway/src/execute/run-core-v2.e2e
 *
 * One prompt runs through to completion with a Code Mode `execute` call whose inner call raises an approval; the test
 * answers it through the same reply route the gateway uses (`permission-reply-v2.ts`), so a wrong route, a wrong key or
 * a stream that never connects fails here and not in a fixture.
 *
 * Two more runs background a short `shell` job (bgshell probes p20 and p22): one completes after the job's notice and
 * the root turn it wakes, with the job's marker written; the other hits the wall-clock deadline while draining, and the
 * server stop that follows kills the job before it can write its marker.
 *
 * A run on the workspace's own config has a Code Mode script start an `agent()` child, which outlasts the inactivity
 * window and raises an approval: the run waits for it, routes the approval, and keeps its text out of the reply.
 *
 * A last group pins fro-bot/agent#1990 against the real server: an operator's Always is kept for the run and never
 * reaches the server's saved-permission store, so the next run on the same directory is asked again.
 */

import type {AddressInfo} from 'node:net'
import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import type {PermissionCoordinator, PermissionRequest} from '../approvals/coordinator.js'
import type {GatewayLogger} from '../discord/client.js'

import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {
  buildWorkspaceConfigV2,
  createOwnershipLedger,
  createRemoteOpenCodeV2Client,
  mapV2Event,
  startOpenCodeV2Server,
  WORKSPACE_TRACING_HOST,
} from '@fro-bot/runtime'
import {SUBAGENT_NOTICE_ENQUEUED_FRAME} from '@fro-bot/runtime/event-v2-fixtures'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'

import {createPermissionCoordinator} from '../approvals/coordinator.js'
import {createApprovalRegistry} from '../approvals/registry.js'
import {createRunGrants, scopeAlwaysToRun} from '../approvals/run-grants.js'
import {toOperatorWaitReason} from '../operator-contract/wait-reason.js'
import {createPostReplyFactoryV2, OPERATOR_REJECT_MESSAGE_V2} from './permission-reply-v2.js'
import {RunCoreError} from './run-core-shared.js'
import {makeCoordinator, makeLogger, makeSink} from './run-core-v2.fixture.js'
import {runOpenCodeCoreV2} from './run-core-v2.js'
import {toRuntimeLogger} from './runtime-logger.js'
import {getWaitReason, onWaitReasonChange} from './wait-reason-registry.js'

const BINARY = process.env.FRO_BOT_OPENCODE_V2_BIN
const hasBinary = BINARY !== undefined && BINARY !== '' && existsSync(BINARY)

const FINAL_TEXT = 'worktree removed, all done'
const SHELL_STARTED_TEXT = 'background job started'
const SHELL_DONE_TEXT = 'background job reported back'
const EXECUTE_CODE =
  "const made = await tools.opencode.worktree_create({name: 'e2e-wt'}); " +
  "const dir = typeof made === 'string' ? JSON.parse(made).directory : made.directory; " +
  'return await tools.opencode.worktree_remove({directory: dir})'
const EXECUTE_CALL = {name: 'execute', args: {code: EXECUTE_CODE}} as const

/** One model turn: a single tool call, or plain text that ends the turn. */
type Turn = {
  /** How long the model takes to answer this turn. */
  readonly delayMs?: number
} & (
  {readonly tool: {readonly name: string; readonly args: Readonly<Record<string, unknown>>}} | {readonly text: string}
)

/** The slice of an OpenAI-compatible chat request a router can look at. */
interface ChatRequest {
  readonly messages: readonly {readonly role: string; readonly content?: unknown}[]
}

/** Picks the turn for one chat request that carries tools (the request counts include this one). */
type TurnRouter = (request: ChatRequest, toolRequests: number) => Turn

interface ScriptedProvider {
  readonly baseURL: string
  readonly requests: () => number
  readonly stop: () => Promise<void>
}

function sse(delta: Record<string, unknown>, finish: string | null = null): string {
  return `data: ${JSON.stringify({
    id: 'c',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fixture-model',
    choices: [{index: 0, delta, finish_reason: finish}],
    ...(finish === null ? {} : {usage: {prompt_tokens: 10, completion_tokens: 5, total_tokens: 15}}),
  })}\n\n`
}

/**
 * Each chat request WITH tools plays the next scripted turn (the last one repeats). A request without tools (a title
 * generation) gets plain text and does not advance the script.
 */
async function startScriptedProvider(turns: readonly Turn[] | TurnRouter): Promise<ScriptedProvider> {
  let requests = 0
  let toolRequests = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, {'content-type': 'application/json'})
        res.end(JSON.stringify({object: 'list', data: [{id: 'fixture-model', object: 'model'}]}))
        return
      }
      requests += 1
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {tools?: unknown[]} & Partial<ChatRequest>
      const hasTools = (body.tools?.length ?? 0) > 0
      let turn: Turn = {text: FINAL_TEXT}
      if (hasTools) {
        turn =
          typeof turns === 'function'
            ? turns({messages: body.messages ?? []}, toolRequests)
            : (turns[Math.min(toolRequests, turns.length - 1)] ?? {text: FINAL_TEXT})
      }
      if (hasTools) toolRequests += 1
      const call = toolRequests
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'})
      res.write(sse({role: 'assistant', content: ''}))
      setTimeout(() => {
        if ('tool' in turn) {
          res.write(
            sse({
              tool_calls: [
                {
                  index: 0,
                  id: `call_e2e_${call}`,
                  type: 'function',
                  function: {name: turn.tool.name, arguments: JSON.stringify(turn.tool.args)},
                },
              ],
            }),
          )
          res.write(sse({}, 'tool_calls'))
        } else {
          res.write(sse({content: turn.text}))
          res.write(sse({}, 'stop'))
        }
        res.write('data: [DONE]\n\n')
        res.end()
      }, turn.delayMs ?? 0)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests: () => requests,
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function createRepo(root: string): string {
  const repo = path.join(root, 'repo')
  mkdirSync(repo, {recursive: true})
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@x',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@x',
  }
  writeFileSync(path.join(repo, 'a.txt'), 'hello\n')
  for (const args of [
    ['init', '-q', '-b', 'main'],
    ['add', '.'],
    ['commit', '-qm', 'init'],
  ]) {
    execFileSync('git', args, {cwd: repo, env})
  }
  return repo
}

function createEnv(root: string): NodeJS.ProcessEnv {
  const home = path.join(root, 'home')
  const dirs = ['config', 'data', 'cache', 'state', 'tmp'].map(name => {
    const dir = path.join(home, name)
    mkdirSync(dir, {recursive: true})
    return dir
  })
  const [config, data, cache, state, tmp] = dirs
  return {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: state,
    TMPDIR: tmp,
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  }
}

const cleanups: (() => Promise<void> | void)[] = []

afterAll(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
})

interface StockServer {
  readonly repo: string
  readonly provider: ScriptedProvider
  readonly client: ReturnType<typeof createRemoteOpenCodeV2Client>
  /** The loopback base URL and bearer, for a call the gateway never makes (reading the saved-permission store). */
  readonly baseUrl: string
  readonly authorization: string
  readonly shutdown: () => Promise<unknown>
}

/**
 * The stock server at a fresh git repo, with a provider that plays the turns `script` returns (it is given the repo path,
 * so a turn can name a file in it) and edits gated behind an approval.
 */
async function startStockServer(
  script: (repo: string) => readonly Turn[] | TurnRouter,
  permissions: readonly {action: string; resource: string; effect: 'allow' | 'ask' | 'deny'}[] = [
    {action: 'edit', resource: '*', effect: 'ask'},
  ],
  /** Config the server starts from instead of the minimal one, `permissions` included. */
  base?: Readonly<Record<string, unknown>>,
): Promise<StockServer> {
  const root = mkdtempSync(path.join(os.tmpdir(), 'run-core-v2-e2e-'))
  cleanups.push(() => rmSync(root, {recursive: true, force: true}))
  const repo = createRepo(root)
  const provider = await startScriptedProvider(script(repo))
  cleanups.push(provider.stop)
  const started = await startOpenCodeV2Server(
    {
      binaryPath: BINARY as string,
      directory: repo,
      expectedPluginIds: [],
      // Stands in for the workspace service, which is the one launcher of a gateway-facing server.
      tracingHost: WORKSPACE_TRACING_HOST,
      env: createEnv(root),
      timeouts: {agentReadyTimeoutMs: 60_000, pluginGateTimeoutMs: 1500, exitTimeoutMs: 10_000},
      config: {
        ...(base ?? {$schema: 'https://opencode.ai/config.json', autoupdate: false, permissions}),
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
    },
    toRuntimeLogger(makeLogger()),
  )
  expect(started.success).toBe(true)
  if (!started.success) throw new Error('the stock server did not start')
  const server: OpenCodeV2ServerHandle = started.data
  cleanups.push(async () => {
    await server.shutdown()
  })
  const client = createRemoteOpenCodeV2Client({
    baseUrl: server.url,
    headers: {authorization: server.authorizationHeader()},
  })
  return {
    repo,
    provider,
    client,
    baseUrl: server.url,
    authorization: server.authorizationHeader(),
    shutdown: async () => server.shutdown(),
  }
}

/** A coordinator that answers every approval `once` through the same reply route the gateway uses. */
function answeringCoordinator(stock: StockServer): {
  readonly coordinator: PermissionCoordinator
  readonly asked: {requestID: string; permission: string}[]
  readonly replies: string[]
} {
  const postReply = createPostReplyFactoryV2(stock.client)
  const base = makeCoordinator()
  const replies: string[] = []
  const asked: {requestID: string; permission: string}[] = []
  const coordinator: PermissionCoordinator = {
    ...base,
    onPermissionAsked: vi.fn(async (request: PermissionRequest) => {
      asked.push({requestID: request.requestID, permission: request.permission})
      // The same call the Discord decision makes: reply by request id on the asking session.
      const result = await postReply(request.sessionID)(request.requestID, stock.repo, 'once')
      replies.push(result.ok ? 'ok' : (result.error ?? 'failed'))
      return 'once' as const
    }),
  }
  return {coordinator, asked, replies}
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms)
  })
}

describe.skipIf(!hasBinary)('runOpenCodeCoreV2 against the real OpenCode v2.2.0 server', () => {
  it('runs a prompt to completion through a Code Mode call and an approval answered by request id', async () => {
    // #given — the stock server at a git repo, a provider that calls `execute` once, edits gated behind an approval
    const stock = await startStockServer(() => [{tool: EXECUTE_CALL}, {text: FINAL_TEXT}])
    const {coordinator, asked, replies} = answeringCoordinator(stock)
    const sink = makeSink()
    const onActivity = vi.fn()

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'remove the worktree',
      sink,
      signal: AbortSignal.timeout(90_000),
      logger: makeLogger(),
      coordinator,
      onActivity,
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })

    // #then — completed with one reply that carries the model's text, the approval was raised once and answered ok
    expect(sink.text()).toContain(FINAL_TEXT)
    expect(asked).toHaveLength(1)
    expect(replies).toEqual(['ok'])
    expect(onActivity).toHaveBeenCalledWith(expect.stringContaining('worktree'))
    expect(stock.provider.requests()).toBeGreaterThanOrEqual(2)
  }, 120_000)

  it('passes on the title the server generates, from its real session.renamed event', async () => {
    // #given — the provider answers the toolless title request with `FINAL_TEXT`, and the session read carries no title,
    // so only the event on the stream can deliver one
    const reply = 'the reply to the request'
    const stock = await startStockServer(() => [{text: reply}])
    const untitled = await stock.client.createSession({directory: stock.repo})
    if (!untitled.success) throw new Error('session create failed')
    const before = await stock.client.getSession({sessionId: untitled.data.id})
    let rootSessionId = ''
    const client: typeof stock.client = {
      ...stock.client,
      createSession: async input => {
        const created = await stock.client.createSession(input)
        if (created.success) rootSessionId = created.data.id
        return created
      },
      getSession: async input => {
        const read = await stock.client.getSession(input)
        return read.success ? {success: true, data: {...read.data, title: null}} : read
      },
    }
    const sink = makeSink()
    const onSessionTitle = vi.fn()

    // #when
    await runOpenCodeCoreV2({
      client,
      directory: stock.repo,
      promptText: 'fix the login bug',
      sink,
      signal: AbortSignal.timeout(90_000),
      logger: makeLogger(),
      coordinator: makeCoordinator(),
      onSessionTitle,
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })

    // #then
    expect(sink.text()).toContain(reply)
    expect(onSessionTitle).toHaveBeenCalledExactlyOnceWith(FINAL_TEXT)
    // #and the session read the loop falls back to carries the same title
    expect(await stock.client.getSession({sessionId: rootSessionId})).toMatchObject({
      success: true,
      data: {title: FINAL_TEXT},
    })
    // #and an unnamed session has no title to mistake for one
    expect(before).toMatchObject({success: true, data: {title: null}})
  }, 120_000)

  it('waits for a backgrounded shell, completes after its notice and the root turn it wakes, with its marker written', async () => {
    // #given — the model backgrounds a 3 s job that writes a marker, then ends its turn; the notice wakes it again
    let marker = ''
    const stock = await startStockServer(repo => {
      marker = path.join(repo, 'bg-marker.txt')
      return [
        {tool: {name: 'shell', args: {command: `sleep 3 && touch ${marker}`, background: true}}},
        {text: SHELL_STARTED_TEXT},
        {text: SHELL_DONE_TEXT},
      ]
    })
    const ledger = createOwnershipLedger()
    const {coordinator} = answeringCoordinator(stock)
    const sink = makeSink()

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'run the background job',
      sink,
      signal: AbortSignal.timeout(90_000),
      logger: makeLogger(),
      coordinator,
      ownershipLedger: ledger,
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })

    // #then — the run did not end on the first idle: the job finished, its marker is on disk, and the woken turn spoke
    expect(existsSync(marker)).toBe(true)
    expect(sink.text()).toContain(SHELL_STARTED_TEXT)
    expect(sink.text()).toContain(SHELL_DONE_TEXT)
    expect(ledger.snapshot().map(entry => [entry.sessionId.startsWith('shell:sh_'), entry.state])).toEqual([
      [true, 'settled'],
    ])
    expect(await stock.client.listShells({directory: stock.repo})).toEqual({success: true, data: []})
  }, 120_000)

  it('a server stop after the wall-clock deadline kills the backgrounded shell: no marker is written', async () => {
    // #given — a 10 s job, and a deadline that fires once the reply has finished with that job still running. Fired from
    // the loop's own report of it, not a timer: on a loaded machine a timer can beat the model's answer
    const jobMs = 10_000
    let marker = ''
    const stock = await startStockServer(repo => {
      marker = path.join(repo, 'bg-marker.txt')
      return [
        {tool: {name: 'shell', args: {command: `sleep ${jobMs / 1000} && touch ${marker}`, background: true}}},
        {text: SHELL_STARTED_TEXT},
        {text: SHELL_DONE_TEXT},
      ]
    })
    const ledger = createOwnershipLedger()
    const {coordinator} = answeringCoordinator(stock)
    const controller = new AbortController()
    let outstandingAtDeadline: string[] = []
    const logger: GatewayLogger = {
      ...makeLogger(),
      info: (_context, message) => {
        if (message !== 'run-core: root idle with owned work outstanding — draining') return
        outstandingAtDeadline = ledger
          .snapshot()
          .filter(entry => entry.state !== 'settled')
          .map(entry => entry.sessionId)
        // After the loop has begun the drain in this same turn.
        queueMicrotask(() => controller.abort())
      },
    }

    // #when
    const outcome = await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'run the background job',
      sink: makeSink(),
      signal: controller.signal,
      logger,
      coordinator,
      ownershipLedger: ledger,
    }).then(
      () => null,
      (error: unknown) => error,
    )

    // #then — a drain that ran out of time, with the job still running: the core stops nothing itself
    expect(outstandingAtDeadline).toEqual([expect.stringMatching(/^shell:sh_/)])
    expect(outcome).toBeInstanceOf(RunCoreError)
    expect((outcome as RunCoreError).kind).toBe('drain-timeout')
    expect(existsSync(marker)).toBe(false)

    // #when — the run's server is stopped, then long enough for the job to have finished had it been left alone
    await stock.shutdown()
    await sleep(jobMs + 1_000)

    // #then
    expect(existsSync(marker)).toBe(false)
  }, 120_000)
})

describe.skipIf(!hasBinary)('runOpenCodeCoreV2 with a Code Mode `agent()` child', () => {
  it('waits out the child, routes its approval and keeps its text out of the reply', async () => {
    // #given the workspace's config, and a child that takes longer than the window and reads outside the checkout
    const workspace = buildWorkspaceConfigV2({plugins: []}, toRuntimeLogger(makeLogger()))
    if (!workspace.success) throw new Error(workspace.error)
    const stock = await startStockServer(
      repo => {
        const outside = path.join(path.dirname(repo), 'outside.txt')
        writeFileSync(outside, 'outside the checkout\n')
        const childSteps: readonly Turn[] = [
          {tool: {name: 'read', args: {path: 'a.txt'}}},
          {tool: {name: 'read', args: {path: 'a.txt'}}},
          {tool: {name: 'read', args: {path: outside}}},
          {text: 'CHILD ONLY TEXT'},
        ]
        return request => {
          const answered = request.messages.filter(message => message.role === 'tool').length
          if (JSON.stringify(request.messages).includes('started by a Code Mode script')) {
            return {...(childSteps[answered] ?? {text: 'CHILD ONLY TEXT'}), delayMs: 2_500}
          }
          return answered === 0
            ? {tool: {name: 'execute', args: {code: "await agent('Do the child work.'); return 'ok'"}}}
            : {text: FINAL_TEXT}
        }
      },
      [],
      workspace.data.content,
    )
    const {coordinator, asked, replies} = answeringCoordinator(stock)
    const ledger = createOwnershipLedger()
    const sink = makeSink()
    const startedAt = Date.now()

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'delegate the work',
      sink,
      signal: AbortSignal.timeout(90_000),
      logger: makeLogger(),
      coordinator,
      ownershipLedger: ledger,
      inactivityTimeoutMs: 6_000,
      streamSilenceTimeoutMs: 45_000,
    })

    // #then the run outlived the window, one approval was raised and answered, and only the root spoke
    expect(Date.now() - startedAt).toBeGreaterThan(10_000)
    expect(asked.map(request => request.permission)).toEqual(['external_directory'])
    expect(replies).toEqual(['ok'])
    expect(sink.text()).toContain(FINAL_TEXT)
    expect(sink.text()).not.toContain('CHILD ONLY TEXT')
    expect(ledger.snapshot().map(entry => [entry.label, entry.state])).toEqual([['code mode agent', 'settled']])
  }, 120_000)
})

const RM_PERMISSIONS = [{action: 'shell', resource: '*', effect: 'ask'}] as const

/* eslint-disable no-void */
/** A run's coordinator wired as `run.ts` wires it, with an operator who answers every approval with `decision`. */
function operatedRun(stock: StockServer, runId: string, decision: 'always' | 'once') {
  const logger = makeLogger()
  const grants = createRunGrants({logger, runId})
  const upstream = createPostReplyFactoryV2(stock.client)
  const operatorPost = scopeAlwaysToRun(upstream, grants)
  const asked: {requestID: string; permission: string; patterns: readonly string[]; save: readonly string[]}[] = []
  const autoAnswered: string[] = []
  const operatorReplies: string[] = []
  const coordinator = createPermissionCoordinator({
    logger,
    runGrants: {
      grants,
      runId,
      answer: async (request, decision) => {
        autoAnswered.push(request.requestID)
        return upstream(request.sessionID)(request.requestID, stock.repo, decision)
      },
      // These runs ask one at a time, so no open sibling ever needs settling here.
      settleCovered: async () => 'not-found',
    },
    onPending: request => {
      asked.push({
        requestID: request.requestID,
        permission: request.permission,
        patterns: request.patterns,
        save: request.alwaysPatterns ?? [],
      })
      // The operator surface: reply by request id on the asking session, through the scoped factory.
      void operatorPost(request.sessionID)(request.requestID, stock.repo, decision).then(result => {
        operatorReplies.push(result.ok ? 'ok' : (result.error ?? 'failed'))
      })
    },
  })
  return {coordinator, grants, asked, autoAnswered, operatorReplies}
}

async function savedPermissions(stock: StockServer): Promise<unknown[]> {
  // The project id is the session's own (the repo root commit), as the saved store keys it.
  const sessions = await fetch(`${stock.baseUrl}/api/session?directory=${encodeURIComponent(stock.repo)}`, {
    headers: {authorization: stock.authorization},
  })
  const body = (await sessions.json()) as {data?: {projectID?: string}[]}
  const projectID = body.data?.find(session => typeof session.projectID === 'string')?.projectID
  const url = new URL(`${stock.baseUrl}/api/permission/saved`)
  url.searchParams.set('directory', stock.repo)
  expect(projectID).toEqual(expect.any(String))
  url.searchParams.set('projectID', projectID as string)
  const response = await fetch(url, {headers: {authorization: stock.authorization}})
  expect(response.status).toBe(200)
  const saved = (await response.json()) as {data: unknown[]}
  return saved.data
}

describe.skipIf(!hasBinary)('an operator Always against the real OpenCode v2.2.0 server (#1990)', () => {
  it('answers the same run’s later rm itself, saves nothing upstream, and asks again in the next run', async () => {
    // #given — three files, a provider that removes a, then b (run B), then c (run C), edits and shell gated
    const files: Record<'a' | 'b' | 'c', string> = {a: '', b: '', c: ''}
    const stock = await startStockServer(repo => {
      for (const name of ['a', 'b', 'c'] as const) {
        files[name] = path.join(repo, `victim-${name}.txt`)
        writeFileSync(files[name], name)
      }
      return [
        {tool: {name: 'shell', args: {command: `rm ${files.a}`}}},
        {tool: {name: 'shell', args: {command: `rm ${files.b}`}}},
        {text: 'run B done'},
        {tool: {name: 'shell', args: {command: `rm ${files.c}`}}},
        {text: 'run C done'},
      ]
    }, RM_PERMISSIONS)
    const common = {client: stock.client, directory: stock.repo, logger: makeLogger()}

    // #when — run B: the operator picks Always on `rm` of file a
    const runB = operatedRun(stock, 'run_b', 'always')
    const sinkB = makeSink()
    await runOpenCodeCoreV2({
      ...common,
      promptText: 'remove a and b',
      sink: sinkB,
      signal: AbortSignal.timeout(90_000),
      coordinator: runB.coordinator,
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })

    // #then — the second rm in the same run was answered by the gateway, with once, and succeeded
    expect(sinkB.text()).toContain('run B done')
    expect(runB.asked).toHaveLength(1)
    expect(runB.asked[0]?.permission).toBe('bash')
    expect(runB.asked[0]?.save.length).toBeGreaterThan(0)
    expect(runB.operatorReplies).toEqual(['ok'])
    expect(runB.autoAnswered).toHaveLength(1)
    expect(existsSync(files.a)).toBe(false)
    expect(existsSync(files.b)).toBe(false)

    // #when — run B ends the way run.ts ends it
    runB.coordinator.dispose('run ended')
    runB.grants.drop()

    // #then — the server stored no grant for the project, so nothing can leak to another run
    expect(await savedPermissions(stock)).toEqual([])

    // #when — run C, a new session on the same directory, tries `rm` of file c
    const runC = operatedRun(stock, 'run_c', 'once')
    const sinkC = makeSink()
    await runOpenCodeCoreV2({
      ...common,
      promptText: 'remove c',
      sink: sinkC,
      signal: AbortSignal.timeout(90_000),
      coordinator: runC.coordinator,
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })

    // #then — it is asked again, as if Always had never been picked, and only then does the rm run
    expect(runC.asked).toHaveLength(1)
    expect(runC.asked[0]).toMatchObject({permission: 'bash'})
    expect(runC.autoAnswered).toEqual([])
    expect(existsSync(files.c)).toBe(false)
    expect(await savedPermissions(stock)).toEqual([])
  }, 180_000)

  it('control: an always sent upstream does persist a project-wide grant, which is what #1990 reported', async () => {
    // #given — the same script, but the operator's Always goes to the server unchanged
    let victims: string[] = []
    const stock = await startStockServer(repo => {
      victims = ['a', 'b'].map(name => path.join(repo, `control-${name}.txt`))
      for (const victim of victims) writeFileSync(victim, 'x')
      return [
        {tool: {name: 'shell', args: {command: `rm ${victims[0]}`}}},
        {tool: {name: 'shell', args: {command: `rm ${victims[1]}`}}},
        {text: 'control done'},
      ]
    }, RM_PERMISSIONS)
    const asked: string[] = []
    const coordinator = createPermissionCoordinator({
      logger: makeLogger(),
      onPending: request => {
        asked.push(request.requestID)
        void stock.client.replyPermission({
          sessionId: request.sessionID,
          requestId: request.requestID,
          decision: 'always',
        })
      },
    })

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      logger: makeLogger(),
      promptText: 'remove both',
      sink: makeSink(),
      signal: AbortSignal.timeout(90_000),
      coordinator,
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })

    // #then — upstream answered the second rm on its own, and kept a row any later run in the project matches
    expect(asked).toHaveLength(1)
    expect(await savedPermissions(stock)).not.toEqual([])
  }, 180_000)
})

describe.skipIf(!hasBinary)('an operator Reject against the real OpenCode V2 server', () => {
  it('does not run the rm, saves nothing, and lets the run finish with the model told why', async () => {
    // #given — the model asks to rm a file, then answers in text; the router keeps the tool results it was sent back
    let victim = ''
    const toolResults: string[] = []
    const stock = await startStockServer(repo => {
      victim = path.join(repo, 'victim-rejected.txt')
      writeFileSync(victim, 'keep')
      return (request, toolRequests) => {
        if (toolRequests === 0) return {tool: {name: 'shell', args: {command: `rm ${victim}`}}}
        for (const message of request.messages) {
          if (message.role === 'tool') toolResults.push(JSON.stringify(message.content))
        }
        return {text: 'left the file alone'}
      }
    }, RM_PERMISSIONS)

    // #given — the coordinator and registry wired as `run.ts` and the Discord transport wire them
    const logger = makeLogger()
    const registry = createApprovalRegistry({logger})
    const grants = createRunGrants({logger, runId: 'run_reject'})
    const upstream = createPostReplyFactoryV2(stock.client)
    const scoped = scopeAlwaysToRun(upstream, grants)
    const asked: string[] = []
    const coordinator = createPermissionCoordinator({
      logger,
      runGrants: {
        grants,
        runId: 'run_reject',
        answer: async (request, decision) => upstream(request.sessionID)(request.requestID, stock.repo, decision),
        settleCovered: async request => registry.autoApprove(request.requestID),
      },
      onPending: request => {
        asked.push(request.requestID)
        registry.register({
          requestID: request.requestID,
          sessionID: request.sessionID,
          approvalScopeId: 'thread_reject',
          runId: 'run_reject',
          directory: stock.repo,
          request,
          effects: {postReply: scoped(request.sessionID)},
        })
      },
      onReplied: event => registry.confirmReply(event),
    })
    const sink = makeSink()
    const run = runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      logger,
      promptText: 'remove the file',
      sink,
      signal: AbortSignal.timeout(90_000),
      coordinator,
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    }).then(
      () => null,
      (error: unknown) => error,
    )
    await vi.waitFor(() => expect(registry.describePendingForRun('run_reject')).toHaveLength(1), {timeout: 30_000})
    expect(existsSync(victim)).toBe(true)

    // #when — the operator presses Deny: the decision goes through the registry, as the button handler sends it
    const decided = await registry.handleDecision({
      requestID: asked[0] as string,
      approvalScopeId: 'thread_reject',
      decision: 'reject',
      actor: {kind: 'discord-user', userId: 'operator'},
    })

    // #then — the run finishes without an error, the command never ran, and nothing was asked twice or saved
    expect(decided).toBe('ok')
    expect(await run).toBeNull()
    expect(existsSync(victim)).toBe(true)
    expect(asked).toHaveLength(1)
    expect(registry.pending()).toEqual([])
    expect(await savedPermissions(stock)).toEqual([])
    // …because the reject carries a message, the model reads it as a failed tool and takes one more turn
    expect(toolResults.join('\n')).toContain(OPERATOR_REJECT_MESSAGE_V2)
    expect(sink.text()).toContain('left the file alone')
    coordinator.dispose('run ended')
    grants.drop()
  }, 120_000)
})
/* eslint-enable no-void */

const CHILD_MARKER = 'CHILD-TASK-MARKER'
const SUBAGENT_ROOT_TEXT = 'subagent dispatched'
const SUBAGENT_DONE_TEXT = 'DONE'

/**
 * The root dispatches ONE background subagent (when `dispatch`), which runs `sleep 8` and replies DONE; the root
 * answers in plain text. Without `dispatch` the root only answers. With `rootBusy` the root keeps executing (a 3 s
 * foreground shell) after the dispatch, so its first success comes while the child still runs. With
 * `rootForegroundShell` (and no dispatch) the root runs a 3 s foreground shell, then answers. Requests are told apart by their first user message,
 * so the script does not depend on how the root's and the child's requests interleave.
 */
function subagentRouter({
  dispatch,
  rootBusy = false,
  rootForegroundShell = false,
}: {
  dispatch: boolean
  rootBusy?: boolean
  rootForegroundShell?: boolean
}): TurnRouter {
  return request => {
    const firstUser = request.messages.find(message => message.role === 'user')
    const isChild = JSON.stringify(firstUser?.content ?? '').includes(CHILD_MARKER)
    const toolResults = request.messages.filter(message => message.role === 'tool').length
    if (isChild) {
      return toolResults === 0
        ? {tool: {name: 'shell', args: {command: 'sleep 8', description: 'wait'}}}
        : {text: SUBAGENT_DONE_TEXT}
    }
    if (dispatch && toolResults === 0) {
      return {
        tool: {
          name: 'subagent',
          args: {
            agent: 'general',
            description: 'sleeper',
            prompt: `${CHILD_MARKER}: run sleep 8, then reply DONE`,
            background: true,
          },
        },
      }
    }
    if (!dispatch && rootForegroundShell && toolResults === 0) {
      return {tool: {name: 'shell', args: {command: 'sleep 3', description: 'foreground'}}}
    }
    if (dispatch && rootBusy && toolResults === 1) {
      return {tool: {name: 'shell', args: {command: 'sleep 3', description: 'stay busy'}}}
    }
    return {text: SUBAGENT_ROOT_TEXT}
  }
}

interface WaitTimeline {
  /** Each change of the run's wait reason (wire value, or `cleared`), with how much of the ledger was unsettled then. */
  readonly changes: {
    readonly atMs: number
    readonly wire: string
    readonly unsettled: number
    readonly entries: string
  }[]
  /** The loop's own lines that explain a change: root idle (execution.succeeded), notices, declined attempts. */
  readonly events: {readonly atMs: number; readonly message: string}[]
  readonly logger: GatewayLogger
  readonly stop: () => void
}

/** Records every wait-reason change of `runId` and the loop log lines around it, for the timeline assertions. */
function recordWaitTimeline(runId: string, ledger: ReturnType<typeof createOwnershipLedger>): WaitTimeline {
  const startedAt = performance.now()
  const elapsed = (): number => Math.round(performance.now() - startedAt)
  const changes: WaitTimeline['changes'][number][] = []
  const events: {atMs: number; message: string}[] = []
  const stop = onWaitReasonChange(changed => {
    if (changed !== runId) return
    const code = getWaitReason(runId)
    changes.push({
      atMs: elapsed(),
      wire: code === undefined ? 'cleared' : (toOperatorWaitReason(code) ?? `unmapped:${code}`),
      unsettled: ledger.snapshot().filter(entry => entry.state !== 'settled').length,
      entries: ledger
        .snapshot()
        .map(entry => `${entry.sessionId.slice(0, 12)}=${entry.state}`)
        .join(','),
    })
  })
  const record = (context: unknown, message: string | undefined): void => {
    if (
      message === undefined ||
      !/run-core: (?:root idle|child completion|background shell|drain completion|.*adopt)/.test(message)
    )
      return
    const reason = (context as {reason?: string} | null)?.reason
    events.push({atMs: elapsed(), message: reason === undefined ? message : `${message} [${reason}]`})
  }
  const logger: GatewayLogger = {
    debug: record,
    info: record,
    warn: () => {},
    error: () => {},
  }
  return {changes, events, logger, stop}
}

/** Consecutive repeats and `cleared` dropped: the order in which the operator would have seen the reasons. */
function seenReasons(timeline: WaitTimeline): string[] {
  const seen: string[] = []
  for (const {wire} of timeline.changes) {
    if (wire !== 'cleared' && seen.at(-1) !== wire) seen.push(wire)
  }
  return seen
}

function printTimeline(label: string, timeline: WaitTimeline): void {
  if (process.env.FRO_BOT_E2E_TIMELINE !== '1') return
  const rows = [
    ...timeline.changes.map(change => ({
      atMs: change.atMs,
      row: `reason -> ${change.wire} (unsettled ${change.unsettled}: ${change.entries})`,
    })),
    ...timeline.events.map(event => ({atMs: event.atMs, row: `log: ${event.message}`})),
  ].sort((a, b) => a.atMs - b.atMs)
  // eslint-disable-next-line no-console
  console.info(
    `[wait-reason timeline: ${label}]\n${rows.map(({atMs, row}) => `${String(atMs).padStart(6)} ms  ${row}`).join('\n')}`,
  )
}

describe.skipIf(!hasBinary)('the wait reason on a real run with a background subagent (#2007)', () => {
  it('reports awaiting-background-task for the whole subagent run, then confirming-completion, then clears', async () => {
    // #given — the root dispatches one background subagent that sleeps 8 s, then the root answers
    const stock = await startStockServer(() => subagentRouter({dispatch: true}), [])
    const ledger = createOwnershipLedger()
    const timeline = recordWaitTimeline('run-subagent', ledger)
    const {coordinator} = answeringCoordinator(stock)
    const sink = makeSink()

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'dispatch the sleeper',
      sink,
      signal: AbortSignal.timeout(90_000),
      logger: timeline.logger,
      coordinator,
      ownershipLedger: ledger,
      runId: 'run-subagent',
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })
    timeline.stop()
    printTimeline('background subagent', timeline)

    // #then — the child was adopted and settled; the operator saw the background wait, then the confirmation, then nothing
    expect(ledger.snapshot().map(entry => entry.state)).toEqual(['settled'])
    expect(seenReasons(timeline)).toEqual(['awaiting-background-task', 'confirming-completion'])
    expect(timeline.changes.at(-1)?.wire).toBe('cleared')
    // …and the background wait covered the child's run: no change to anything else happened while it was unsettled
    const whileUnsettled = timeline.changes.filter(change => change.unsettled > 0)
    expect(whileUnsettled.length).toBeGreaterThan(0)
    expect(whileUnsettled.every(change => change.wire === 'awaiting-background-task')).toBe(true)
    // The first report lands when the child is adopted, i.e. before the child's completion is seen. Ordered against the
    // run's own events, not a wall-clock budget: the clock here starts before session creation, stream connect and
    // prompt admission, so setup time must not decide the result.
    expect(timeline.changes[0]?.wire).toBe('awaiting-background-task')
    const completionAt = timeline.events.find(event => event.message.startsWith('run-core: child completion'))?.atMs
    expect(completionAt).toBeDefined()
    expect(timeline.changes[0]?.atMs).toBeLessThan(completionAt as number)
  }, 120_000)

  it('reports awaiting-background-task while the root is still executing, before its first success', async () => {
    // #given — the root dispatches the subagent, then keeps working for 3 s; the child sleeps 8 s
    const stock = await startStockServer(() => subagentRouter({dispatch: true, rootBusy: true}), [])
    const ledger = createOwnershipLedger()
    const timeline = recordWaitTimeline('run-root-busy', ledger)
    const {coordinator} = answeringCoordinator(stock)

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'dispatch the sleeper, then keep working',
      sink: makeSink(),
      signal: AbortSignal.timeout(90_000),
      logger: timeline.logger,
      coordinator,
      ownershipLedger: ledger,
      runId: 'run-root-busy',
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })
    timeline.stop()
    printTimeline('background subagent, root still executing', timeline)

    // #then — the reason was already set when the root's first success arrived, not only after it
    const rootIdleAt = timeline.events.find(event => event.message.startsWith('run-core: root idle'))?.atMs
    expect(rootIdleAt).toBeGreaterThan(2_000)
    expect(timeline.changes[0]?.wire).toBe('awaiting-background-task')
    expect(timeline.changes[0]?.unsettled).toBeGreaterThan(0)
    expect(timeline.changes[0]?.atMs).toBeLessThan(rootIdleAt as number)
    expect(seenReasons(timeline)).toEqual(['awaiting-background-task', 'confirming-completion'])
    expect(timeline.changes.at(-1)?.wire).toBe('cleared')
  }, 120_000)

  it('shows no reason while the root runs a foreground shell, then only the confirmation window', async () => {
    // #given — the root runs `sleep 3` in the foreground and answers; nothing is backgrounded
    const stock = await startStockServer(() => subagentRouter({dispatch: false, rootForegroundShell: true}), [])
    const ledger = createOwnershipLedger()
    const timeline = recordWaitTimeline('run-foreground', ledger)
    const {coordinator} = answeringCoordinator(stock)

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'run a foreground sleep',
      sink: makeSink(),
      signal: AbortSignal.timeout(90_000),
      logger: timeline.logger,
      coordinator,
      ownershipLedger: ledger,
      runId: 'run-foreground',
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })
    timeline.stop()
    printTimeline('foreground shell only', timeline)

    // #then — the root was only executing for those 3 s: no reason until it went idle, and never background work
    const rootIdleAt = timeline.events.find(event => event.message.startsWith('run-core: root idle'))?.atMs
    expect(rootIdleAt).toBeGreaterThan(2_000)
    expect(timeline.changes[0]?.atMs).toBeGreaterThanOrEqual(rootIdleAt as number)
    expect(seenReasons(timeline)).toEqual(['confirming-completion'])
    expect(timeline.changes.at(-1)?.wire).toBe('cleared')
  }, 120_000)

  it('control: a run with no background work never reports awaiting-background-task', async () => {
    // #given — the root only answers
    const stock = await startStockServer(() => subagentRouter({dispatch: false}), [])
    const ledger = createOwnershipLedger()
    const timeline = recordWaitTimeline('run-control', ledger)
    const {coordinator} = answeringCoordinator(stock)
    const sink = makeSink()

    // #when
    await runOpenCodeCoreV2({
      client: stock.client,
      directory: stock.repo,
      promptText: 'Reply with OK',
      sink,
      signal: AbortSignal.timeout(90_000),
      logger: timeline.logger,
      coordinator,
      ownershipLedger: ledger,
      runId: 'run-control',
      inactivityTimeoutMs: 60_000,
      streamSilenceTimeoutMs: 45_000,
    })
    timeline.stop()
    printTimeline('control (no background work)', timeline)

    // #then — the quiet window is confirmation, never background work
    expect(sink.text()).toContain(SUBAGENT_ROOT_TEXT)
    expect(ledger.snapshot()).toEqual([])
    expect(seenReasons(timeline)).not.toContain('awaiting-background-task')
    expect(timeline.changes.at(-1)?.wire).toBe('cleared')
  }, 120_000)
})

// --- The wire of one background-child lifecycle (fro-bot/agent#2191, assumptions A5 and A6) ------------------------------

/** The slice of a raw event frame the probes below read. Everything else on the frame is left alone. */
interface WireFrame {
  readonly id?: string
  readonly type: string
  readonly location?: unknown
  readonly durable?: unknown
  readonly data?: {
    readonly sessionID?: string
    readonly parentID?: string
    readonly inboxID?: string
    readonly item?: {
      readonly type?: string
      readonly delivery?: string
      readonly payload?: {
        readonly text?: string
        readonly description?: string
        readonly metadata?: Readonly<Record<string, unknown>>
      }
    }
  }
}

interface ActiveSample {
  /** Ids of the sessions `GET /api/session/active` listed, with their status. */
  readonly listed: Readonly<Record<string, string>>
}

interface BackgroundChildCapture {
  readonly rootId: string
  readonly childId: string
  /** Every frame the raw client's stream yielded, in order, from before the session was created to the end. */
  readonly frames: readonly WireFrame[]
  /** `session.active` read every 100 ms for 4 s, starting once the root's first execution had succeeded. */
  readonly whileChildRuns: readonly ActiveSample[]
  /** `GET /api/session/:root/message` after the lifecycle ended. */
  readonly rootMessages: readonly {
    readonly id: string
    readonly type: string
    readonly metadata?: Readonly<Record<string, unknown>>
  }[]
}

/**
 * Runs the scripted lifecycle once: the root dispatches ONE background subagent (which runs a foreground `sleep 8` and
 * answers DONE) and ends its turn; the child's completion notice wakes the root, which answers again. The stream is read
 * with the raw client the Action and the gateway use, subscribed before anything is sent.
 */
async function captureBackgroundChildLifecycle(): Promise<BackgroundChildCapture> {
  const stock = await startStockServer(() => subagentRouter({dispatch: true}), [])
  const abort = new AbortController()
  const subscribed = await stock.client.subscribeEvents({directory: stock.repo, signal: abort.signal})
  if (!subscribed.success) throw new Error('the raw event stream did not open')
  const frames: WireFrame[] = []
  const pump = (async () => {
    try {
      for await (const frame of subscribed.data) frames.push(frame as WireFrame)
    } catch {
      // The abort at the end of the capture, or a lost stream: the assertions read what arrived.
    }
  })()
  cleanups.push(async () => {
    abort.abort()
    await pump
  })
  const created = await stock.client.createSession({directory: stock.repo})
  if (!created.success) throw new Error('session create failed')
  const rootId = created.data.id
  const prompted = await stock.client.prompt({sessionId: rootId, text: 'dispatch the sleeper', directory: stock.repo})
  if (!prompted.success) throw new Error('prompt failed')

  const rootSucceeded = (): number =>
    frames.filter(frame => frame.type === 'session.execution.succeeded' && frame.data?.sessionID === rootId).length
  // A timeout is a failed capture, never a quiet pass: say what was waited for and which frames had arrived.
  const until = async (predicate: () => boolean, timeoutMs: number, waitedFor: string): Promise<void> => {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (Date.now() >= deadline) {
        throw new Error(
          `timed out after ${timeoutMs} ms waiting for ${waitedFor}; frames so far: ${frames.map(frame => frame.type).join(',')}`,
        )
      }
      await sleep(50)
    }
  }

  // The root's first execution ends after about half a second; the child sleeps 8 s, so the next 4 s are the window in
  // which the root is idle and its only activity is the background child.
  await until(() => rootSucceeded() >= 1, 20_000, "the root's first execution to succeed")
  const whileChildRuns: ActiveSample[] = []
  const windowEnd = Date.now() + 4000
  while (Date.now() < windowEnd) {
    whileChildRuns.push({
      listed: Object.fromEntries(Object.entries(await stock.client.session.active()).map(([id, v]) => [id, v.type])),
    })
    await sleep(100)
  }
  // The child's completion wakes the root a second time, and that execution must complete before the capture closes.
  await until(() => rootSucceeded() >= 2, 40_000, "the root's second execution (the child's wake) to succeed")
  const messages = await fetch(`${stock.baseUrl}/api/session/${rootId}/message`, {
    headers: {authorization: stock.authorization},
  })
  const rootMessages = ((await messages.json()) as {data: BackgroundChildCapture['rootMessages']}).data
  abort.abort()

  const childCreated = frames.find(frame => frame.type === 'session.created' && frame.data?.parentID === rootId)
  const childId = childCreated?.data?.sessionID
  if (childId === undefined) throw new Error('no child session was created')
  return {rootId, childId, frames, whileChildRuns, rootMessages}
}

describe.skipIf(!hasBinary)('one background-child lifecycle on the real server (fro-bot/agent#2191)', () => {
  let capture: BackgroundChildCapture

  beforeAll(async () => {
    capture = await captureBackgroundChildLifecycle()
  }, 120_000)

  it('a5: session.active lists the running child but not its idle parent, whose only activity is that child', () => {
    // #given the samples taken while the root was idle and the 8 s child was running
    // #then the window was sampled at length, and every sample lists the child as running and does not list the root
    expect(capture.whileChildRuns.length).toBeGreaterThanOrEqual(10)
    for (const sample of capture.whileChildRuns) {
      expect(sample.listed[capture.childId]).toBe('running')
      expect(sample.listed[capture.rootId]).toBeUndefined()
    }
  })

  it('a6: the child ends with exactly one synthetic notice frame, its delivery and one persisted notice, all one inbox id', () => {
    // #given the frames of the whole lifecycle
    const enqueued = capture.frames.filter(frame => frame.type === 'session.inbox.enqueued')
    const notices = enqueued.filter(frame => frame.data?.item?.type === 'synthetic')

    // #then there is ONE notice among the enqueued items: the other two are the user prompts of the root and the child
    expect(
      enqueued.map(frame => frame.data?.item?.type).toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(['synthetic', 'user', 'user'])
    expect(notices).toHaveLength(1)
    const [notice] = notices as [WireFrame]
    // #and it is addressed to the root and carries the child's result and the metadata the mapper reads, with the
    // `steer` delivery the derived fixture assumed
    expect(notice.data).toMatchObject({
      sessionID: capture.rootId,
      item: {
        type: 'synthetic',
        delivery: 'steer',
        payload: {
          description: 'sleeper',
          metadata: {source: 'subagent', childID: capture.childId, agent: 'General', state: 'completed'},
        },
      },
    })
    // (the header is `<subagent …>` on OpenCode 2.3.2 and `<background-result kind="subagent" …>` from 2.4.0, upstream
    // #64971; either is a real server's notice)
    const noticeText = notice.data?.item?.payload?.text
    const noticeHeaders = [
      `<subagent sessionID="${capture.childId}" state="completed"`,
      `<background-result kind="subagent" sessionID="${capture.childId}" state="completed"`,
    ]
    expect(noticeHeaders.some(header => noticeText?.startsWith(header) === true)).toBe(true)
    // #and the notice carries the child's scripted result, not only the completed-child envelope
    expect(notice.data?.item?.payload?.text).toContain(SUBAGENT_DONE_TEXT)
    // #and the frame carries no `location` (unlike the user-prompt items), and has the same item and payload keys as the
    // derived fixture `SUBAGENT_NOTICE_ENQUEUED_FRAME`
    expect(notice.location).toBeUndefined()
    const derived = (SUBAGENT_NOTICE_ENQUEUED_FRAME as {data: {item: {payload: object}}}).data
    expect(Object.keys(notice.data?.item ?? {}).toSorted()).toEqual(Object.keys(derived.item).toSorted())
    expect(Object.keys(notice.data?.item?.payload ?? {}).toSorted()).toEqual(
      Object.keys(derived.item.payload).toSorted(),
    )

    // #and the production mapper reads the real frame as a completed-child notice for the root, carrying the inbox id
    expect(mapV2Event(notice)).toMatchObject({
      kind: 'subagent_notice',
      sessionId: capture.rootId,
      notice: {childSessionId: capture.childId, state: 'completed', agent: 'General', description: 'sleeper'},
      inboxId: notice.data?.inboxID,
    })

    // #and it was delivered once, after it was enqueued, and woke the root: a second execution of the root started
    // and ran to success
    const inboxId = notice.data?.inboxID
    const delivered = capture.frames.filter(
      frame => frame.type === 'session.inbox.delivered' && frame.data?.inboxID === inboxId,
    )
    expect(delivered).toHaveLength(1)
    const order = (frame: WireFrame): number => capture.frames.indexOf(frame)
    expect(order(delivered[0] as WireFrame)).toBeGreaterThan(order(notice))
    const rootStarts = capture.frames.filter(
      frame => frame.type === 'session.execution.started' && frame.data?.sessionID === capture.rootId,
    )
    expect(rootStarts).toHaveLength(2)
    expect(order(rootStarts[1] as WireFrame)).toBeGreaterThan(order(notice))
    const rootSucceededFrames = capture.frames.filter(
      frame => frame.type === 'session.execution.succeeded' && frame.data?.sessionID === capture.rootId,
    )
    expect(rootSucceededFrames).toHaveLength(2)
    expect(order(rootSucceededFrames[1] as WireFrame)).toBeGreaterThan(order(rootStarts[1] as WireFrame))

    // #and the live stream carries no separate `session.synthetic` frame for it
    expect(capture.frames.filter(frame => frame.type === 'session.synthetic')).toEqual([])

    // #and the root's history holds exactly one persisted notice, under the same id as the inbox item
    const persisted = capture.rootMessages.filter(message => message.type === 'synthetic')
    expect(persisted.map(message => message.id)).toEqual([inboxId])
    expect(persisted[0]?.metadata).toMatchObject({source: 'subagent', childID: capture.childId, state: 'completed'})
  })
})

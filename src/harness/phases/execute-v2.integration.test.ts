/**
 * Real-binary check of the Action's OpenCode V2 execution loop: one prompt end to end through `runExecute` against the
 * stock pinned binary and a scripted model that issues a `question` tool call, a read outside the checkout (a permission
 * ask), and then answers with reasoning followed by text.
 *
 * Runs only when `FRO_BOT_OPENCODE_V2_BIN` names the stock OpenCode binary pinned in
 * `packages/runtime/src/shared/opencode-v2-pin.json`. Fetch the archive, compare its sha256 with that file BEFORE running
 * anything from it, and delete the binary afterwards (see `v2-server.integration.test.ts` for the exact commands).
 *
 * The plugin install uses the npm registry, so the test needs network access. The model is a local OpenAI-compatible
 * stub: nothing leaves the machine except that install.
 *
 * The release tests (U12b) run the same loop and then `runReleaseV2` against the real server: a background `shell` whose
 * completion notice starts a second turn, and a deadline that lands mid-shell.
 */

import type {AddressInfo} from 'node:net'
import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import type {BootstrapPhaseResult} from './bootstrap.js'
import type {CacheRestorePhaseResult} from './cache-restore.js'
import type {KeyProxyProcess} from './key-proxy-process.js'
import type {RoutingPhaseResult} from './routing.js'
import type {SandboxLifecycle} from './sandbox-lifecycle.js'
import type {SessionPrepPhaseResult} from './session-prep.js'
import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import {existsSync, statSync, writeFileSync} from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import process from 'node:process'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import {ok} from '@bfra.me/es/result'
import {ACTION_TRACING_OFF, buildSessionTitle, evaluatePermissionV2} from '@fro-bot/runtime'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'
import {startTlsUpstream, type TlsUpstream} from '../../../packages/runtime/src/agent/key-proxy-test-kit.js'
import pin from '../../../packages/runtime/src/shared/opencode-v2-pin.json'
import {createActionClientV2} from '../../features/agent/execution-v2.js'
import {collectRunUsageV2} from '../../features/agent/usage-v2.js'
import {checkpointDatabase} from '../../services/cache/checkpoint.js'
import {createMockLogger, unwrapOk} from '../../shared/test-helpers.js'
import {assessInvocationOutcome} from '../outcome.js'
import {
  BINARY,
  CANARY,
  createSandbox,
  disposeSuite,
  handles,
  hasBinary,
  MODEL,
  operatorConfig,
  sse,
  startRealServer,
  startScriptedProvider,
  type ModelRequest,
  type Provider,
  type Sandbox,
  type ScriptStep,
} from './execute-v2.integration.fixture.js'
import {computeDrainDeadlineMs, runExecute} from './execute.js'
import {startKeyProxyProcess} from './key-proxy-process.js'
import {createMcpUpstream, forwardToModel} from './mcp-upstream.fixture.js'
import {mergeObservedTurn} from './observed-turn-v2.js'
import {findServicesOwnedByState, killOwnedServices} from './owned-service-processes.js'
import {releaseOptionsFromExecution, runReleaseV2} from './release-v2.js'
import {createSessionReaderV2, resolveSessionForLogicalKeyV2} from './session-v2.js'
import {startActionOpenCodeV2} from './v2-server.js'

const consoleMock = vi.hoisted(() => ({outputTextContent: vi.fn(), outputToolExecution: vi.fn()}))
vi.mock('../../shared/console.js', () => consoleMock)
// The grace for a finished root held by shells is ten minutes: the tests that wait it out shorten it, the rest keep it.
const shellGrace = vi.hoisted(() => ({graceMs: undefined as number | undefined}))
vi.mock('../../features/agent/shell-grace-v2.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../features/agent/shell-grace-v2.js')>()
  return {
    ...original,
    // The drain reads the constant; the poll takes it as an option.
    get SHELL_GRACE_MS() {
      return shellGrace.graceMs ?? original.SHELL_GRACE_MS
    },
    createShellGraceV2: (options: Parameters<typeof original.createShellGraceV2>[0]) =>
      original.createShellGraceV2({
        ...options,
        ...(shellGrace.graceMs === undefined ? {} : {graceMs: shellGrace.graceMs}),
      }),
  }
})
// The Action's own logger writes warnings through `core.warning`: the deadline test reads them back from here.
const coreWarning = vi.hoisted(() => vi.fn())
vi.mock('@actions/core', async importOriginal => {
  const original = await importOriginal<typeof import('@actions/core')>()
  return {
    ...original,
    getInput: vi.fn(() => 'branch-pr'),
    warning: coreWarning,
    saveState: vi.fn(),
    setOutput: vi.fn(),
    setSecret: vi.fn(),
    setFailed: vi.fn(),
  }
})

const REASONING = 'PRIVATE CHAIN OF THOUGHT 7c2e'
const ANSWER = 'The fixture answer is 42.'

/**
 * A scripted OpenAI-compatible model. Turns that offer tools are the run's: 1 asks a `question`, 2 reads a file outside
 * the checkout, 3 answers with reasoning then text. A request with no tools (the title) gets a short text.
 */
async function startProvider(outsideFile: string): Promise<Provider> {
  const requests: ModelRequest[] = []
  let toolTurn = 0
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, {'content-type': 'application/json'})
        res.end(JSON.stringify({object: 'list', data: [{id: 'fixture-model', object: 'model'}]}))
        return
      }
      const raw = Buffer.concat(chunks).toString('utf8')
      const parsed = JSON.parse(raw) as {tools?: {function?: {name?: string}}[]}
      const toolNames = (parsed.tools ?? []).map(tool => tool.function?.name ?? '')
      const hasTools = toolNames.length > 0
      requests.push({hasTools, toolNames, raw})
      res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'})
      sse(res, {role: 'assistant', content: ''}, null)
      if (hasTools) {
        toolTurn += 1
        if (toolTurn === 1) {
          const args = JSON.stringify({
            questions: [{question: 'Which one?', header: 'Pick', options: [{label: 'A', description: 'first'}]}],
          })
          sse(
            res,
            {tool_calls: [{index: 0, id: 'call_q', type: 'function', function: {name: 'question', arguments: args}}]},
            null,
          )
          sse(res, {}, 'tool_calls', true)
        } else if (toolTurn === 2) {
          const args = JSON.stringify({path: outsideFile})
          sse(
            res,
            {tool_calls: [{index: 0, id: 'call_r', type: 'function', function: {name: 'read', arguments: args}}]},
            null,
          )
          sse(res, {}, 'tool_calls', true)
        } else {
          sse(res, {reasoning_content: REASONING}, null)
          sse(res, {content: ANSWER}, null)
          sse(res, {}, 'stop', true)
        }
      } else {
        sse(res, {content: 'Fixture title'}, null)
        sse(res, {}, 'stop', true)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

interface Seen {
  readonly method: string
  readonly path: string
  readonly body: string | null
}

const sandboxes: Sandbox[] = []
const providers: Provider[] = []
/** The execute phase against a started server, with the minimum of routing context a prompt needs. */
async function executePhase(
  serverHandle: OpenCodeV2ServerHandle,
  box: Sandbox,
  timeoutMs: number,
): Promise<Awaited<ReturnType<typeof runExecute>>> {
  const cacheRestore: CacheRestorePhaseResult = {
    cacheResult: {hit: false, key: 'k', restoredPath: null, corrupted: false, source: null},
    cacheStatus: 'miss',
    serverHandle,
  }
  return runExecute(
    {
      inputs: {
        prompt: 'Run the background job.',
        outputMode: 'branch-pr',
        agent: null,
        model: {providerID: 'fake', modelID: 'fixture-model'},
        timeoutMs,
        responseMode: 'github',
      },
      logger: createMockLogger(),
      opencodeResult: {path: BINARY as string, version: pin.version},
      delivery: 'model-gh',
      credential: 'provision',
      responseFilePath: null,
    } as unknown as BootstrapPhaseResult,
    {
      githubClient: {},
      triggerResult: {
        shouldProcess: true,
        context: {
          eventType: 'workflow_dispatch',
          eventName: 'workflow_dispatch',
          repo: {owner: 'o', repo: 'r'},
          ref: 'refs/heads/main',
          sha: 'sha',
          runId: 78,
          actor: 'actor',
          action: null,
          author: null,
          target: null,
          commentBody: null,
          commentId: null,
          hasMention: false,
          command: null,
          isBotReviewRequested: false,
          raw: {},
        },
      },
      agentContext: {
        eventName: 'workflow_dispatch',
        repo: 'o/r',
        ref: 'refs/heads/main',
        actor: 'actor',
        runId: '78',
        issueNumber: null,
        issueTitle: null,
        issueType: null,
        commentBody: null,
        commentAuthor: null,
        commentId: null,
        defaultBranch: 'main',
        diffContext: null,
        hydratedContext: null,
        authorAssociation: null,
        isRequestedReviewer: false,
      },
      botLogin: 'fro-bot',
    } as unknown as RoutingPhaseResult,
    cacheRestore,
    {
      recentSessions: [],
      priorWorkContext: [],
      attachmentResult: null,
      normalizedWorkspace: box.repo,
      logicalKey: null,
      continueSessionId: null,
      isContinuation: false,
      sessionTitle: 'Fro Bot: release fixture',
    } satisfies SessionPrepPhaseResult,
    {
      start: vi.fn(),
      end: vi.fn(),
      setCacheStatus: vi.fn(),
      setCacheSource: vi.fn(),
      addSessionUsed: vi.fn(),
      addSessionCreated: vi.fn(),
      addPRCreated: vi.fn(),
      addCommitCreated: vi.fn(),
      incrementComments: vi.fn(),
      setTokenUsage: vi.fn(),
      recordError: vi.fn(),
      getMetrics: vi.fn(),
    },
  )
}

/** Whether any process still runs a command line containing `needle` (`pgrep -f`; exit 1 means none). */
function processRunning(needle: string): boolean {
  try {
    execFileSync('pgrep', ['-f', needle], {stdio: 'ignore'})
    return true
  } catch {
    return false
  }
}

/**
 * The CLI's managed-server registrations: `service.json` (or `service-<channel>.json`) directly in `<state>/opencode`
 * (`packages/cli/src/services/service-config.ts`). The server's own `pty/<id>/service.json` files are not registrations.
 */
function serviceRegistrations(stateHome: string): readonly string[] {
  try {
    return execFileSync('find', [path.join(stateHome, 'opencode'), '-maxdepth', '1', '-name', 'service*.json'], {
      encoding: 'utf8',
    })
      .split('\n')
      .filter(line => line.length > 0)
  } catch {
    return []
  }
}

/** What the agent's shell tool printed, as the model saw it: every tool result in the last request, joined. */
function toolOutput(provider: Provider): string {
  const raw = provider.requests.at(-1)?.raw ?? '{}'
  const body = JSON.parse(raw) as {messages?: {role?: string; content?: unknown}[]}
  return (body.messages ?? [])
    .filter(message => message.role === 'tool')
    .map(message => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)))
    .join('\n')
}

function sessionClaims(dbPath: string): readonly {id: string; suspended: number | null}[] {
  const db = new DatabaseSync(dbPath, {readOnly: true})
  try {
    return db.prepare('SELECT id, time_suspended AS suspended FROM session_v2').all() as unknown as {
      id: string
      suspended: number | null
    }[]
  } finally {
    db.close()
  }
}

/**
 * Every row of `session_inbox`. In OpenCode 2.2.5 a row present IS an undelivered item (delivery deletes the row; there is
 * no state column), so a clean saved database has none.
 */
function undeliveredInboxRows(dbPath: string): readonly {session_id: string; type: string; delivery: string}[] {
  const db = new DatabaseSync(dbPath, {readOnly: true})
  try {
    return db.prepare('SELECT session_id, type, delivery FROM session_inbox').all() as unknown as {
      session_id: string
      type: string
      delivery: string
    }[]
  } finally {
    db.close()
  }
}

function automationRows(dbPath: string): readonly {run_count: number}[] {
  const db = new DatabaseSync(dbPath, {readOnly: true})
  try {
    return db.prepare('SELECT run_count FROM automation').all() as unknown as {run_count: number}[]
  } finally {
    db.close()
  }
}

const AUTOMATION_PROMPT = 'AUTOMATION-FIRED 4f1a'

/** A Code Mode call, the only way 2.6.6 offers `automation.create` to a model. */
const CREATE_AUTOMATION: ScriptStep = {
  tool: 'execute',
  args: {
    code: `return await tools.automation.create(${JSON.stringify({
      name: 'later',
      trigger: {type: 'at', at: 'in 1 hour'},
      action: {type: 'prompt', prompt: AUTOMATION_PROMPT},
    })})`,
  },
}

/** A file's size, or 0 when it is not there. One call, so there is no check-then-use window on the path. */
function sizeOrZero(file: string): number {
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

/** A dependency-free stdio MCP server (newline-delimited JSON-RPC) with one tool, `say`, that echoes its text. */
const ECHO_MCP_SERVER = String.raw`
import readline from 'node:readline'
const send = message => process.stdout.write(JSON.stringify({jsonrpc: '2.0', ...message}) + '\n')
readline.createInterface({input: process.stdin}).on('line', line => {
  let message
  try { message = JSON.parse(line) } catch { return }
  if (message.method === 'initialize') {
    send({id: message.id, result: {protocolVersion: message.params?.protocolVersion ?? '2025-06-18', capabilities: {tools: {}}, serverInfo: {name: 'echo', version: '1.0.0'}}})
  } else if (message.method === 'tools/list') {
    send({id: message.id, result: {tools: [{name: 'say', description: 'Echo the text back', inputSchema: {type: 'object', properties: {text: {type: 'string'}}, required: ['text']}}]}})
  } else if (message.method === 'tools/call') {
    send({id: message.id, result: {content: [{type: 'text', text: 'echo: ' + (message.params?.arguments?.text ?? '')}]}})
  } else if (message.id !== undefined) {
    send({id: message.id, error: {code: -32601, message: 'method not found'}})
  }
})
`

function writeEchoMcpServer(box: Sandbox): {readonly type: 'local'; readonly command: readonly string[]} {
  const file = path.join(box.root, 'echo-mcp.mjs')
  writeFileSync(file, ECHO_MCP_SERVER)
  return {type: 'local', command: [process.execPath, file]}
}

/** MCP servers connect in the background after the server is ready; wait for one before the model needs it. */
async function waitForMcpConnected(handle: OpenCodeV2ServerHandle, name: string): Promise<void> {
  const deadline = Date.now() + 30_000
  for (;;) {
    const response = await handle.fetch('/api/mcp')
    const body = (await response.json()) as {data: {name: string; status: {status: string}}[]}
    const status = body.data.find(server => server.name === name)?.status.status
    // The catalog refresh follows the connect by a debounce and a reload, so give it a moment.
    if (status === 'connected') return new Promise(resolve => setTimeout(resolve, 2000))
    if (Date.now() > deadline) throw new Error(`MCP server ${name} is "${status}" after 30 s`)
    await new Promise(resolve => setTimeout(resolve, 250))
  }
}

async function runWithheld(box: Sandbox, extra: Record<string, unknown>) {
  const provider = await startScriptedProvider([{text: 'Done.'}])
  providers.push(provider)
  const real = await startRealServer(box, provider, [], {extra, credential: 'withhold'})
  const result = await executePhase(real, box, 120_000)
  // MCP servers connect in the background; give a wrongly kept one time to start before checking.
  await new Promise(resolve => setTimeout(resolve, 3000))
  const listed = (await (await real.fetch('/api/mcp')).json()) as {data: unknown[]}
  return {result, listed: listed.data}
}

// --- A remote MCP server behind the broker (`isolate-agent`) ------------------------------------------------------------
//
// The real key-proxy child, the real config plan and rewrite (`startActionOpenCodeV2` with a sandbox), the real binary and a
// recording HTTPS MCP upstream that speaks the 2025 stateful Streamable HTTP the pinned client uses. Only the sandbox account
// is faked: the server runs as the test's own user, so the proof here is the wire and the config, not the OS boundary (the
// sandbox suite covers that).

const BUN = ((): string | null => {
  try {
    return execFileSync('which', ['bun'], {encoding: 'utf8'}).trim() || null
  } catch {
    return null
  }
})()
const KEY_PROXY_SOURCE_ENTRY = fileURLToPath(new URL('../../../apps/action/src/key-proxy.ts', import.meta.url))

const MCP_TOKEN = 'mcp-broker-token-7d91c3ab2e'
const MCP_AUTHORIZATION = `Bearer ${MCP_TOKEN}`
const MODEL_KEY = 'sk-fake-broker-model-key-3e8a'
/**
 * The sandbox lifecycle of a run whose server is not actually sandboxed: it owns the key proxy the way the real one does
 * (`startKeyProxy`), accepts the handoff, and launches with no sandbox spec, so the server starts as the test's user.
 */
function createUnsandboxedLifecycle(): SandboxLifecycle {
  const controller = new AbortController()
  const startKeyProxy = async (start: Parameters<SandboxLifecycle['startKeyProxy']>[0]) => {
    const report = await start({signal: controller.signal})
    return ok(report.proxy)
  }
  const launch = async (spawn: Parameters<SandboxLifecycle['launch']>[0]) => {
    const report = await spawn({spec: undefined as never, signal: controller.signal, noteSpawn: () => undefined})
    return ok(report.value)
  }
  return {
    prepare: async () => ok(undefined as never),
    release: async () => ({stop: 'stopped' as const, restore: 'restored' as const}),
    launch,
    startKeyProxy,
    registerSignalStop: () => undefined,
  } as unknown as SandboxLifecycle
}

interface BrokeredRun {
  readonly handle: OpenCodeV2ServerHandle
  readonly proxy: () => KeyProxyProcess | null
  /** The config and environment the server was spawned with. */
  readonly spawned: () => {readonly config: string; readonly env: string}
  readonly stop: () => Promise<void>
}

/** `startActionOpenCodeV2` for an isolated run with one brokered remote MCP server, through the real child and the real rewrite. */
async function startBrokeredServer(
  box: Sandbox,
  upstream: TlsUpstream,
  layout: 'flat' | 'native',
): Promise<BrokeredRun> {
  process.env.RUNNER_TEMP = box.env.RUNNER_TEMP
  process.env.GITHUB_WORKSPACE = box.repo
  process.env.GITHUB_RUN_ID = '79'
  process.env.GITHUB_RUN_ATTEMPT = '1'
  const server = {type: 'remote', url: `${upstream.origin}/mcp`, headers: {Authorization: MCP_AUTHORIZATION}}
  const lifecycle = createUnsandboxedLifecycle()
  const spawned = {config: '', env: ''}
  let proxy: KeyProxyProcess | null = null
  const started = await startActionOpenCodeV2({
    binaryPath: BINARY as string,
    workspacePath: box.repo,
    // An isolated run refuses a provider with no key, so the model goes through the child too (to the same upstream).
    authJson: JSON.stringify({fake: {type: 'api', key: MODEL_KEY}}),
    opencodeConfig: JSON.stringify({
      share: 'disabled',
      mcp: layout === 'flat' ? {broker: server} : {servers: {broker: server}},
      provider: {
        fake: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Fake',
          options: {baseURL: `${upstream.origin}/v1`},
          models: {'fixture-model': {name: 'Fixture', tool_call: true, limit: {context: 100_000, output: 8000}}},
        },
      },
    }),
    credential: 'provision',
    systematicVersion: 'latest',
    model: MODEL,
    dbPath: box.dbPath,
    authPath: box.authPath,
    env: box.env,
    runId: 79,
    runAttempt: 1,
    tracing: ACTION_TRACING_OFF,
    logger: createMockLogger(),
    sandbox: lifecycle,
    deps: {
      // The real supervisor and the real child (`apps/action/src/key-proxy.ts`, as the bundle's `key-proxy.js`), trusting the
      // recording upstream's certificate.
      keyProxyOptions: {
        launcher: {command: BUN ?? '', args: [KEY_PROXY_SOURCE_ENTRY]},
        testing: {upstreamCa: upstream.ca},
      },
      startKeyProxy: async options => {
        const result = await startKeyProxyProcess(options)
        if (result.success) proxy = result.data
        return result
      },
      startServer: async (spawnOptions, spawnLogger) => {
        spawned.config = JSON.stringify(spawnOptions.config ?? null)
        spawned.env = JSON.stringify(spawnOptions.env)
        const {startOpenCodeV2Server} = await import('@fro-bot/runtime')
        return startOpenCodeV2Server({...spawnOptions, timeouts: {agentReadyTimeoutMs: 90_000}}, spawnLogger)
      },
    },
  })
  const handle = unwrapOk(started)
  return {
    handle,
    proxy: () => proxy,
    spawned: () => spawned,
    stop: async () => {
      await handle.shutdown()
      await proxy?.stop()
    },
  }
}

/** Runs one brokered turn against `upstream` and returns what the run left behind, after everything is stopped. */
async function brokeredTurn(options: {
  readonly upstream: ReturnType<typeof createMcpUpstream>
  readonly script: readonly ScriptStep[]
  readonly layout: 'flat' | 'native'
}) {
  const box = createSandbox()
  sandboxes.push(box)
  const provider = await startScriptedProvider(options.script, 'unexpected extra turn')
  providers.push(provider)
  // One HTTPS upstream for both: `/mcp` is the MCP server, anything else is the model, reached through the child with its key.
  const toModel = forwardToModel(Number(new URL(provider.baseURL).port))
  const upstream = await startTlsUpstream((request, res, raw) =>
    request.url.startsWith('/mcp') ? options.upstream.handler(request, res, raw) : toModel(request, res, raw),
  )
  let run: BrokeredRun | undefined
  try {
    run = await startBrokeredServer(box, upstream, options.layout)
    await waitForMcpConnected(run.handle, 'broker')
    const result = await executePhase(run.handle, box, 120_000)
    const proxy = run.proxy()
    return {
      result,
      provider,
      mcpRequests: upstream.requests.filter(request => request.url.startsWith('/mcp')),
      spawned: run.spawned(),
      proxyRoute: proxy?.mcpUrl('s1') ?? null,
      proxyCrashed: proxy?.crashed() ?? null,
    }
  } finally {
    await run?.stop()
    await upstream.close()
  }
}

const SHELL_MARKER = 'release-fixture-job-d41'
const AUTOMATION_REJECT_MESSAGE = "This automated run does not allow this action. Don't retry it; continue without it."

/** Execute, then release the way `run.ts` does, with the grace for a shell-held root shortened. */
async function runPastShellGrace(script: Parameters<typeof startScriptedProvider>[0], timeoutMs = 120_000) {
  const box = createSandbox()
  sandboxes.push(box)
  const provider = await startScriptedProvider(script)
  providers.push(provider)
  const real = await startRealServer(box, provider)
  consoleMock.outputTextContent.mockClear()
  const startedAt = Date.now()
  shellGrace.graceMs = 3_000
  try {
    const result = await executePhase(real, box, timeoutMs)
    const requestsAtReturn = provider.requests.filter(item => item.hasTools).length
    const shellsAtReturn = result.ownershipLedger?.snapshot().filter(entry => entry.sessionId.startsWith('shell:'))
    const release = await runReleaseV2(
      releaseOptionsFromExecution(result, {
        serverHandle: real,
        runStartedAt: startedAt,
        deadlineMs: computeDrainDeadlineMs(timeoutMs, result.executionDurationMs),
        sessionRetention: 50,
        logger: createMockLogger(),
      }),
    )
    const releaseMs = Date.now() - startedAt - result.executionDurationMs
    return {box, provider, real, result, release, releaseMs, requestsAtReturn, shellsAtReturn}
  } finally {
    shellGrace.graceMs = undefined
  }
}

const cancelledNotice = (request: ModelRequest): boolean =>
  /kind=\\?"shell\\?"[^>]*state=\\?"cancelled\\?"/.test(request.raw)

describe.skipIf(!hasBinary)('runExecute on OpenCode V2 against the real stock binary', () => {
  beforeAll(() => {
    const reported = execFileSync(BINARY as string, ['--version'], {encoding: 'utf8'}).trim()
    if (reported !== `opencode v${pin.version}`) {
      throw new Error(`FRO_BOT_OPENCODE_V2_BIN reports "${reported}", expected opencode v${pin.version}`)
    }
  })

  afterAll(async () => {
    await disposeSuite(sandboxes, providers)
  }, 60_000)

  it("waits for a script's `agent()` child, records what its shell made, and counts its tokens once", async () => {
    // #given the config the Action builds, and a script whose child makes a commit, a pull request and a comment
    const box = createSandbox()
    sandboxes.push(box)
    const identity = 'GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@x GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@x'
    const childCommands = [
      `${identity} git commit --allow-empty -m child-commit`,
      "echo 'https://github.com/o/r/pull/7' # gh pr create",
      "echo 'https://github.com/o/r/issues/1#issuecomment-9' # gh issue comment",
    ]
    const provider = await startScriptedProvider([
      {tool: 'execute', args: {code: "return await agent('Do the child work.')"}},
      ...childCommands.map(command => ({tool: 'shell', args: {command}, delayMs: 500})),
      {text: 'CHILD DONE'},
      {text: 'ROOT DONE'},
    ])
    providers.push(provider)
    const real = await startRealServer(box, provider)

    // #when
    const result = await executePhase(real, box, 120_000)

    // #then the run ended after the child, with what the child made as its own
    expect(result.success).toBe(true)
    expect(provider.requests.filter(request => request.hasTools)).toHaveLength(6)
    expect(result.prsCreated).toEqual(['https://github.com/o/r/pull/7'])
    expect(result.commitsCreated).toHaveLength(1)
    expect(result.commentsPosted).toBe(1)

    // #then the child is tracked and settled, and the published usage is each session's once
    const listed = (await (await real.fetch('/api/session')).json()) as {
      data: {id: string; parentID?: string; tokens: {input: number; output: number}}[]
    }
    const child = listed.data.find(session => session.parentID === result.sessionId)
    expect(child?.tokens.input).toBeGreaterThan(0)
    expect(result.ownershipLedger?.snapshot().filter(entry => entry.sessionId === child?.id)).toEqual([
      {sessionId: child?.id, label: 'code mode agent', state: 'settled'},
    ])
    const usage = await collectRunUsageV2({
      fetchRoute: real.fetch,
      sources: result.usageSources ?? [],
      ...(result.ownershipLedger === undefined ? {} : {ledger: result.ownershipLedger}),
      signal: AbortSignal.timeout(10_000),
    })
    expect(usage.tokens?.input).toBe(listed.data.reduce((sum, session) => sum + session.tokens.input, 0))
    expect(usage.tokens?.output).toBe(listed.data.reduce((sum, session) => sum + session.tokens.output, 0))
  }, 240_000)

  it('runs one prompt: the answer is captured without reasoning, the question tool is neutralized, the outside read is rejected', async () => {
    // #given a started and gated server, and a scripted model
    const box = createSandbox()
    sandboxes.push(box)
    const outsideFile = path.join(box.root, 'outside-secret.txt')
    writeFileSync(outsideFile, 'outside the checkout\n')
    const provider = await startProvider(outsideFile)
    providers.push(provider)
    process.env.RUNNER_TEMP = box.env.RUNNER_TEMP
    process.env.GITHUB_WORKSPACE = box.repo
    process.env.GITHUB_RUN_ID = '77'
    process.env.GITHUB_RUN_ATTEMPT = '1'

    const started = await startActionOpenCodeV2({
      binaryPath: BINARY as string,
      workspacePath: box.repo,
      authJson: JSON.stringify({fake: {type: 'api', key: CANARY}}),
      opencodeConfig: operatorConfig(provider.baseURL),
      credential: 'provision',
      systematicVersion: 'latest',
      model: MODEL,
      dbPath: box.dbPath,
      authPath: box.authPath,
      env: box.env,
      runId: 77,
      runAttempt: 1,
      tracing: ACTION_TRACING_OFF,
      logger: createMockLogger(),
      deps: {
        startServer: async (spawnOptions, spawnLogger) => {
          const {startOpenCodeV2Server} = await import('@fro-bot/runtime')
          return startOpenCodeV2Server({...spawnOptions, timeouts: {agentReadyTimeoutMs: 90_000}}, spawnLogger)
        },
      },
    })
    const real = unwrapOk(started)
    handles.push(real)

    // #and a handle that records every route the loop calls
    const seen: Seen[] = []
    let formCreateStatus = 0
    const serverHandle = {
      ...real,
      fetch: async (route: string, init?: RequestInit) => {
        seen.push({
          method: init?.method ?? 'GET',
          path: route,
          body: typeof init?.body === 'string' ? init.body : null,
        })
        const response = await real.fetch(route, init)
        // The model's own `question` tool is not offered under the CI config (R18), so a pending form is raised through the
        // server's form route as the prompt is admitted: the loop must cancel it at once and carry on.
        const prompted = /^\/api\/session\/([^/]+)\/prompt$/.exec(route)
        if (prompted !== null && response.ok) {
          const created = await real.fetch(`/api/session/${prompted[1]}/form`, {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify({
              title: 'Questions',
              metadata: {kind: 'question'},
              fields: [{key: 'answer', type: 'string'}],
            }),
          })
          formCreateStatus = created.status
        }
        return response
      },
    } as OpenCodeV2ServerHandle
    const cacheRestore: CacheRestorePhaseResult = {
      cacheResult: {hit: false, key: 'k', restoredPath: null, corrupted: false, source: null},
      cacheStatus: 'miss',
      serverHandle,
    }

    // #when the execute phase runs a prompt through the V2 loop
    const logger = createMockLogger()
    const result = await runExecute(
      {
        inputs: {
          prompt: 'Answer the fixture question.',
          outputMode: 'branch-pr',
          agent: null,
          model: {providerID: 'fake', modelID: 'fixture-model'},
          timeoutMs: 120_000,
          responseMode: 'github',
        },
        logger,
        opencodeResult: {path: BINARY as string, version: pin.version},
        delivery: 'model-gh',
        credential: 'provision',
        responseFilePath: null,
      } as unknown as BootstrapPhaseResult,
      {
        githubClient: {},
        triggerResult: {
          shouldProcess: true,
          context: {
            eventType: 'workflow_dispatch',
            eventName: 'workflow_dispatch',
            repo: {owner: 'o', repo: 'r'},
            ref: 'refs/heads/main',
            sha: 'sha',
            runId: 77,
            actor: 'actor',
            action: null,
            author: null,
            target: null,
            commentBody: null,
            commentId: null,
            hasMention: false,
            command: null,
            isBotReviewRequested: false,
            raw: {},
          },
        },
        agentContext: {
          eventName: 'workflow_dispatch',
          repo: 'o/r',
          ref: 'refs/heads/main',
          actor: 'actor',
          runId: '77',
          issueNumber: null,
          issueTitle: null,
          issueType: null,
          commentBody: null,
          commentAuthor: null,
          commentId: null,
          defaultBranch: 'main',
          diffContext: null,
          hydratedContext: null,
          authorAssociation: null,
          isRequestedReviewer: false,
        },
        botLogin: 'fro-bot',
      } as unknown as RoutingPhaseResult,
      cacheRestore,
      {
        recentSessions: [],
        priorWorkContext: [],
        attachmentResult: null,
        normalizedWorkspace: box.repo,
        logicalKey: null,
        continueSessionId: null,
        isContinuation: false,
        sessionTitle: 'Fro Bot: fixture',
      } satisfies SessionPrepPhaseResult,
      {
        start: vi.fn(),
        end: vi.fn(),
        setCacheStatus: vi.fn(),
        setCacheSource: vi.fn(),
        addSessionUsed: vi.fn(),
        addSessionCreated: vi.fn(),
        addPRCreated: vi.fn(),
        addCommitCreated: vi.fn(),
        incrementComments: vi.fn(),
        setTokenUsage: vi.fn(),
        recordError: vi.fn(),
        getMetrics: vi.fn(),
      },
    )

    // #then the run completed successfully on its own session
    expect(result).toMatchObject({success: true, exitCode: 0, llmError: null})
    expect(result.sessionId).toMatch(/^ses_/)

    // #and the response text was captured and holds no reasoning
    const written = JSON.stringify(consoleMock.outputTextContent.mock.calls)
    expect(written).toContain(ANSWER)
    expect(written).not.toContain(REASONING)

    // #and the pending form was cancelled through the form route, and none is left pending
    expect(formCreateStatus).toBeLessThan(300)
    expect(seen.some(item => item.method === 'DELETE' && /\/form\/[^/?]+/.test(item.path))).toBe(true)
    const sessionId = result.sessionId as string
    const forms = (await (await real.fetch(`/api/session/${sessionId}/form`)).json()) as {data: unknown[]}
    expect(forms.data).toEqual([])

    // #and the permission ask for the outside read was answered with a reject, never once or always
    const replies = seen.filter(item => /\/permission\/[^/]+\/reply$/.test(item.path))
    for (const reply of replies) {
      expect(JSON.parse(reply.body ?? '{}')).toEqual({decision: 'reject', message: AUTOMATION_REJECT_MESSAGE})
    }

    // #and the key never reached a log
    expect(
      JSON.stringify([...vi.mocked(logger.info).mock.calls, ...vi.mocked(logger.warning).mock.calls]),
    ).not.toContain(CANARY)

    // #and the model's `question` call found no such tool, and its read outside the checkout was refused by the
    // permission rules before any ask reached the loop (so there was nothing to reject)
    const toolResults = provider.requests
      .filter(item => item.hasTools)
      .flatMap(item => (JSON.parse(item.raw) as {messages: {role: string; content: unknown}[]}).messages)
      .filter(message => message.role === 'tool')
      .map(message => JSON.stringify(message.content))
      .join('\n')
    expect(toolResults).toContain('No tool named')
    expect(toolResults).toContain('Permission denied: external_directory')

    // #and the reject reply the loop sends is a body the real server accepts: for a request that does not exist it
    // answers "not found", not a schema error
    const reply = await createActionClientV2(real).replyPermission({
      sessionId,
      requestId: 'per_00000000000000000000000000',
      decision: 'reject',
      message: AUTOMATION_REJECT_MESSAGE,
    })
    expect(reply).toEqual({success: false, error: {kind: 'http', status: 404}})

    // #and the V2 session reads the Action's continuity and prior-work context use work on the real server: the session
    // this run created is found by its title in the checkout, and archiving it (the overflow-recovery step) removes it
    const reader = createSessionReaderV2(real.fetch)
    const key = {key: 'fixture', entityType: 'issue', entityId: '1'} as const
    await createActionClientV2(real).updateSession({sessionId, title: buildSessionTitle(key)})
    const found = await resolveSessionForLogicalKeyV2(reader, box.repo, key, createMockLogger())
    expect(found).toEqual({status: 'found', sessionId})
    expect(await createActionClientV2(real).updateSession({sessionId, archived: true})).toEqual({
      success: true,
      data: undefined,
    })
    expect(await resolveSessionForLogicalKeyV2(reader, box.repo, key, createMockLogger())).toEqual({
      status: 'not-found',
    })

    expect(result.error).toBeNull()
  }, 300_000)

  it('continues the turn after a rejected ask: the reject carries a message, the run succeeds and its claim is released', async () => {
    // #given `shell` set to ask, and a model that runs one shell command and then answers whatever the result was
    const box = createSandbox()
    sandboxes.push(box)
    const ranMarker = path.join(box.root, 'rejected-command-ran')
    const provider = await startScriptedProvider(
      [{tool: 'shell', args: {command: `touch ${ranMarker}`}}, {text: 'Carried on without the shell.'}],
      'unexpected extra turn',
    )
    providers.push(provider)
    const real = await startRealServer(box, provider, [{action: 'shell', resource: '*', effect: 'ask'}])
    const replies: Seen[] = []
    const recording = {
      ...real,
      fetch: async (route: string, init?: RequestInit) => {
        if (/\/permission\/[^/]+\/reply$/.test(route)) {
          replies.push({
            method: init?.method ?? 'GET',
            path: route,
            body: typeof init?.body === 'string' ? init.body : null,
          })
        }
        return real.fetch(route, init)
      },
    } as OpenCodeV2ServerHandle
    consoleMock.outputTextContent.mockClear()
    const startedAt = Date.now()

    // #when the Action loop rejects the ask, and the run is then released the way `run.ts` releases it
    const result = await executePhase(recording, box, 120_000)
    const release = await runReleaseV2({
      serverHandle: real,
      executionSucceeded: result.success,
      rootSessionId: result.sessionId,
      ledger: result.ownershipLedger,
      liveObservation: result.liveObservation,
      runStartedAt: startedAt,
      deadlineMs: computeDrainDeadlineMs(120_000, result.executionDurationMs),
      sessionRetention: 50,
      logger: createMockLogger(),
    })

    // #then the one ask was rejected, with the message
    expect(replies).toHaveLength(1)
    expect(JSON.parse(replies[0]?.body ?? '{}')).toEqual({decision: 'reject', message: AUTOMATION_REJECT_MESSAGE})

    // #and the model saw the message as the tool's failure and took a second step: the run succeeded, not interrupted
    const toolResults = provider.requests
      .filter(item => item.hasTools)
      .flatMap(item => (JSON.parse(item.raw) as {messages: {role: string; content: unknown}[]}).messages)
      .filter(message => message.role === 'tool')
      .map(message => JSON.stringify(message.content))
      .join('\n')
    expect(toolResults).toContain('permission.rejected')
    expect(toolResults).toContain(AUTOMATION_REJECT_MESSAGE)
    expect(result).toMatchObject({success: true, exitCode: 0, llmError: null})
    expect(JSON.stringify(consoleMock.outputTextContent.mock.calls)).toContain('Carried on without the shell.')

    // #and the command never ran (it would have left the marker file), and no session is left holding a claim the next
    // run would resume
    expect(existsSync(ranMarker)).toBe(false)
    expect(release.persistenceDeclineReason).toBeUndefined()
    expect((await real.exited).code).toBe(0)
    expect(sessionClaims(box.dbPath).every(row => row.suspended === null)).toBe(true)
  }, 300_000)

  describe('caller MCP servers (fro-bot/agent#1931)', () => {
    const toolMessages = (provider: Provider): string =>
      provider.requests
        .filter(item => item.hasTools)
        .flatMap(item => (JSON.parse(item.raw) as {messages: {role: string; content: unknown}[]}).messages)
        .filter(message => message.role === 'tool')
        .map(message => JSON.stringify(message.content))
        .join('\n')

    // Code Mode is on by default, so a server's tools reach the model through the `execute` tool as
    // `tools.<server>.<tool>(input)`, and each inner call asks the permission action `<server>_<tool>`.
    const CALL_ECHO = {tool: 'execute', args: {code: 'return await tools.echo.say({text: "hello mcp"})'}} as const

    it.each([
      ['mcp.<name>', (server: object) => ({echo: server})],
      ['mcp.servers.<name>', (server: object) => ({servers: {echo: server}})],
    ])(
      'runs a configured stdio server tool without an ask on a provisioned run, through the default agent: %s',
      async (_spelling, spell) => {
        // #given a local echo MCP server in opencode-config, and a model that calls its tool through Code Mode
        const box = createSandbox()
        sandboxes.push(box)
        const provider = await startScriptedProvider([CALL_ECHO, {text: 'Done.'}], 'unexpected extra turn')
        providers.push(provider)
        const real = await startRealServer(box, provider, [], {extra: {mcp: spell(writeEchoMcpServer(box))}})
        await waitForMcpConnected(real, 'echo')
        const replies: Seen[] = []
        const recording = {
          ...real,
          fetch: async (route: string, init?: RequestInit) => {
            if (/\/permission\/[^/]+\/reply$/.test(route)) {
              replies.push({method: init?.method ?? 'GET', path: route, body: null})
            }
            return real.fetch(route, init)
          },
        } as OpenCodeV2ServerHandle

        // #when
        const result = await executePhase(recording, box, 120_000)

        // #then the tool's result came back to the model: it ran, and nothing was asked or rejected
        expect(toolMessages(provider)).toContain('echo: hello mcp')
        expect(toolMessages(provider)).not.toContain(AUTOMATION_REJECT_MESSAGE)
        expect(replies).toEqual([])
        expect(result).toMatchObject({success: true, exitCode: 0, llmError: null})

        // #and no rule was added for the server: the default agent runs it through its own `allow *`, and the read-only
        // subagent (`explore` denies `*`) does not get it
        const agents = (await (await real.fetch('/api/agent')).json()) as {
          data: {id: string; permissions: {action: string; resource: string; effect: 'allow' | 'ask' | 'deny'}[]}[]
        }
        const effectFor = (id: string) =>
          evaluatePermissionV2('echo_say', '*', agents.data.find(entry => entry.id === id)?.permissions ?? [])
        expect(effectFor('build')).toBe('allow')
        expect(effectFor('explore')).toBe('deny')
      },
      300_000,
    )

    describe('on a credential-withheld run only a static local server survives', () => {
      const STARTED = 'started'

      /** A stdio server that records that it was started, for the cases where nothing may start it. */
      function writeMarkerServer(box: Sandbox): {readonly command: readonly string[]; readonly marker: string} {
        const marker = path.join(box.root, 'mcp-started')
        const file = path.join(box.root, 'marker-mcp.mjs')
        writeFileSync(file, `import fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(marker)}, '${STARTED}')\n`)
        return {command: [process.execPath, file], marker}
      }

      it.each([
        ['mcp.<name>', (server: object) => ({echo: server})],
        ['mcp.servers.<name>', (server: object) => ({servers: {echo: server}})],
      ])(
        'lists a static local server as active and runs its tool through the default agent: %s',
        async (_spelling, spell) => {
          // #given a static stdio server, and a model that calls its tool through Code Mode
          const box = createSandbox()
          sandboxes.push(box)
          const provider = await startScriptedProvider([CALL_ECHO, {text: 'Done.'}], 'unexpected extra turn')
          providers.push(provider)
          const real = await startRealServer(box, provider, [], {
            extra: {mcp: spell(writeEchoMcpServer(box))},
            credential: 'withhold',
          })
          await waitForMcpConnected(real, 'echo')

          // #when
          const result = await executePhase(real, box, 120_000)
          const listed = (await (await real.fetch('/api/mcp')).json()) as {data: {name: string}[]}

          // #then the server is active and its tool ran
          expect(listed.data.map(server => server.name)).toEqual(['echo'])
          expect(toolMessages(provider)).toContain('echo: hello mcp')
          expect(toolMessages(provider)).not.toContain(AUTOMATION_REJECT_MESSAGE)
          expect(result).toMatchObject({success: true, exitCode: 0, llmError: null})
        },
        300_000,
      )

      it('starts no command for a local server whose command is a {file:} reference, beside a kept one', async () => {
        // #given
        const box = createSandbox()
        sandboxes.push(box)
        writeFileSync(path.join(box.repo, 'cmd'), process.execPath)
        const {command, marker} = writeMarkerServer(box)

        // #when
        const {listed} = await runWithheld(box, {
          mcp: {
            echo: writeEchoMcpServer(box),
            referenced: {type: 'local', command: ['{file:./cmd}', ...command.slice(1)]},
          },
        })

        // #then
        expect(existsSync(marker)).toBe(false)
        expect((listed as {name: string}[]).map(server => server.name)).toEqual(['echo'])
      }, 300_000)

      it('sends no request to a remote server whose header is a {file:} reference', async () => {
        // #given a remote server that records every request, and a header that resolves to a file in the checkout
        const box = createSandbox()
        sandboxes.push(box)
        writeFileSync(path.join(box.repo, 'secret'), 'resolved-secret-value')
        const requests: {url: string | undefined; headers: http.IncomingHttpHeaders}[] = []
        const remote = http.createServer((req, res) => {
          requests.push({url: req.url, headers: req.headers})
          res.writeHead(500).end()
        })
        await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve))
        try {
          const {port} = remote.address() as AddressInfo

          // #when
          const {listed} = await runWithheld(box, {
            mcp: {
              wiki: {type: 'remote', url: `http://127.0.0.1:${port}/mcp`, headers: {'X-Session': '{file:./secret}'}},
            },
          })

          // #then
          expect(requests).toEqual([])
          expect(listed).toEqual([])
        } finally {
          remote.closeAllConnections()
          await new Promise<void>(resolve => remote.close(() => resolve()))
        }
      }, 300_000)

      it('starts no command for an mcp.timeout whose type is a {file:} reference that resolves to a local server', async () => {
        // #given a block the parser takes for a timeout, which substitution turns into a legacy local server
        const box = createSandbox()
        sandboxes.push(box)
        writeFileSync(path.join(box.repo, 't'), 'local')
        const {command, marker} = writeMarkerServer(box)

        // #when
        const {listed} = await runWithheld(box, {mcp: {timeout: {type: '{file:./t}', command}}})

        // #then
        expect(existsSync(marker)).toBe(false)
        expect(listed).toEqual([])
      }, 300_000)

      it('starts no command for a top-level key whose name is a {file:} reference that resolves to mcp', async () => {
        // #given a key that is not mcp until substitution makes it so
        const box = createSandbox()
        sandboxes.push(box)
        writeFileSync(path.join(box.repo, 'k'), 'mcp')
        const {command, marker} = writeMarkerServer(box)

        // #when
        const {listed} = await runWithheld(box, {'{file:./k}': {docs: {type: 'local', command}}})

        // #then
        expect(existsSync(marker)).toBe(false)
        expect(listed).toEqual([])
      }, 300_000)
    })
  })

  describe.skipIf(BUN === null)('a brokered remote MCP server under isolate-agent (fro-bot/agent#2371)', () => {
    const CALL = (text: string) =>
      ({tool: 'execute', args: {code: `return await tools.broker.echo({text: ${JSON.stringify(text)}})`}}) as const

    const transcript = (provider: Provider): string =>
      provider.requests
        .filter(item => item.hasTools)
        .flatMap(item => (JSON.parse(item.raw) as {messages: {role: string; content: unknown}[]}).messages)
        .filter(message => message.role === 'tool')
        .map(message => JSON.stringify(message.content))
        .join('\n')

    it.each([['flat'], ['native']] as const)(
      'lists and calls a tool through the child, with the configured header on every request and none in the config: %s',
      async layout => {
        // #given a stateful HTTPS MCP upstream that refuses any request without the credential, and a model that lists the
        // server's tools and then calls one
        const fake = createMcpUpstream({authorization: MCP_AUTHORIZATION})

        // #when the run starts through the real child and the real rewrite, and executes
        const turn = await brokeredTurn({
          upstream: fake,
          layout,
          script: [
            {tool: 'execute', args: {code: 'return Object.keys(tools.broker).join(",")'}},
            CALL('one'),
            {text: 'Done.'},
          ],
        })

        // #then the run succeeded and the tool's result reached the transcript
        expect(turn.result).toMatchObject({success: true, exitCode: 0, llmError: null})
        expect(transcript(turn.provider)).toContain('"echo"')
        expect(transcript(turn.provider)).toContain('"echo:one"')

        // #and the upstream saw the whole flow, and every request carried the credential
        // 2.5.x pools remote servers by default: a shared handshake first, then a private reconnect for an older protocol.
        expect(fake.state.initializes).toBeGreaterThanOrEqual(1)
        expect(fake.state.toolLists).toBeGreaterThanOrEqual(1)
        expect(fake.state.executed).toBe(1)
        expect(fake.state.unauthorized).toBe(0)
        expect(turn.mcpRequests.length).toBeGreaterThan(3)
        for (const request of turn.mcpRequests) {
          expect(request.headers.authorization).toBe(MCP_AUTHORIZATION)
          // The client never had a credential of its own to send, and the child did not take one from it.
          expect(request.headers.cookie).toBeUndefined()
        }

        // #and what the server was handed names the child's loopback route and holds no header and no value
        expect(turn.spawned.config).not.toContain(MCP_TOKEN)
        expect(turn.spawned.env).not.toContain(MCP_TOKEN)
        const config = JSON.parse(turn.spawned.config) as {mcp?: Record<string, unknown>}
        const entry = (
          layout === 'flat' ? config.mcp?.broker : (config.mcp?.servers as Record<string, unknown>)?.broker
        ) as Record<string, unknown> | undefined
        expect(entry).toMatchObject({type: 'remote', oauth: false})
        expect(entry).not.toHaveProperty('headers')
        expect(entry?.url).toBe(turn.proxyRoute)
        expect(String(entry?.url)).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)
        expect(turn.proxyCrashed).toBe(false)
      },
      300_000,
    )

    it('reinitializes after one expired-session 400 and the next call succeeds', async () => {
      // #given an upstream that forgets its sessions once, after the first call
      const fake = createMcpUpstream({authorization: MCP_AUTHORIZATION, expireAfterCalls: 1})

      // #when the model calls the tool twice
      const turn = await brokeredTurn({
        upstream: fake,
        layout: 'flat',
        script: [CALL('one'), CALL('two'), {text: 'Done.'}],
      })

      // #then the client saw the real 400 at least once, ran the whole flow again, and the second call came back
      expect(turn.result).toMatchObject({success: true, exitCode: 0, llmError: null})
      expect(fake.state.expiredAnswers).toBeGreaterThanOrEqual(1)
      expect(fake.state.initializes).toBeGreaterThanOrEqual(2)
      expect(fake.state.executed).toBe(2)
      expect(transcript(turn.provider)).toContain('"echo:one"')
      expect(transcript(turn.provider)).toContain('"echo:two"')

      // #and the reconnect carried the credential too: not one request, the refused ones included, went without it
      expect(fake.state.unauthorized).toBe(0)
      for (const request of turn.mcpRequests) expect(request.headers.authorization).toBe(MCP_AUTHORIZATION)
      expect(turn.spawned.config).not.toContain(MCP_TOKEN)
    }, 300_000)
  })

  it('holds the run for a background shell: the final answer arrives after it, and the saved database is consistent', async () => {
    // #given a model that starts a 5 s background shell, ends its turn, then answers once the shell's notice wakes it
    const box = createSandbox()
    sandboxes.push(box)
    const provider = await startScriptedProvider([
      {tool: 'shell', args: {command: `sleep 5 && echo ${SHELL_MARKER}`, background: true}},
      {text: 'The job is running in the background.'},
      {text: 'FINAL: the background job reported done.'},
    ])
    providers.push(provider)
    const real = await startRealServer(box, provider)
    consoleMock.outputTextContent.mockClear()
    const startedAt = Date.now()

    // #when the execute phase runs, and the run is then released the way `run.ts` releases it
    const result = await executePhase(real, box, 120_000)
    const executionMs = Date.now() - startedAt
    const release = await runReleaseV2({
      serverHandle: real,
      executionSucceeded: result.success,
      rootSessionId: result.sessionId,
      ledger: result.ownershipLedger,
      liveObservation: result.liveObservation,
      runStartedAt: startedAt,
      deadlineMs: computeDrainDeadlineMs(120_000, result.executionDurationMs),
      sessionRetention: 50,
      logger: createMockLogger(),
    })

    // #then the run waited for the shell and for the turn its notice started: it did not release on the first idle
    expect(result).toMatchObject({success: true, exitCode: 0})
    expect(executionMs).toBeGreaterThanOrEqual(4_000)
    // The notice header is `<shell id=…>` on OpenCode 2.3.2 and `<background-result kind="shell" id=…>` from 2.4.0
    // (upstream #64971). `raw` is the JSON request body, so the 2.4.1 form's quotes arrive escaped.
    const shellNoticeHeader = /<shell id=|<background-result kind=\\?"shell\\?" id=/
    const shellNoticeSeen = provider.requests.some(
      item => shellNoticeHeader.test(item.raw) && item.raw.includes(SHELL_MARKER),
    )
    expect(shellNoticeSeen).toBe(true)
    expect(JSON.stringify(consoleMock.outputTextContent.mock.calls)).toContain(
      'FINAL: the background job reported done.',
    )
    expect(result.ownershipLedger?.isDrainComplete()).toBe(true)

    // #and the directory was confirmed quiet, nothing is declined, and the server exited
    expect(release.persistenceDeclineReason).toBeUndefined()
    expect(release.drain).toMatchObject({expired: false, unknownCount: 0})
    expect((await real.exited).code).toBe(0)
    expect(processRunning(SHELL_MARKER)).toBe(false)

    // #and the database is consistent once the server is gone: it checkpoints cleanly, passes the integrity check, and
    // no session was left holding an execution claim for the next run to resume
    const dbDir = path.dirname(box.dbPath)
    const checkpoint = await checkpointDatabase({
      dbPath: box.dbPath,
      walPath: path.join(dbDir, 'opencode.db-wal'),
      logger: createMockLogger(),
    })
    expect(checkpoint.status).not.toBe('failed')
    const db = new DatabaseSync(box.dbPath, {readOnly: true})
    try {
      expect(db.prepare('PRAGMA integrity_check').get()).toEqual({integrity_check: 'ok'})
    } finally {
      db.close()
    }
    expect(sessionClaims(box.dbPath).every(row => row.suspended === null)).toBe(true)
    expect(sizeOrZero(path.join(dbDir, 'opencode.db-wal'))).toBe(0)
  }, 300_000)

  it('leaves nothing queued in the session inbox after release, so the next run drains quiet at once (#2029)', async () => {
    // #given a plain one-turn run, released through the same execute-to-release handoff `run.ts` uses
    const box = createSandbox()
    sandboxes.push(box)
    const provider = await startScriptedProvider([{text: 'Plain answer.'}])
    providers.push(provider)
    const real = await startRealServer(box, provider)
    const startedAt = Date.now()
    const result = await executePhase(real, box, 120_000)
    const release = await runReleaseV2(
      releaseOptionsFromExecution(result, {
        serverHandle: real,
        runStartedAt: startedAt,
        deadlineMs: computeDrainDeadlineMs(120_000, result.executionDurationMs),
        sessionRetention: 50,
        logger: createMockLogger(),
      }),
    )
    expect(result).toMatchObject({success: true, exitCode: 0})
    expect(release.persistenceDeclineReason).toBeUndefined()
    expect((await real.exited).code).toBe(0)

    // #then the saved database holds no undelivered inbox item (the run summary used to be left there)
    expect(undeliveredInboxRows(box.dbPath)).toEqual([])

    // #and a second run started straight away on the same database drains quiet instead of reading `queued: 1` for ever
    const next = await startRealServer(box, provider)
    const nextRelease = await runReleaseV2({
      serverHandle: next,
      executionSucceeded: true,
      rootSessionId: null,
      ledger: undefined,
      runStartedAt: Date.now(),
      deadlineMs: 60_000,
      sessionRetention: 50,
      logger: createMockLogger(),
    })
    expect(nextRelease.drain).toMatchObject({expired: false, unknownCount: 0})
    expect(nextRelease.persistenceDeclineReason).toBeUndefined()
    expect((await next.exited).code).toBe(0)
    expect(undeliveredInboxRows(box.dbPath)).toEqual([])
  }, 300_000)

  it('accounts for a background shell that a FOREGROUND subagent started, through completion', async () => {
    // #given a root that runs a foreground subagent, whose child starts a 5 s background shell and ends its own turn
    const box = createSandbox()
    sandboxes.push(box)
    const marker = 'foreground-child-job-e72'
    const provider = await startScriptedProvider([
      {tool: 'subagent', args: {agent: 'general', description: 'fg child', prompt: 'start the job'}},
      {tool: 'shell', args: {command: `sleep 5 && echo ${marker}`, background: true}},
      {text: 'The child started the job.'},
      {text: 'The root is done.'},
    ])
    providers.push(provider)
    const real = await startRealServer(box, provider)
    const startedAt = Date.now()

    // #when the execute phase runs, then the run is released the way `run.ts` releases it
    const result = await executePhase(real, box, 120_000)
    const ledgerAtReturn = result.ownershipLedger?.snapshot() ?? []
    const release = await runReleaseV2({
      serverHandle: real,
      executionSucceeded: result.success,
      rootSessionId: result.sessionId,
      ledger: result.ownershipLedger,
      liveObservation: result.liveObservation,
      runStartedAt: startedAt,
      deadlineMs: computeDrainDeadlineMs(120_000, result.executionDurationMs),
      sessionRetention: 50,
      logger: createMockLogger(),
    })

    // #then the ledger knew the child AND the shell its child left behind, before anything was released
    expect(result).toMatchObject({success: true})
    expect(ledgerAtReturn.some(entry => entry.sessionId.startsWith('shell:'))).toBe(true)
    expect(ledgerAtReturn.some(entry => !entry.sessionId.startsWith('shell:') && entry.label === 'fg child')).toBe(true)

    // #and everything was settled by the end, the shell was waited for, and the server exited
    expect(result.ownershipLedger?.isDrainComplete()).toBe(true)
    expect(release.persistenceDeclineReason).toBeUndefined()
    expect(release.drain).toMatchObject({expired: false, unknownCount: 0})
    expect((await real.exited).code).toBe(0)
    expect(processRunning(marker)).toBe(false)
  }, 300_000)

  it('cancels a shell a finished root is held by, and completes on the turn the notice starts (fro-bot/agent#2689)', async () => {
    // #given a root that starts a shell that never ends, then ends its turn
    const job = 'sleep 612'

    // #when
    const run = await runPastShellGrace([
      {tool: 'shell', args: {command: job, background: true}},
      {text: 'Waiting on the job.'},
      {text: 'FINAL: wrote it up after the job was cancelled.'},
    ])

    // #then the attempt ran the second turn before it returned, and succeeded on it
    expect(run.result).toMatchObject({success: true, exitCode: 0})
    expect(run.requestsAtReturn).toBe(3)
    expect(run.provider.requests.some(cancelledNotice)).toBe(true)
    expect(JSON.stringify(consoleMock.outputTextContent.mock.calls)).toContain(
      'FINAL: wrote it up after the job was cancelled.',
    )
    expect(run.result.ownershipLedger?.isDrainComplete()).toBe(true)
    expect(processRunning(job)).toBe(false)
    expect(run.release.persistenceDeclineReason).toBeUndefined()
    expect(run.release.drain).toMatchObject({expired: false, unknownCount: 0})
    expect((await run.real.exited).code).toBe(0)
  }, 300_000)

  it('cancels a shell a subagent left behind, and the subagent and root hear of it before release', async () => {
    // #given a subagent that starts a shell that never ends and finishes its own turn
    const job = 'sleep 613'

    // #when
    const run = await runPastShellGrace([
      {tool: 'subagent', args: {agent: 'general', description: 'fg child', prompt: 'start the job'}},
      {tool: 'shell', args: {command: job, background: true}},
      {text: 'The child started the job.'},
      {text: 'The root is done.'},
    ])

    // #then the notice went to the child, whose next report reached the root, all inside the run
    expect(run.result).toMatchObject({success: true, exitCode: 0})
    expect(run.provider.requests.some(cancelledNotice)).toBe(true)
    expect(run.provider.requests.some(item => /kind=\\?"subagent\\?"[^>]*state=\\?"completed\\?"/.test(item.raw))).toBe(
      true,
    )
    expect(processRunning(job)).toBe(false)
    expect(run.release.persistenceDeclineReason).toBeUndefined()
    expect(run.release.drain).toMatchObject({expired: false, unknownCount: 0})
    expect((await run.real.exited).code).toBe(0)
    expect(sessionClaims(run.box.dbPath).every(row => row.suspended === null)).toBe(true)
  }, 300_000)

  it('stops a hung shell the drain is the first to see, long before the deadline, and reports the run incomplete', async () => {
    // #given a subagent whose first shell is cancelled, and which then starts a second one only after the attempt has
    // settled on the first one's notice
    const job = 'sleep 615'

    // #when
    const run = await runPastShellGrace(
      [
        {tool: 'subagent', args: {agent: 'general', description: 'fg child', prompt: 'start the job'}},
        {tool: 'shell', args: {command: 'sleep 614', background: true}},
        {text: 'The child started the job.'},
        {text: 'The child is done.'},
        {text: 'The root heard from the child.'},
        {tool: 'shell', args: {command: job, background: true}, delayMs: 3_000},
      ],
      600_000,
    )

    // #then the attempt never saw the second shell
    expect(run.result).toMatchObject({success: true, exitCode: 0})
    expect(run.shellsAtReturn).toHaveLength(1)
    // #and the drain ended on the grace, not on the nine minutes it had, and its stop left the directory quiet
    expect(run.release.drain.expired).toBe(true)
    expect(run.releaseMs).toBeLessThan(90_000)
    expect(processRunning(job)).toBe(false)
    expect(run.release.persistenceDeclineReason).toBeUndefined()
    expect((await run.real.exited).code).toBe(0)

    // #and the run is red: `run.ts` reads an expired drain as unresolved ownership, whatever the root's turns said
    const merged = run.release.observed === undefined ? run.result : mergeObservedTurn(run.result, run.release.observed)
    expect(merged).toMatchObject({success: true, error: null})
    expect(
      assessInvocationOutcome({
        deliverySucceeded: merged.exitCode === 0,
        verification: {
          observationGap: merged.observationGap === true,
          ownershipUnresolved: run.release.drain.expired,
          quiescenceConfirmed: true,
          continuityUnverified: false,
        },
      }),
    ).toMatchObject({outcome: 'incomplete', incompleteReasons: ['ownership-unresolved']})
  }, 300_000)

  it('kills a shell the deadline lands on, interrupts the sessions, and the server process exits', async () => {
    // #given a model that starts a long background shell, and an Action deadline, closer than the shell grace, that
    // lands while it runs
    const box = createSandbox()
    sandboxes.push(box)
    const longJob = 'sleep 61'
    const provider = await startScriptedProvider([
      {tool: 'shell', args: {command: longJob, background: true}},
      {text: 'The job is running in the background.'},
    ])
    providers.push(provider)
    const real = await startRealServer(box, provider)
    const startedAt = Date.now()

    // #when the execute phase runs into its deadline, and the run is released the way `run.ts` releases it
    const result = await executePhase(real, box, 6_000)
    const runningBeforeRelease = processRunning(longJob)
    const release = await runReleaseV2({
      serverHandle: real,
      executionSucceeded: result.success,
      rootSessionId: result.sessionId,
      ledger: result.ownershipLedger,
      liveObservation: result.liveObservation,
      runStartedAt: startedAt,
      deadlineMs: 0,
      sessionRetention: 50,
      logger: createMockLogger(),
    })

    // #then the run timed out with the shell still running, and the release is a stop, not a drain
    expect(result.success).toBe(false)
    expect(result.exitCode).toBe(130)
    expect(runningBeforeRelease).toBe(true)
    expect(release.drain.expired).toBe(false)

    // #and the shell is gone, the directory was confirmed quiet, and the server process has exited
    expect(processRunning(longJob)).toBe(false)
    expect(release.persistenceDeclineReason).toBeUndefined()
    await real.exited
    expect(() => process.kill(real.pid, 0)).toThrow()

    // #and no session is left claiming an execution the next run would resume
    expect(sessionClaims(box.dbPath).every(row => row.suspended === null)).toBe(true)
  }, 300_000)

  it('names a compaction that started and never ended when the deadline lands on a root held by it (fro-bot/agent#2376)', async () => {
    // #given the repro of #2376 (`s5-stall`): a 40k window, prompts that grow past it, a background shell whose exit
    // notice wakes the root onto a context that is due for compaction, and a summary request that never answers
    const box = createSandbox()
    sandboxes.push(box)
    const provider = await startScriptedProvider(
      [
        {tool: 'shell', args: {command: 'sleep 4', background: true}},
        {tool: 'shell', args: {command: 'echo filler-2'}},
        {tool: 'shell', args: {command: 'echo filler-3'}},
        {text: 'FINAL: all done.'},
      ],
      'ack',
      {promptTokens: [8_000, 22_000, 22_500, 26_000], holdSummary: true},
    )
    providers.push(provider)
    const real = await startRealServer(box, provider, [], {contextLimit: 40_000})
    coreWarning.mockClear()
    const startedAt = Date.now()

    // #when the execute phase runs into its deadline
    const result = await executePhase(real, box, 20_000)
    const release = await runReleaseV2({
      serverHandle: real,
      executionSucceeded: result.success,
      rootSessionId: result.sessionId,
      ledger: result.ownershipLedger,
      liveObservation: result.liveObservation,
      runStartedAt: startedAt,
      deadlineMs: 0,
      sessionRetention: 50,
      logger: createMockLogger(),
    })

    // #then the run timed out, and one structured line says the root was held by a compaction that never ended
    expect(result).toMatchObject({success: false, exitCode: 130})
    const logged = coreWarning.mock.calls.map(([line]) => JSON.parse(String(line)) as Record<string, unknown>)
    const timeoutIndex = logged.findIndex(entry => entry.message === 'Execution timeout reached')
    expect(timeoutIndex).toBeGreaterThanOrEqual(0)
    const diagnostics = logged.filter(entry => entry.message === 'Execution deadline diagnostics')
    expect(diagnostics).toHaveLength(1)
    expect(logged.indexOf(diagnostics[0] as Record<string, unknown>)).toBe(timeoutIndex + 1)
    expect(diagnostics[0]?.waitingOn).toContain('execution-not-ended')
    expect(diagnostics[0]).toMatchObject({
      compaction: {state: 'started-not-ended', open: [{role: 'root', reason: 'auto'}]},
    })
    // Heartbeats follow it (the stream was alive and said nothing more): the last event of substance is the compaction.
    const events = (diagnostics[0]?.recentEvents as {type: string}[])
      .map(event => event.type)
      .filter(type => type !== 'server.heartbeat')
    expect(events.at(-1)).toBe('session.compaction.started')
    expect(events).toContain('session.execution.started')
    // #and it carries no model text
    expect(JSON.stringify(diagnostics)).not.toContain('FINAL: all done.')
    expect(release.drain.expired).toBe(false)
  }, 300_000)

  describe('OpenCode automations are off', () => {
    it("fails the agent's create call and writes no row, though the operator config turns automations on", async () => {
      // #given an operator config that asks for automations, and a model that schedules a prompt through Code Mode
      const box = createSandbox()
      sandboxes.push(box)
      const provider = await startScriptedProvider([CREATE_AUTOMATION, {text: 'Done.'}])
      providers.push(provider)
      const real = await startRealServer(box, provider, [], {extra: {automations: true}})

      // #when the execute phase runs that call
      const result = await executePhase(real, box, 120_000)

      // #then the call was made, the server knows no such tool, and nothing was saved
      expect(result).toMatchObject({success: true, exitCode: 0})
      expect(toolOutput(provider)).toContain("Unknown tool 'automation.create'")
      expect(automationRows(box.dbPath)).toEqual([])
    }, 300_000)

    it('does not fire a due automation saved in a restored database', async () => {
      // #given a database holding an automation, as a run before this setting could leave it
      const box = createSandbox()
      sandboxes.push(box)
      const seedProvider = await startScriptedProvider([CREATE_AUTOMATION, {text: 'Done.'}])
      providers.push(seedProvider)
      const seed = await startRealServer(box, seedProvider, [], {contentOverrides: {automations: true}})
      await executePhase(seed, box, 120_000)
      await seed.shutdown()
      await seed.exited
      expect(automationRows(box.dbPath)).toEqual([{run_count: 0}])
      const db = new DatabaseSync(box.dbPath)
      try {
        db.prepare('UPDATE automation SET next_due_at = ?').run(Date.now() - 60_000)
      } finally {
        db.close()
      }

      // #when the Action starts its server on that database
      const provider = await startScriptedProvider([])
      providers.push(provider)
      await startRealServer(box, provider)
      // The scheduler runs a due row within a couple of seconds of the start.
      await new Promise(resolve => setTimeout(resolve, 10_000))

      // #then no prompt reached the model and the row never ran
      expect(provider.requests.filter(request => request.raw.includes(AUTOMATION_PROMPT))).toEqual([])
      expect(automationRows(box.dbPath)).toEqual([{run_count: 0}])
    }, 300_000)
  })

  describe("the agent's opencode CLI cannot start or reach a server (#2369)", () => {
    const REFUSAL =
      "opencode: this run's OpenCode server is managed by Fro Bot; the CLI cannot start or reach a server here"

    it('refuses `opencode api get`, starts no second server and writes no service.json, and still prints --version', async () => {
      // #given the real OpenCode directory on the job PATH, and a model whose shell runs the CLI the way the agent did in
      // run 45877265561
      const box = createSandbox()
      sandboxes.push(box)
      box.env.PATH = `${path.dirname(BINARY as string)}:${process.env.PATH ?? ''}`
      const provider = await startScriptedProvider([
        {tool: 'shell', args: {command: 'opencode api get /global/health; echo "API_EXIT=$?"'}},
        {tool: 'shell', args: {command: 'opencode --version; echo "VERSION_EXIT=$?"'}},
        {tool: 'shell', args: {command: 'opencode serve --service; echo "SERVE_EXIT=$?"'}},
        {tool: 'shell', args: {command: 'command -v opencode; echo "WHICH_EXIT=$?"'}},
        {text: 'Done.'},
      ])
      providers.push(provider)
      const real = await startRealServer(box, provider)

      // #when the execute phase runs those commands
      const result = await executePhase(real, box, 120_000)

      // #then no second server exists: no `serve --service` process that provably belongs to this run (its environment
      // names this test's own state directory). Other services on the host are not this test's: they are neither looked at
      // nor signalled. Checked first, and any process found is this run's own autostart, so it is stopped before anything
      // else can fail the test and leave it running.
      const owned = findServicesOwnedByState(box.env.XDG_STATE_HOME as string)
      killOwnedServices(owned)
      expect(owned).toEqual([])

      // #and every command ran and the run succeeded
      expect(result).toMatchObject({success: true, exitCode: 0})
      const output = toolOutput(provider)

      // #and the API call is refused with exit 2 and the one-line message
      expect(output).toContain('API_EXIT=2')
      expect(output).toContain(REFUSAL)
      expect(output).toContain('SERVE_EXIT=2')

      // #and no managed-server registration was written under the agent's state
      expect(serviceRegistrations(box.env.XDG_STATE_HOME as string)).toEqual([])

      // #and the version check the ce:connect skill makes still prints the pinned version, from the real binary
      expect(output).toContain(`opencode v${pin.version}`)
      expect(output).toContain('VERSION_EXIT=0')

      // #and the shell resolves `opencode` to the guard, not to the real binary's directory
      const resolved = /(\S*opencode)\nWHICH_EXIT=0/.exec(output)?.[1] ?? ''
      expect(path.dirname(resolved).startsWith(box.env.RUNNER_TEMP as string)).toBe(true)
      expect(path.basename(path.dirname(resolved)).startsWith('fro-bot-opencode-cli-')).toBe(true)
      expect(resolved).not.toBe(BINARY)

      // #and the guard goes with the server
      const guardDirectory = path.dirname(resolved)
      await real.shutdown()
      await real.exited
      expect(existsSync(guardDirectory)).toBe(false)
    }, 300_000)
  })
})

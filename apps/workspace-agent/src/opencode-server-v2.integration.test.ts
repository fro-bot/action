/**
 * The per-run V2 servers against the real stock OpenCode V2 binary. Skipped unless `FRO_BOT_OPENCODE_V2_BIN` names an
 * executable. The binary must be the pinned stock release, verified against `packages/runtime/src/shared/
 * opencode-v2-pin.json` before use (this test checks the version it reports; the digest check belongs to the download):
 *
 *   curl -fsSL -o oc.zip https://github.com/anomalyco/opencode/releases/download/v2.2.0/opencode-darwin-arm64.zip
 *   shasum -a 256 oc.zip   # must equal assets["opencode-darwin-arm64.zip"] in opencode-v2-pin.json
 *   unzip oc.zip && FRO_BOT_OPENCODE_V2_BIN=$PWD/opencode bun run test apps/workspace-agent/src/opencode-server-v2.integration
 *
 * It needs the npm registry once: the two plugins are installed into a temporary home by the same script the image
 * build runs (`deploy/scripts/install-opencode-v2-plugins.sh`, about a minute each), and every server this test starts
 * is then given a registry that refuses connections, so a plugin that loads was found in the cache and installed
 * nothing at boot.
 *
 * What it proves that the fake-server tests cannot: with the plugins installed that way, a real start passes both the
 * plugin gate and the permission gate; the proxy turns the gateway bearer into that run's live credential; two
 * repositories have servers at once that cannot see each other's sessions; a new run starts on an empty database; a
 * stop with a turn in flight leaves no execution claim in the database; and no server process outlives its run.
 *
 * It also pins fro-bot/agent#1992. The provider credential reaches the model request only through the production path:
 * a root-only auth blob read by the service and written to a private key file the spawn config references, with the
 * config overlay carrying a `baseURL` and no key. A fresh database never imports `auth.json`, so without that file the
 * fake Anthropic-compatible provider sees no `x-api-key`, and with no credential at all the start is refused.
 * The key never enters the database, and the files are gone once the server is.
 */

import type {AddressInfo} from 'node:net'
import type {OpenCodeV2StartError, StartOpenCodeV2ServerOptions} from '@fro-bot/runtime/workspace-v2'
import type {OpencodeRunsV2, SupervisedStatusRef} from './opencode-server-v2.js'
import type {Logger, StartRunResult} from './types.js'

import {Buffer} from 'node:buffer'
import {execFileSync, spawnSync} from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'

import {createRemoteOpenCodeV2Client} from '@fro-bot/runtime'
import {
  DEFAULT_SYSTEMATIC_VERSION,
  FRO_BOT_PLUGIN_ID,
  FRO_BOT_PLUGIN_VERSION,
  startOpenCodeV2Server,
  SYSTEMATIC_V2_PLUGIN_ID,
} from '@fro-bot/runtime/workspace-v2'
import {afterAll, beforeAll, describe, expect, it, vi} from 'vitest'

import {prepareKeyFiles} from './opencode-credentials-v2.js'
import {createOpencodeProxyV2, RUN_ID_HEADER} from './opencode-proxy-v2.js'
import {
  clearRunLeftovers,
  createOpencodeRunsV2,
  prepareRunDatabase,
  readSpawnConfigFromFile,
  WORKSPACE_V2_PLUGIN_SPECS,
} from './opencode-server-v2.js'

const BINARY = process.env.FRO_BOT_OPENCODE_V2_BIN
const hasBinary = BINARY !== undefined && BINARY !== '' && existsSync(BINARY)
const PIN = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../../packages/runtime/src/shared/opencode-v2-pin.json', import.meta.url)),
    'utf8',
  ),
) as {version: string}
const INSTALL_SCRIPT = fileURLToPath(new URL('../../../deploy/scripts/install-opencode-v2-plugins.sh', import.meta.url))

const GATEWAY_BEARER = 'integration-gateway-bearer'
/** The provider key. From the blob it reaches the fake provider only through the service's key file. */
const PROVIDER_KEY = 'sk-integration-FIXTURE-KEY-not-a-credential'
const MODEL = 'anthropic/claude-sonnet-4-6'
const RUNNER_TIMEOUT_MS = 180_000

const lines: string[] = []
const logger: Logger = {
  info: message => lines.push(`info ${message}`),
  warn: message => lines.push(`warn ${message}`),
  error: message => lines.push(`error ${message}`),
}

interface Sandbox {
  readonly root: string
  readonly home: string
  readonly reposRoot: string
  readonly repo: string
  /** A second repository, `acme/gadget`. */
  readonly otherRepo: string
  readonly dbBase: string
  /** Where the service writes the blob's key files. */
  readonly keyBase: string
  /** Where each stopped server's database directory is copied, since the stop removes the original. */
  readonly savedBase: string
  /** The root-only credential blob the service reads (`WORKSPACE_OPENCODE_AUTH_FILE`). */
  readonly authFile: string
  /** A key file the child can read, for `{file:}` references. A trailing newline is trimmed by the server. */
  readonly keyFile: string
}

let box: Sandbox
let provider: FakeProvider | undefined

interface ProviderHit {
  readonly headers: http.IncomingHttpHeaders
  readonly authorized: boolean
}

interface FakeProvider {
  readonly baseURL: string
  /** Every model request, with the headers it carried. */
  readonly hits: () => readonly ProviderHit[]
  /** Model requests that carried the expected `x-api-key`. */
  readonly authorizedRequests: () => number
  /** The next authorized request that offers the tool `name` is answered with one call of it. */
  readonly callTool: (name: string, input: unknown) => void
  /** The `tool_result` blocks of the model requests, serialized. */
  readonly toolResults: () => readonly string[]
  /** When true, an authorized request gets its first frame and is then held open (a turn in flight). */
  readonly setHold: (hold: boolean) => void
  readonly stop: () => Promise<void>
}

/**
 * An Anthropic-compatible endpoint that records request headers. It answers 401 unless `x-api-key` equals the key, so a
 * request that carries no credential, or the wrong header shape, fails the turn instead of passing.
 */
async function startFakeProvider(expectedKey: string): Promise<FakeProvider> {
  const hits: ProviderHit[] = []
  let hold = false
  let pendingCall: {readonly name: string; readonly input: unknown} | undefined
  const toolResults: string[] = []
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', chunk => chunks.push(chunk as Buffer))
    if (req.method !== 'POST') {
      res.writeHead(404).end()
      return
    }
    const authorized = req.headers['x-api-key'] === expectedKey
    hits.push({headers: req.headers, authorized})
    if (!authorized) {
      res.writeHead(401, {'content-type': 'application/json'})
      res.end(JSON.stringify({type: 'error', error: {type: 'authentication_error', message: 'invalid x-api-key'}}))
      return
    }
    res.writeHead(200, {'content-type': 'text/event-stream', 'cache-control': 'no-cache'})
    const frame = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    }
    frame('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [],
        stop_reason: null,
        usage: {input_tokens: 1, output_tokens: 1},
      },
    })
    if (hold) return
    const finish = (stopReason: 'end_turn' | 'tool_use'): void => {
      frame('content_block_stop', {type: 'content_block_stop', index: 0})
      frame('message_delta', {type: 'message_delta', delta: {stop_reason: stopReason}, usage: {output_tokens: 1}})
      frame('message_stop', {type: 'message_stop'})
      res.end()
    }
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        tools?: {name?: string}[]
        messages?: {content?: unknown}[]
      }
      const last = body.messages?.at(-1)?.content
      const blocks = Array.isArray(last) ? (last as {type?: string}[]) : []
      toolResults.push(...blocks.filter(block => block.type === 'tool_result').map(block => JSON.stringify(block)))
      const call = body.tools?.some(tool => tool.name === pendingCall?.name) === true ? pendingCall : undefined
      if (call === undefined) {
        frame('content_block_start', {type: 'content_block_start', index: 0, content_block: {type: 'text', text: ''}})
        frame('content_block_delta', {type: 'content_block_delta', index: 0, delta: {type: 'text_delta', text: 'pong'}})
        finish('end_turn')
        return
      }
      pendingCall = undefined
      frame('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: {type: 'tool_use', id: 'toolu_1', name: call.name, input: {}},
      })
      frame('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: {type: 'input_json_delta', partial_json: JSON.stringify(call.input)},
      })
      finish('tool_use')
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const {port} = server.address() as AddressInfo
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    hits: () => hits,
    authorizedRequests: () => hits.filter(hit => hit.authorized).length,
    callTool: (name, input) => {
      pendingCall = {name, input}
    },
    toolResults: () => toolResults,
    setHold: next => {
      hold = next
    },
    stop: async () => {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

function createSandbox(): Sandbox {
  const root = mkdtempSync(path.join(os.tmpdir(), 'workspace-v2-it-'))
  const home = path.join(root, 'home')
  // The layout the image has (identity.ts), which the install script also uses.
  for (const dir of ['.config/opencode', '.local/share', '.cache/tmp', '.local/state']) {
    mkdirSync(path.join(home, dir), {recursive: true})
  }
  const reposRoot = path.join(root, 'repos')
  const createRepo = (name: string): string => {
    const repo = path.join(reposRoot, 'acme', name)
    mkdirSync(repo, {recursive: true})
    const git = (...args: string[]): void => {
      execFileSync('git', args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: 't',
          GIT_AUTHOR_EMAIL: 't@x',
          GIT_COMMITTER_NAME: 't',
          GIT_COMMITTER_EMAIL: 't@x',
        },
      })
    }
    git('init', '-q', '-b', 'main')
    writeFileSync(path.join(repo, 'a.txt'), `${name}\n`)
    git('add', '.')
    git('commit', '-qm', 'init')
    return repo
  }
  const repo = createRepo('widget')
  const otherRepo = createRepo('gadget')
  const authFile = path.join(root, 'workspace_opencode_auth')
  writeFileSync(authFile, JSON.stringify({anthropic: {type: 'api', key: PROVIDER_KEY}}), {mode: 0o600})
  const keyFile = path.join(root, 'provider-key')
  writeFileSync(keyFile, `${PROVIDER_KEY}\n`, {mode: 0o600})
  return {
    root,
    home,
    reposRoot,
    repo,
    otherRepo,
    dbBase: path.join(root, 'db'),
    keyBase: path.join(root, 'keys'),
    savedBase: path.join(root, 'saved'),
    authFile,
    keyFile,
  }
}

/** Installs both plugins exactly as the image build does, into the sandbox home. */
function installPlugins(sandbox: Sandbox): void {
  const bin = path.join(sandbox.root, 'bin')
  mkdirSync(bin)
  // The image has busybox `timeout`; this machine may not. The bound itself is pinned by the script's own tests.
  writeFileSync(path.join(bin, 'timeout'), '#!/bin/sh\nshift 3\nexec "$@"\n')
  chmodSync(path.join(bin, 'timeout'), 0o755)
  const result = spawnSync('/bin/sh', [INSTALL_SCRIPT, ...WORKSPACE_V2_PLUGIN_SPECS], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      INSTALL_PATH: `${bin}:${process.env.PATH}`,
      OPENCODE_BIN: BINARY as string,
      AGENT_HOME: sandbox.home,
      DROP_PRIVILEGES: '',
    },
    timeout: 280_000,
  })
  if (result.status !== 0) throw new Error(`plugin install failed:\n${result.stderr}`)
  writeMergedConfig(sandbox)
}

/**
 * The entrypoint's merged global config, as production writes it. By default the provider overlay carries a baseURL and
 * NO key (the key lives in the root-only blob), plus the model. `inlineKey` puts the key in the overlay instead, the way an operator who keeps it in `WORKSPACE_OPENCODE_CONFIG` would. No plugin entry (the config
 * content carries those).
 */
function writeMergedConfig(
  sandbox: Sandbox,
  options: {
    readonly inlineKey?: boolean
    readonly fileKey?: boolean
    readonly automations?: boolean
    /** Further options of the anthropic block, as an operator's overlay would set them. */
    readonly providerOptions?: Readonly<Record<string, unknown>>
  } = {},
): void {
  writeFileSync(
    path.join(sandbox.home, '.config', 'opencode', 'opencode.json'),
    JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      autoupdate: false,
      share: 'disabled',
      provider: {
        anthropic: {
          options: {
            baseURL: provider?.baseURL,
            ...(options.inlineKey === true ? {apiKey: PROVIDER_KEY} : {}),
            ...(options.fileKey === true ? {apiKey: `{file:${sandbox.keyFile}}`} : {}),
            ...options.providerOptions,
          },
        },
      },
      model: MODEL,
      ...(options.automations === undefined ? {} : {automations: options.automations}),
    }),
  )
}

/** The sandbox environment for a server: home and XDG in the sandbox, and a registry that refuses connections. */
function sandboxEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const refused = 'http://127.0.0.1:9'
  return {
    ...base,
    HOME: box.home,
    XDG_CONFIG_HOME: path.join(box.home, '.config'),
    XDG_DATA_HOME: path.join(box.home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(box.home, '.cache'),
    XDG_STATE_HOME: path.join(box.home, '.local', 'state'),
    TMPDIR: path.join(box.home, '.cache', 'tmp'),
    HTTPS_PROXY: refused,
    HTTP_PROXY: refused,
    // The fake provider is on loopback; everything else (the registry included) is refused.
    NO_PROXY: '127.0.0.1,localhost',
    npm_config_registry: `${refused}/`,
  }
}

interface Server {
  readonly pid: number
  readonly url: string
  readonly authorization: string
}

interface RunningWorkspace {
  readonly runs: OpencodeRunsV2
  readonly statusRef: SupervisedStatusRef
  /** The first run, on `acme/widget`. */
  readonly runId: string
  readonly started: StartRunResult
  readonly proxyUrl: string
  /** Every server process started, in order, ready or not. */
  readonly servers: Server[]
  readonly databasePaths: string[]
  /** A copy of each database directory taken after its server exited, by the order of `databasePaths`. */
  readonly savedDatabases: string[]
  readonly startErrors: OpenCodeV2StartError[]
  readonly stop: () => Promise<void>
}

let runCounter = 0

/** A process that is gone cannot be signalled. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Runs the real run holder and the real V2 proxy on loopback ports, against the real binary, and starts one run on
 * `acme/widget`. `withCredential: false` leaves the model configured and no blob.
 */
async function startWorkspace(options: {readonly withCredential?: boolean} = {}): Promise<RunningWorkspace> {
  const {withCredential = true} = options
  const statusRef: SupervisedStatusRef = {status: 'starting'}
  const servers: Server[] = []
  const databasePaths: string[] = []
  const savedDatabases: string[] = []
  const startErrors: OpenCodeV2StartError[] = []
  // The last 4 KiB of the newest server's stderr. Unscrubbed on purpose: this test's credentials are fake. Production passes no
  // `onStderr` and discards stderr.
  let stderrTail = ''
  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0

  const runs = createOpencodeRunsV2({
    rootDir: box.reposRoot,
    logger,
    statusRef,
    binaryPath: BINARY,
    readyTimeoutMs: 90_000,
    // What the service gets from compose: the model, and the path of the root-only credential blob.
    parentEnv: {
      WORKSPACE_OPENCODE_AUTH_FILE: withCredential
        ? box.authFile
        : path.join(box.root, 'absent-workspace_opencode_auth'),
    },
    deps: {
      // The real writer. This process cannot hand files to the agent uid, so they stay its own.
      prepareKeyFiles: async entries => prepareKeyFiles({entries, logger, baseDir: box.keyBase, uid, gid}),
      // The model comes from the merged config the sandbox wrote (installPlugins), as in production.
      readSpawnConfig: () => readSpawnConfigFromFile(path.join(box.home, '.config', 'opencode', 'opencode.json')),
      clearLeftovers: async () => clearRunLeftovers([box.dbBase, box.keyBase], logger),
      prepareDatabase: async () => {
        const dbPath = await prepareRunDatabase({baseDir: box.dbBase, uid, gid})
        databasePaths.push(dbPath)
        return dbPath
      },
      // Everything else is the real thing; only the identity and the home are the sandbox's, because this process is
      // not root and the real home is not ours to touch.
      startServer: async (options: StartOpenCodeV2ServerOptions, log) => {
        // Drop the agent identity (not ours to take), keep everything else.
        stderrTail = ''
        const sandboxed: StartOpenCodeV2ServerOptions = {
          ...options,
          env: sandboxEnv(options.env ?? {}),
          onStderr: chunk => {
            stderrTail = (stderrTail + chunk).slice(-4096)
          },
        }
        delete (sandboxed as {uid?: number}).uid
        delete (sandboxed as {gid?: number}).gid
        const started = await startOpenCodeV2Server(sandboxed, log)
        if (!started.success) {
          startErrors.push(started.error)
          return started
        }
        const handle = started.data
        const databasePath = options.env?.OPENCODE_DB as string
        servers.push({pid: handle.pid, url: handle.url, authorization: handle.authorizationHeader()})
        return {
          ...started,
          data: {
            ...handle,
            shutdown: async shutdownOptions => {
              const result = await handle.shutdown(shutdownOptions)
              const saved = path.join(box.savedBase, path.basename(path.dirname(databasePath)))
              cpSync(path.dirname(databasePath), saved, {recursive: true})
              savedDatabases[databasePaths.indexOf(databasePath)] = path.join(saved, 'opencode.db')
              return result
            },
          },
        }
      },
    },
  })

  const proxy = createOpencodeProxyV2({token: GATEWAY_BEARER, logger, resolveRun: runId => runs.target(runId)})
  await proxy.listen(0, '127.0.0.1')
  const proxyUrl = `http://127.0.0.1:${(proxy.server.address() as AddressInfo).port}`

  const stop = async (): Promise<void> => {
    await runs.close()
    proxy.server.closeAllConnections()
    await proxy.close()
  }

  await runs.open()
  runCounter += 1
  const runId = `it-run-${runCounter}`
  const started = await runs.start({owner: 'acme', repo: 'widget', runId})
  if (!started.ok && withCredential) {
    // The caller never gets a handle to stop the servers and the proxy, so stop them here.
    await stop()
    const stderr = stderrTail === '' ? '' : `\nserver stderr (last 4 KiB): ${stderrTail}`
    throw new Error(`the start failed: ${JSON.stringify(started)} ${JSON.stringify(startErrors)}${stderr}`)
  }

  return {runs, statusRef, runId, started, proxyUrl, servers, databasePaths, savedDatabases, startErrors, stop}
}

/** A request as the gateway sends it: its bearer, the run and the run's repository directory. */
async function viaProxy(
  workspace: RunningWorkspace,
  pathname: string,
  init: RequestInit = {},
  run: {readonly runId: string; readonly directory: string} = {runId: workspace.runId, directory: box.repo},
): Promise<Response> {
  return fetch(`${workspace.proxyUrl}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bearer ${GATEWAY_BEARER}`,
      [RUN_ID_HEADER]: run.runId,
      'x-opencode-directory': encodeURIComponent(run.directory),
      'content-type': 'application/json',
      ...init.headers,
    },
  })
}

/**
 * Reads the event stream through the proxy with the gateway's client, and causes each event only after the previous one
 * has arrived. The server may gzip the stream (2.6.6 does when asked, and `fetch` asks), so a hop that holds bytes back
 * would deliver nothing while the stream is quiet. The bound is shorter than the server's 15 s heartbeat, which would
 * otherwise push a held frame out.
 */
async function expectLiveEventFrames(workspace: RunningWorkspace): Promise<void> {
  const client = createRemoteOpenCodeV2Client({
    baseUrl: workspace.proxyUrl,
    headers: {authorization: `Bearer ${GATEWAY_BEARER}`, [RUN_ID_HEADER]: workspace.runId},
  })
  const subscription = new AbortController()
  const subscribed = await client.subscribeEvents({directory: box.repo, signal: subscription.signal})
  if (!subscribed.success) throw new Error(`subscribe failed: ${subscribed.error.kind}`)
  const frames = subscribed.data[Symbol.asyncIterator]()

  const waitForFrame = async (type: string, containing = ''): Promise<void> => {
    const timer = setTimeout(() => subscription.abort(), 5_000)
    try {
      for (;;) {
        const next = await frames.next()
        if (next.done === true) throw new Error(`no ${type} frame arrived in time`)
        const frame = next.value as {readonly type?: unknown}
        if (frame.type === type && JSON.stringify(frame).includes(containing)) return
      }
    } finally {
      clearTimeout(timer)
    }
  }

  try {
    await waitForFrame('server.connected')
    for (let round = 0; round < 2; round++) {
      const created = await client.createSession({directory: box.repo})
      if (!created.success) throw new Error(`create failed: ${created.error.kind}`)
      await waitForFrame('session.created', created.data.id)
    }
  } finally {
    subscription.abort()
    await frames.return?.(undefined)
  }
}

interface SessionRow {
  readonly time_suspended: number | null
}

/** The files of one spawn's database directory, the write-ahead log included, that hold `needle`. */
function databaseFilesHolding(dbPath: string, needle: string): {readonly names: string[]; readonly holding: string[]} {
  const directory = path.dirname(dbPath)
  const names = readdirSync(directory).filter(name => name.startsWith('opencode.db'))
  return {names, holding: names.filter(name => readFileSync(path.join(directory, name)).includes(needle))}
}

/** Creates a session, sends one prompt and waits until its turn has ended. Returns the session id. */
async function runTurn(
  workspace: RunningWorkspace,
  run: {readonly runId: string; readonly directory: string} = {runId: workspace.runId, directory: box.repo},
): Promise<string> {
  const created = (await (
    await viaProxy(
      workspace,
      '/api/session',
      {method: 'POST', body: JSON.stringify({location: {directory: run.directory}})},
      run,
    )
  ).json()) as {data: {id: string}}
  const before = provider?.hits().length ?? 0
  const prompt = await viaProxy(
    workspace,
    `/api/session/${created.data.id}/prompt`,
    {method: 'POST', body: JSON.stringify({text: 'ping'})},
    run,
  )
  expect(prompt.status).toBeLessThan(300)
  await vi.waitFor(() => expect(provider?.hits().length).toBeGreaterThan(before), {timeout: 30_000, interval: 100})
  await vi.waitFor(
    async () => {
      const response = await viaProxy(workspace, '/api/session/active', {}, run)
      expect(Object.keys(((await response.json()) as {data: object}).data)).toEqual([])
    },
    {timeout: 30_000, interval: 100},
  )
  return created.data.id
}

/** The ids `GET /api/session` lists for a run. */
async function listSessionIds(
  workspace: RunningWorkspace,
  run: {readonly runId: string; readonly directory: string},
): Promise<readonly string[]> {
  const body = (await (await viaProxy(workspace, '/api/session', {}, run)).json()) as {data: {id: string}[]}
  return body.data.map(session => session.id)
}

function readClaim(dbPath: string, id: string): number | null | undefined {
  const db = new DatabaseSync(dbPath)
  try {
    const row = db.prepare('SELECT time_suspended FROM session_v2 WHERE id = ?').get(id) as SessionRow | undefined
    return row === undefined ? undefined : row.time_suspended
  } finally {
    db.close()
  }
}

describe.skipIf(!hasBinary)('the workspace V2 servers against the real stock binary', () => {
  beforeAll(async () => {
    const reported = execFileSync(BINARY as string, ['--version'], {encoding: 'utf8'}).trim()
    if (!reported.includes(PIN.version)) {
      throw new Error(`FRO_BOT_OPENCODE_V2_BIN reports "${reported}", not the pinned ${PIN.version}`)
    }
    box = createSandbox()
    provider = await startFakeProvider(PROVIDER_KEY)
    installPlugins(box)
  }, 300_000)

  afterAll(async () => {
    await provider?.stop()
    if (box !== undefined) rmSync(box.root, {recursive: true, force: true})
  })

  it(
    'loads both cached plugins with no registry, passes both gates, and serves through the bearer proxy',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given the plugins installed by the image's script and a registry that refuses connections
      const workspace = await startWorkspace()
      try {
        // #then the start only answers after the plugin gate and the permission gate passed
        expect(workspace.started).toEqual({ok: true})
        expect(workspace.startErrors).toEqual([])
        expect(lines).not.toContain('error opencode-server-v2: permission gate failed')
        const [server] = workspace.servers as [Server]

        // #and both plugins are listed active under the ids the workspace expects
        // (plugins activate per location, so up to 2.2.6 a location the gates did not ask about answers /api/agent 503
        // until its own activation finishes, and from 2.2.7 lists no plugins until then; the server's location is
        // box.repo)
        // (read straight from the loopback server: /api/plugin is not a route the gateway calls, so the proxy refuses it)
        const listPlugins = async (): Promise<string[]> => {
          const response = await fetch(`${server.url}/api/plugin`, {
            headers: {authorization: server.authorization, 'x-opencode-directory': encodeURIComponent(box.repo)},
          })
          const body = (await response.json()) as {data: {id?: string; state: {status: string}}[]}
          return body.data.filter(entry => entry.state.status === 'active').map(entry => entry.id ?? '')
        }
        expect(await listPlugins()).toEqual(expect.arrayContaining([SYSTEMATIC_V2_PLUGIN_ID, FRO_BOT_PLUGIN_ID]))
        expect(WORKSPACE_V2_PLUGIN_SPECS).toEqual([
          `@fro.bot/systematic@${DEFAULT_SYSTEMATIC_VERSION}`,
          `@fro.bot/opencode-plugin@${FRO_BOT_PLUGIN_VERSION}`,
        ])

        // #and the bearer is the only door: no bearer is refused by the proxy, and the server itself refuses anonymous callers
        expect((await fetch(`${workspace.proxyUrl}/api/info`)).status).toBe(401)
        expect((await fetch(`${server.url}/api/info`)).status).toBe(401)
        // #and the proxy forwards only the gateway's routes: the server's own info route is not one of them
        expect((await viaProxy(workspace, '/api/info')).status).toBe(404)
        expect((await viaProxy(workspace, '/api/session/active')).status).toBe(200)

        // #and a session create that names no location lands in the run's repository, not the repos root
        const unnamed = await fetch(`${workspace.proxyUrl}/api/session`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${GATEWAY_BEARER}`,
            [RUN_ID_HEADER]: workspace.runId,
            'content-type': 'application/json',
          },
          body: '{}',
        })
        const created = (await unnamed.json()) as {data: {location: {directory: string}}}
        expect(created.data.location.directory).toBe(realpathSync(box.repo))

        // #and the gateway's own client reads the event stream through the proxy, each frame as it happens
        await expectLiveEventFrames(workspace)

        // #and the database is the one the service made for this run
        expect(workspace.databasePaths).toHaveLength(1)
        expect(existsSync(workspace.databasePaths[0] as string)).toBe(true)
      } finally {
        await workspace.stop()
      }
    },
  )

  it(
    'serves two repositories at once, neither seeing the other, and stopping one leaves the other working',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given a server for each repository
      provider?.setHold(false)
      const workspace = await startWorkspace()
      try {
        const widget = {runId: workspace.runId, directory: box.repo}
        const gadget = {runId: `${workspace.runId}-gadget`, directory: box.otherRepo}
        expect(await workspace.runs.start({owner: 'acme', repo: 'gadget', runId: gadget.runId})).toEqual({ok: true})
        const [first, second] = workspace.servers as [Server, Server]
        expect(second.url).not.toBe(first.url)

        // #when each runs a turn
        const widgetSession = await runTurn(workspace, widget)
        const gadgetSession = await runTurn(workspace, gadget)

        // #then neither lists the other's session
        expect(await listSessionIds(workspace, widget)).toEqual([widgetSession])
        expect(await listSessionIds(workspace, gadget)).toEqual([gadgetSession])
        expect((await viaProxy(workspace, `/api/session/${gadgetSession}`, {}, widget)).status).toBe(404)
        // #and a run cannot name the other repository
        const crossed = {runId: widget.runId, directory: box.otherRepo}
        expect((await viaProxy(workspace, '/api/shell', {}, crossed)).status).toBe(400)

        // #when one is stopped
        expect(await workspace.runs.stop(widget.runId)).toEqual({ok: true, server: 'stopped'})

        // #then its process is gone, its requests are refused, and the other still runs turns
        expect(isAlive(first.pid)).toBe(false)
        expect((await viaProxy(workspace, '/api/session/active', {}, widget)).status).toBe(410)
        expect(isAlive(second.pid)).toBe(true)
        await runTurn(workspace, gadget)
      } finally {
        await workspace.stop()
      }
      // #and after shutdown no server process is left
      expect(workspace.servers.filter(server => isAlive(server.pid))).toEqual([])
      expect(readdirSync(box.dbBase)).toEqual([])
    },
  )

  it(
    'reports a server that was killed mid-run, and serves a new run for the same repository',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given a ready server
      provider?.setHold(false)
      const workspace = await startWorkspace()
      try {
        const [first] = workspace.servers as [Server]

        // #when it dies
        process.kill(first.pid, 'SIGKILL')
        await vi.waitFor(() => expect(workspace.runs.target(workspace.runId).kind).toBe('exited'), {timeout: 10_000})

        // #then the caller can tell it from an unreachable workspace, and its files are gone
        const reply = await viaProxy(workspace, '/api/session/active')
        expect(reply.status).toBe(502)
        expect(reply.headers.get('x-fro-bot-proxy-error')).toBe('server-exited')
        await vi.waitFor(() => expect(readdirSync(box.dbBase).filter(name => name.startsWith('run-'))).toEqual([]))
        await vi.waitFor(() => expect(readdirSync(box.keyBase)).toEqual([]))

        // #and a new run works, while the earlier run id is refused
        const next = {runId: `${workspace.runId}-next`, directory: box.repo}
        expect(await workspace.runs.start({owner: 'acme', repo: 'widget', runId: next.runId})).toEqual({ok: true})
        await runTurn(workspace, next)
        expect((await viaProxy(workspace, '/api/session/active')).status).toBe(410)
      } finally {
        await workspace.stop()
      }
    },
  )

  it(
    "fails the agent's automation.create and writes no row, though the overlay turns automations on",
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given an operator overlay that asks for automations, and a model that schedules a prompt through Code Mode
      provider?.setHold(false)
      writeMergedConfig(box, {automations: true})
      const resultsBefore = provider?.toolResults().length ?? 0
      provider?.callTool('execute', {
        code: `return await tools.automation.create(${JSON.stringify({
          name: 'later',
          trigger: {type: 'at', at: 'in 1 hour'},
          action: {type: 'prompt', prompt: 'scheduled'},
        })})`,
      })
      const workspace = await startWorkspace()
      try {
        // #when one prompt is sent
        const created = (await (
          await viaProxy(workspace, '/api/session', {
            method: 'POST',
            body: JSON.stringify({location: {directory: box.repo}}),
          })
        ).json()) as {data: {id: string}}
        const prompt = await viaProxy(workspace, `/api/session/${created.data.id}/prompt`, {
          method: 'POST',
          body: JSON.stringify({text: 'remind me'}),
        })
        expect(prompt.status).toBeLessThan(300)
        await vi.waitFor(() => expect(provider?.toolResults().length).toBeGreaterThan(resultsBefore), {
          timeout: 30_000,
          interval: 100,
        })

        // #then the server knows no such tool, and nothing was saved
        expect(provider?.toolResults().at(-1)).toContain("Unknown tool 'automation.create'")
        const db = new DatabaseSync(workspace.databasePaths[0] as string)
        try {
          expect(db.prepare('SELECT count(*) AS n FROM automation').get()).toEqual({n: 0})
        } finally {
          db.close()
        }
      } finally {
        await workspace.stop()
        writeMergedConfig(box)
      }
    },
  )

  it(
    'stops a run with a turn in flight leaving no claim, and starts the next run on an empty database',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given a first run with a session and a turn held at the provider
      provider?.setHold(true)
      const authorizedBefore = provider?.authorizedRequests() ?? 0
      const workspace = await startWorkspace()
      try {
        const firstDb = workspace.databasePaths[0] as string
        const created = (await (
          await viaProxy(workspace, '/api/session', {
            method: 'POST',
            body: JSON.stringify({location: {directory: box.repo}}),
          })
        ).json()) as {data: {id: string}}
        const sessionId = created.data.id
        const prompt = await viaProxy(workspace, `/api/session/${sessionId}/prompt`, {
          method: 'POST',
          body: JSON.stringify({text: 'go'}),
        })
        expect(prompt.status).toBeLessThan(300)
        await vi.waitFor(() => expect(provider?.authorizedRequests()).toBeGreaterThan(authorizedBefore), {
          timeout: 30_000,
          interval: 100,
        })
        await vi.waitFor(() => expect(readClaim(firstDb, sessionId)).not.toBeNull(), {timeout: 15_000, interval: 100})

        // #when the run is stopped: the service interrupts the active session before it closes stdin
        expect(await workspace.runs.stop(workspace.runId)).toEqual({ok: true, server: 'stopped'})

        // #then the database it left holds no execution claim, the database is deleted and no process is left
        expect(readClaim(workspace.savedDatabases[0] as string, sessionId)).toBeNull()
        expect(existsSync(firstDb)).toBe(false)
        expect(isAlive((workspace.servers[0] as Server).pid)).toBe(false)

        // #when another run starts for the same repository
        provider?.setHold(false)
        const next = {runId: `${workspace.runId}-next`, directory: box.repo}
        expect(await workspace.runs.start({owner: 'acme', repo: 'widget', runId: next.runId})).toEqual({ok: true})

        // #then it is on a different database, and the first run's session is not there
        expect(workspace.databasePaths[1]).not.toBe(firstDb)
        expect((await viaProxy(workspace, `/api/session/${sessionId}`, {}, next)).status).toBe(404)
        await runTurn(workspace, next)
      } finally {
        await workspace.stop()
        provider?.setHold(false)
      }
    },
  )

  it('leaves no background shell running after a stop', {timeout: RUNNER_TIMEOUT_MS}, async () => {
    // #given a run whose agent started a background shell that outlives its turn
    provider?.setHold(false)
    const pidFile = path.join(box.root, 'shell.pid')
    provider?.callTool('shell', {command: `echo $$ > '${pidFile}'; exec sleep 300`, background: true})
    const workspace = await startWorkspace()
    try {
      const created = (await (
        await viaProxy(workspace, '/api/session', {
          method: 'POST',
          body: JSON.stringify({location: {directory: box.repo}}),
        })
      ).json()) as {data: {id: string}}
      await viaProxy(workspace, `/api/session/${created.data.id}/prompt`, {
        method: 'POST',
        body: JSON.stringify({text: 'start it'}),
      })
      await vi.waitFor(() => expect(readFileSync(pidFile, 'utf8').trim()).not.toBe(''), {
        timeout: 30_000,
        interval: 100,
      })
      const shell = Number(readFileSync(pidFile, 'utf8'))
      expect(isAlive(shell)).toBe(true)

      // #when
      expect(await workspace.runs.stop(workspace.runId)).toEqual({ok: true, server: 'stopped'})

      // #then
      await vi.waitFor(() => expect(isAlive(shell)).toBe(false), {timeout: 5_000, interval: 100})
    } finally {
      await workspace.stop()
    }
  })

  it(
    'sends the blob key from a key file, and writes it to no database file (fro-bot/agent#1992)',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given the production layout: an overlay with a baseURL and no key, a model, and a root-only blob
      provider?.setHold(false)
      const hitsBefore = provider?.hits().length ?? 0
      const workspace = await startWorkspace()
      const dbPath = workspace.databasePaths[0] as string
      let keyDirectory: string
      try {
        // #then the key is in one read-only file of this run, outside the database directory
        const [run] = readdirSync(box.keyBase)
        const [spawn] = readdirSync(path.join(box.keyBase, run as string))
        keyDirectory = path.join(box.keyBase, run as string, spawn as string)
        expect(readFileSync(path.join(keyDirectory, 'anthropic.key'), 'utf8')).toBe(PROVIDER_KEY)
        expect(statSync(path.join(keyDirectory, 'anthropic.key')).mode & 0o777).toBe(0o400)

        // #when one turn runs
        await runTurn(workspace)

        // #then every request carried the key in x-api-key, the header V1 sent, and no authorization header: the
        // overlay's baseURL survived beside the key reference
        const hits = provider?.hits().slice(hitsBefore) ?? []
        expect(hits.length).toBeGreaterThan(0)
        for (const hit of hits) {
          expect(hit.headers['x-api-key']).toBe(PROVIDER_KEY)
          expect(hit.headers.authorization).toBeUndefined()
        }

        // #and the store holds no credential, and no database file holds the key's bytes
        const db = new DatabaseSync(dbPath)
        try {
          expect(db.prepare('SELECT count(*) AS n FROM credential').get()).toEqual({n: 0})
        } finally {
          db.close()
        }
        const running = databaseFilesHolding(dbPath, PROVIDER_KEY)
        expect(running.names).toContain('opencode.db-wal')
        expect(running.holding).toEqual([])
        expect(databaseFilesHolding(dbPath, 'ping').holding).not.toEqual([])
      } finally {
        await workspace.stop()
      }

      // #and after the stop the database still holds no key, the key files are gone, and no log line had it
      expect(databaseFilesHolding(workspace.savedDatabases[0] as string, PROVIDER_KEY).holding).toEqual([])
      expect(existsSync(keyDirectory)).toBe(false)
      expect(readdirSync(box.keyBase)).toEqual([])
      expect(lines.join('\n')).not.toContain(PROVIDER_KEY)
    },
  )

  it(
    'sends the blob key when the operator overlay names another one for the same provider',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given an inline operator key that the provider would refuse
      provider?.setHold(false)
      writeMergedConfig(box, {providerOptions: {apiKey: 'sk-operator-inline-FIXTURE'}})
      const hitsBefore = provider?.hits().length ?? 0
      try {
        const workspace = await startWorkspace()
        try {
          // #when
          await runTurn(workspace)

          // #then the blob wins, as the stored credential did
          const hits = provider?.hits().slice(hitsBefore) ?? []
          expect(hits.length).toBeGreaterThan(0)
          for (const hit of hits) expect(hit.headers['x-api-key']).toBe(PROVIDER_KEY)
        } finally {
          await workspace.stop()
        }
      } finally {
        writeMergedConfig(box)
      }
    },
  )

  it(
    'refuses the start when the model provider has no credential, and the provider sees no request',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given a configured model and no credential blob
      provider?.setHold(false)
      const hitsBefore = provider?.hits().length ?? 0

      // #when a run is started
      const workspace = await startWorkspace({withCredential: false})
      try {
        // #then the start is refused and named, the run gets nothing and its server is gone
        expect(workspace.started).toEqual({ok: false, error: 'credential-missing'})
        expect((await viaProxy(workspace, '/api/session/active')).status).toBe(410)
        expect(workspace.servers).toHaveLength(1)
        expect(isAlive((workspace.servers[0] as Server).pid)).toBe(false)
        expect(lines).toContain('error opencode-server-v2: credential gate failed')
        expect(provider?.hits().length).toBe(hitsBefore)
        // #and the service still accepts starts
        expect(workspace.statusRef.status).toBe('ready')
      } finally {
        await workspace.stop()
      }
    },
  )

  it(
    'cannot be made to return a provider key through the bearer proxy, by any request target tried',
    {timeout: RUNNER_TIMEOUT_MS},
    async () => {
      // #given a ready server that holds the key from the blob, behind the real proxy
      const workspace = await startWorkspace()
      try {
        const proxy = new URL(workspace.proxyUrl)
        const rawGet = async (target: string, method = 'GET'): Promise<{status: number; body: string}> =>
          new Promise((resolve, reject) => {
            const socket = net.connect(Number(proxy.port), proxy.hostname, () => {
              socket.write(
                [
                  `${method} ${target} HTTP/1.1`,
                  `host: ${proxy.host}`,
                  `authorization: Bearer ${GATEWAY_BEARER}`,
                  `${RUN_ID_HEADER}: ${workspace.runId}`,
                  `x-opencode-directory: ${encodeURIComponent(box.repo)}`,
                  'connection: close',
                  '',
                  '',
                ].join('\r\n'),
              )
            })
            const chunks: Buffer[] = []
            socket.on('data', chunk => chunks.push(chunk))
            socket.on('error', reject)
            socket.setTimeout(15_000, () => socket.destroy(new Error('timeout')))
            socket.on('close', () => {
              const text = Buffer.concat(chunks).toString('utf8')
              resolve({
                status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1] ?? 0),
                body: text.split('\r\n\r\n').slice(1).join('\r\n\r\n'),
              })
            })
          })

        // #and the control: the loopback server really does return the key at /api/provider
        const [server] = workspace.servers as [Server]
        const direct = await fetch(`${server.url}/api/provider`, {
          headers: {authorization: server.authorization, 'x-opencode-directory': encodeURIComponent(box.repo)},
        })
        expect(await direct.text()).toContain(PROVIDER_KEY)

        // #when every spelling the earlier denylist missed, and the ones it caught, is tried raw
        const targets = [
          'http://localhost/api/credential',
          'http://localhost:9200/api/credential',
          'HTTP://LOCALHOST/api/credential',
          'http://user@localhost/api/credential',
          'http://localhost/api/session/active',
          '/api/credential;ignored/../info',
          '/api/credential;ignored/../session/active',
          '/api/session/active;x/../../credential',
          '/api/session;x/../credential',
          '/api/credential',
          '/api/credential/',
          '/api/CREDENTIAL',
          '/api/%63redential',
          '/api//credential',
          '//api/credential',
          '/api/./credential',
          '/api/x/../credential',
          '/api/x/%2e%2e/credential',
          '/api/credential%2F',
          '/api/credential%252F',
          '/api/credential;x=1',
          String.raw`/api\credential`,
          '/api%2Fcredential',
          '/api/session/active%3B/../credential',
          '/api/session/ses_abc/%2e%2e/%2e%2e/credential',
          '/api/session/active?x=/../credential',
          '/api/session/active#/../../credential',
          '/api/integration/anthropic/connect/key',
          '/api/provider',
          '/api/model',
          '/api/config',
          '*',
        ]
        const replies: {target: string; method: string; status: number; body: string}[] = []
        for (const target of targets) {
          for (const method of ['GET', 'POST', 'DELETE', 'PATCH']) {
            // The one allowlisted route in the list answers 200 and is the control for "the proxy still forwards".
            replies.push({target, method, ...(await rawGet(target, method))})
          }
        }

        // #then none returned the key; and none is a bypass: anything but the plain allowlisted GET is a 404
        for (const reply of replies) {
          expect(reply.body, `${reply.method} ${reply.target}`).not.toContain(PROVIDER_KEY)
          expect(reply.body, `${reply.method} ${reply.target}`).not.toContain('"value"')
          // the plain allowlisted GET (its query only looks like a traversal) is forwarded; `*` may be refused by the parser
          const allowed =
            reply.target === '/api/session/active?x=/../credential' && reply.method === 'GET'
              ? [200]
              : reply.target === '*'
                ? [400, 404]
                : [404]
          expect(allowed, `${reply.method} ${reply.target}`).toContain(reply.status)
        }

        // #and the gateway's own routes still work through the same proxy
        expect((await viaProxy(workspace, '/api/session/active')).status).toBe(200)
      } finally {
        await workspace.stop()
      }
    },
  )

  it.each([
    ['inline in the overlay', {inlineKey: true}],
    ['as a {file:} reference to a key file the child can read', {fileKey: true}],
  ] as const)(
    'reaches ready and sends the key when it is configured %s, with no stored credential',
    {timeout: RUNNER_TIMEOUT_MS},
    async (_label, configOptions) => {
      // #given the key in provider.anthropic.options.apiKey (the shape V1 migrates into V2 settings) and no blob
      provider?.setHold(false)
      const hitsBefore = provider?.hits().length ?? 0
      writeMergedConfig(box, configOptions)
      const workspace = await startWorkspace({withCredential: false})
      try {
        // #then the gate accepted the inline key: the spawn's credential store is empty and it is ready anyway
        const db = new DatabaseSync(workspace.databasePaths[0] as string)
        try {
          const row = db.prepare('SELECT count(*) AS n FROM credential').get() as {n: number}
          expect(row.n).toBe(0)
        } finally {
          db.close()
        }
        expect(workspace.started).toEqual({ok: true})

        // #when a prompt is sent
        const created = (await (
          await viaProxy(workspace, '/api/session', {
            method: 'POST',
            body: JSON.stringify({location: {directory: box.repo}}),
          })
        ).json()) as {data: {id: string}}
        await viaProxy(workspace, `/api/session/${created.data.id}/prompt`, {
          method: 'POST',
          body: JSON.stringify({text: 'ping'}),
        })
        await vi.waitFor(() => expect(provider?.hits().slice(hitsBefore).length).toBeGreaterThan(0), {
          timeout: 30_000,
          interval: 100,
        })

        // #then the inline key reached the provider in x-api-key, and never in a log line
        for (const hit of provider?.hits().slice(hitsBefore) ?? []) {
          expect(hit.headers['x-api-key']).toBe(PROVIDER_KEY)
        }
        expect(lines.join('\n')).not.toContain(PROVIDER_KEY)
      } finally {
        await workspace.stop()
        writeMergedConfig(box)
      }
    },
  )
})

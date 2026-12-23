/**
 * Shared pieces of the real-binary V2 integration suites: a temp sandbox (HOME, XDG dirs and a git checkout), a scripted
 * OpenAI-compatible model that records every request, and a real server started against the pinned stock binary.
 *
 * Both suites run only when `FRO_BOT_OPENCODE_V2_BIN` names that binary (see `execute-v2.integration.test.ts`).
 */

import type {AddressInfo} from 'node:net'
import type {CredentialDisposition, OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import {Buffer} from 'node:buffer'
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {ACTION_TRACING_OFF, DEFAULT_OPENCODE_V2_TIMEOUTS} from '@fro-bot/runtime'
import {createMockLogger, unwrapOk} from '../../shared/test-helpers.js'
import {disposeSandboxes} from './sandbox-dispose.fixture.js'
import {startActionOpenCodeV2} from './v2-server.js'

export const BINARY = process.env.FRO_BOT_OPENCODE_V2_BIN
export const hasBinary = BINARY !== undefined && BINARY !== '' && existsSync(BINARY)

export const CANARY = 'sk-fake-CANARY-execution-5b1d'
export const MODEL = 'fake/fixture-model'

export interface Sandbox {
  readonly root: string
  readonly repo: string
  readonly dbPath: string
  readonly authPath: string
  readonly cacheHome: string
  readonly env: NodeJS.ProcessEnv
}

/** Every server a suite started; its `afterAll` shuts them down. */
export const handles: OpenCodeV2ServerHandle[] = []

let sharedPluginCache: string | undefined

/**
 * One XDG cache home for every sandbox of this suite file. The plugin install writes about half a GiB into it.
 * `startActionOpenCodeV2` checks that cache before it installs (`arePluginsCachedV2`), and the suites no longer install
 * on their own, so each file pays for the install once instead of once per test. No test asserts a fresh install.
 * Created on first use and removed by `disposeSuite`.
 */
function sharedPluginCacheHome(): string {
  sharedPluginCache ??= mkdtempSync(path.join(os.tmpdir(), 'v2-exec-it-cache-'))
  return sharedPluginCache
}

/** The shared plugin cache directory, once a sandbox has created it. */
export function sharedPluginCacheRoots(): readonly string[] {
  return sharedPluginCache === undefined ? [] : [sharedPluginCache]
}

/**
 * The longest a server's own shutdown can run: it interrupts owned sessions for up to `interruptSettleTimeoutMs`, waits
 * `exitTimeoutMs` for the exit and `killConfirmTimeoutMs` after a SIGKILL (`DEFAULT_OPENCODE_V2_TIMEOUTS`), plus 3 s of slack. The
 * suites override only `agentReadyTimeoutMs`, so the defaults hold.
 */
export const SERVER_SHUTDOWN_DEADLINE_MS =
  DEFAULT_OPENCODE_V2_TIMEOUTS.interruptSettleTimeoutMs +
  DEFAULT_OPENCODE_V2_TIMEOUTS.exitTimeoutMs +
  DEFAULT_OPENCODE_V2_TIMEOUTS.killConfirmTimeoutMs +
  3_000

/** A scripted provider stops by closing its HTTP server; no budget behind it, so a short deadline. */
export const PROVIDER_STOP_DEADLINE_MS = 5_000

/**
 * The `afterAll` of a suite file: shuts every started server down, stops the providers, and removes every sandbox and the
 * shared plugin cache, whatever failed before. Worst case is both deadlines in sequence (20 s + 5 s), inside the suites'
 * 60 s hook budget.
 */
export async function disposeSuite(
  sandboxes: readonly Sandbox[],
  providers: readonly Provider[],
  remove?: (root: string) => void,
): Promise<void> {
  const roots = [...sandboxes.map(box => box.root), ...sharedPluginCacheRoots()]
  try {
    await disposeSandboxes({
      handles,
      providers,
      roots,
      serverTimeoutMs: SERVER_SHUTDOWN_DEADLINE_MS,
      providerTimeoutMs: PROVIDER_STOP_DEADLINE_MS,
      ...(remove === undefined ? {} : {remove}),
    })
  } finally {
    sharedPluginCache = undefined
  }
}

export function createSandbox(): Sandbox {
  const root = mkdtempSync(path.join(os.tmpdir(), 'v2-exec-it-'))
  const home = path.join(root, 'home')
  const cache = sharedPluginCacheHome()
  const [config, data, state, tmp] = ['config', 'data', 'state', 'tmp'].map(name => {
    const dir = path.join(home, name)
    mkdirSync(dir, {recursive: true})
    return dir
  }) as [string, string, string, string]
  const repo = path.join(root, 'repo')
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
  writeFileSync(path.join(repo, 'a.txt'), 'hello\n')
  git('add', '.')
  git('commit', '-qm', 'init')
  const runnerTemp = path.join(root, 'runner-temp')
  mkdirSync(runnerTemp, {recursive: true})
  const dataDir = path.join(data, 'opencode')
  mkdirSync(dataDir, {recursive: true})
  return {
    root,
    repo,
    dbPath: path.join(dataDir, 'opencode.db'),
    authPath: path.join(dataDir, 'auth.json'),
    cacheHome: cache,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: config,
      XDG_DATA_HOME: data,
      XDG_CACHE_HOME: cache,
      XDG_STATE_HOME: state,
      TMPDIR: tmp,
      RUNNER_TEMP: runnerTemp,
      OPENCODE_DISABLE_MODELS_FETCH: '1',
    },
  }
}

export interface ModelRequest {
  readonly hasTools: boolean
  readonly toolNames: readonly string[]
  readonly raw: string
}

export interface Provider {
  readonly baseURL: string
  readonly requests: ModelRequest[]
  readonly stop: () => Promise<void>
}

/** `usage` true reports a small fixed prompt; a number reports that many prompt tokens (it drives compaction). */
export function sse(
  res: http.ServerResponse,
  delta: Record<string, unknown>,
  finish: string | null,
  usage: boolean | number = false,
): void {
  res.write(
    `data: ${JSON.stringify({
      id: 'c',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'fixture-model',
      choices: [{index: 0, delta, finish_reason: finish}],
      ...(usage === false
        ? {}
        : {
            usage: {
              prompt_tokens: typeof usage === 'number' ? usage : 10,
              completion_tokens: 5,
              total_tokens: (typeof usage === 'number' ? usage : 10) + 5,
            },
          }),
    })}\n\n`,
  )
}

export function operatorConfig(
  baseURL: string,
  extra: Readonly<Record<string, unknown>> = {},
  contextLimit = 100_000,
): string {
  return JSON.stringify({
    share: 'disabled',
    ...extra,
    provider: {
      fake: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Fake',
        options: {baseURL},
        models: {'fixture-model': {name: 'Fixture', tool_call: true, limit: {context: contextLimit, output: 8000}}},
      },
    },
  })
}

export type ScriptStep = {
  /** How long the model takes to answer this step. */
  readonly delayMs?: number
} & ({readonly tool: string; readonly args: Record<string, unknown>} | {readonly text: string})

/**
 * A scripted model for the release tests. Tool-offering requests walk `script` in order (past its end they answer
 * `fallback`); a request with no tools (the title) gets a short text. Every request body is kept.
 */
export async function startScriptedProvider(
  script: readonly ScriptStep[],
  fallback = 'ok',
  options: {
    /** The prompt tokens each tool-offering step reports, in order (what makes a long context due for compaction). */
    readonly promptTokens?: readonly number[]
    /** A compaction summary request is answered with headers and then nothing: the stall of fro-bot/agent#2376. */
    readonly holdSummary?: boolean
  } = {},
): Promise<Provider> {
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
      if (options.holdSummary === true && raw.includes('You MUST use this format')) return
      const step: ScriptStep = hasTools ? (script[toolTurn] ?? {text: fallback}) : {text: 'Fixture title'}
      const reported = (hasTools ? options.promptTokens?.[toolTurn] : undefined) ?? true
      if (hasTools) toolTurn += 1
      const call = toolTurn
      setTimeout(() => {
        if ('tool' in step) {
          const toolCall = {
            index: 0,
            id: `call_${call}`,
            type: 'function',
            function: {name: step.tool, arguments: JSON.stringify(step.args)},
          }
          sse(res, {tool_calls: [toolCall]}, null)
          sse(res, {}, 'tool_calls', reported)
        } else {
          sse(res, {content: step.text}, null)
          sse(res, {}, 'stop', reported)
        }
        res.write('data: [DONE]\n\n')
        res.end()
      }, step.delayMs ?? 0)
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

export async function startRealServer(
  box: Sandbox,
  provider: Provider,
  extraPermissions: readonly {action: string; resource: string; effect: 'allow' | 'ask' | 'deny'}[] = [],
  caller: {
    readonly extra?: Readonly<Record<string, unknown>>
    readonly credential?: CredentialDisposition
    readonly contextLimit?: number
    /** Top-level keys that replace the harness's own in the spawned content, to set up a state the Action never would. */
    readonly contentOverrides?: Readonly<Record<string, unknown>>
  } = {},
): Promise<OpenCodeV2ServerHandle> {
  process.env.RUNNER_TEMP = box.env.RUNNER_TEMP
  process.env.GITHUB_WORKSPACE = box.repo
  process.env.GITHUB_RUN_ID = '78'
  process.env.GITHUB_RUN_ATTEMPT = '1'
  const started = await startActionOpenCodeV2({
    binaryPath: BINARY as string,
    workspacePath: box.repo,
    authJson: JSON.stringify({fake: {type: 'api', key: CANARY}}),
    opencodeConfig: operatorConfig(provider.baseURL, caller.extra, caller.contextLimit),
    credential: caller.credential ?? 'provision',
    systematicVersion: 'latest',
    model: MODEL,
    dbPath: box.dbPath,
    authPath: box.authPath,
    env: box.env,
    runId: 78,
    runAttempt: 1,
    tracing: ACTION_TRACING_OFF,
    logger: createMockLogger(),
    deps: {
      startServer: async (spawnOptions, spawnLogger) => {
        const {startOpenCodeV2Server} = await import('@fro-bot/runtime')
        // Operator config cannot carry permission rules (they are stripped), so a test that needs an ask appends its rule
        // to the spawned content. The server evaluates last-match-wins, so it outranks the built-in `shell` allow.
        const config = spawnOptions.config as {permissions?: readonly unknown[]} | undefined
        const withExtras =
          config === undefined
            ? spawnOptions
            : {
                ...spawnOptions,
                config: {
                  ...config,
                  ...caller.contentOverrides,
                  permissions: [...(config.permissions ?? []), ...extraPermissions],
                },
              }
        return startOpenCodeV2Server({...withExtras, timeouts: {agentReadyTimeoutMs: 90_000}}, spawnLogger)
      },
    },
  })
  const real = unwrapOk(started)
  handles.push(real)
  return real
}

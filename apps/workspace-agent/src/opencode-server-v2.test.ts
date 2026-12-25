import type {
  OpenCodeV2ServerHandle,
  OpenCodeV2StartError,
  StartOpenCodeV2ServerOptions,
} from '@fro-bot/runtime/workspace-v2'
import type {SpawnConfig} from './opencode-credentials-v2.js'
import type {OpencodeRunsV2, OpencodeRunsV2Options, SupervisedStatusRef} from './opencode-server-v2.js'
import type {Logger, StartRunRequest, StartRunResult} from './types.js'

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import {
  DEFAULT_SYSTEMATIC_VERSION,
  FRO_BOT_PLUGIN_ID,
  resolveSystematicSkillsDirsV2,
  startOpenCodeV2Server,
  SYSTEMATIC_V2_PLUGIN_ID,
  verifyPermissionRules,
  WORKSPACE_TRACING_HOST,
} from '@fro-bot/runtime/workspace-v2'
import {afterEach, describe, expect, it, vi, type Mock} from 'vitest'

import {prepareKeyFiles, spawnConfigFromMergedConfig} from './opencode-credentials-v2.js'
import {
  buildOpencodeV2Env,
  clearRunLeftovers,
  createOpencodeRunsV2,
  prepareRunDatabase,
  readSpawnConfigFromFile,
  removeRunDirectory,
} from './opencode-server-v2.js'

type StartServer = NonNullable<NonNullable<OpencodeRunsV2Options['deps']>['startServer']>
type StartResult = Awaited<ReturnType<StartServer>>

interface CapturingLogger {
  readonly logger: Logger
  readonly serialized: () => string
}

function createCapturingLogger(): CapturingLogger {
  const calls: unknown[] = []
  const record =
    (level: string) =>
    (message: string, meta?: Record<string, unknown>): void => {
      calls.push({level, message, meta})
    }
  return {
    logger: {info: record('info'), warn: record('warn'), error: record('error')},
    serialized: () => JSON.stringify(calls),
  }
}

interface FakeHandle {
  readonly handle: OpenCodeV2ServerHandle
  readonly shutdown: Mock<OpenCodeV2ServerHandle['shutdown']>
  readonly exit: (code?: number) => void
  readonly fetchPaths: string[]
}

function createHandle(options: {
  authorization: string
  activeSessions?: readonly string[] | 'fail'
  agentsBody?: unknown
  /** Replaces the `/api/agent` answer, to stall the response headers or the body. */
  agentResponse?: () => Promise<Response>
  /** Answers any other path (the credential and integration routes); undefined falls through to 404. */
  routes?: (pathname: string, init?: RequestInit) => Response | Promise<Response | undefined> | undefined
}): FakeHandle {
  let resolveExit: (info: {code: number | null; signal: NodeJS.Signals | null}) => void = () => undefined
  const exited = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(resolve => {
    resolveExit = resolve
  })
  const fetchPaths: string[] = []
  const shutdown = vi.fn<OpenCodeV2ServerHandle['shutdown']>(async () => {
    resolveExit({code: 0, signal: null})
    return {
      interrupts: {stopped: [], notRunning: [], unconfirmed: []},
      exit: {outcome: 'graceful' as const, code: 0, signal: null},
    }
  })
  const agentsBody = options.agentsBody ?? {
    data: [{id: 'build', permissions: [{action: 'external_directory', resource: '*', effect: 'ask'}]}],
  }
  const handle: OpenCodeV2ServerHandle = {
    url: 'http://127.0.0.1:54321',
    pid: 4242,
    directory: '/workspace/repos',
    fetch: async (pathname, init) => {
      fetchPaths.push(pathname)
      const routed = await options.routes?.(pathname, init)
      if (routed !== undefined) return routed
      if (pathname === '/api/session/active') {
        if (options.activeSessions === 'fail') throw new Error('unreachable')
        const active = options.activeSessions ?? []
        return new Response(JSON.stringify({data: Object.fromEntries(active.map(id => [id, {type: 'running'}]))}), {
          status: 200,
        })
      }
      if (pathname === '/api/agent') {
        return options.agentResponse === undefined
          ? new Response(JSON.stringify(agentsBody), {status: 200})
          : options.agentResponse()
      }
      return new Response('{}', {status: 404})
    },
    authorizationHeader: () => options.authorization,
    exited,
    registerOwnedSession: () => undefined,
    shutdown,
    endStdin: async () => undefined,
  }
  return {
    handle,
    shutdown,
    exit: (code = 1) => resolveExit({code, signal: null}),
    fetchPaths,
  }
}

type Mutable<T> = {-readonly [K in keyof T]: T[K]}

const OK_GATE = async () => ({success: true as const, data: {checkedAgents: ['build']}})

function scriptedStart(
  results: readonly (FakeHandle | OpenCodeV2StartError)[],
  startOptions: StartOpenCodeV2ServerOptions[],
): StartServer {
  let call = 0
  return async (startOpts): Promise<StartResult> => {
    startOptions.push(startOpts)
    const next = results[Math.min(call, results.length - 1)]
    call += 1
    if (next === undefined) throw new Error('no scripted result')
    if ('handle' in next) return {success: true, data: next.handle}
    return {success: false, error: next}
  }
}

describe('buildOpencodeV2Env', () => {
  it('never carries a launcher variable or an OTEL_ variable from the service environment', () => {
    // #given a service environment that names a tracing launcher and an OpenTelemetry collector
    const parent: NodeJS.ProcessEnv = {
      OPENCODE_FROBOT_TRACING: '{"version":1,"host":"action","tracing":"on"}',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.example.test',
      OTEL_EXPORTER_OTLP_HEADERS: 'authorization=Basic abc',
    }

    // #when
    const env = buildOpencodeV2Env(parent, '/db/opencode.db')

    // #then the allowlist drops all of it; the spawn writes the workspace's own launcher value
    expect(env).not.toHaveProperty('OPENCODE_FROBOT_TRACING')
    expect(Object.keys(env).filter(name => name.startsWith('OTEL_'))).toEqual([])
  })

  it('constructs the child environment from an allowlist, never from the parent', () => {
    // #given a service environment full of things the agent must never see
    const parent: NodeJS.ProcessEnv = {
      WORKSPACE_OPENCODE_TOKEN: 'bearer-secret',
      OPENCODE_PASSWORD: 'stale-password',
      OPENCODE_SERVER_PASSWORD: 'server-secret',
      OPENCODE_CONFIG_CONTENT: '{"leak":true}',
      GITHUB_TOKEN: 'ghs_secret',
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      NODE_OPTIONS: '--require /evil.js',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      HTTPS_PROXY: 'http://mitmproxy:8080',
      NO_PROXY: 'workspace',
      NODE_EXTRA_CA_CERTS: '/etc/ssl/certs/ca-certificates.crt',
      LANG: 'en_US.UTF-8',
    }

    // #when
    const env = buildOpencodeV2Env(parent, '/var/lib/workspace-agent/opencode-v2-db/spawn-a/opencode.db')

    // #then only the named operational values arrive
    expect(env.HTTPS_PROXY).toBe('http://mitmproxy:8080')
    expect(env.NO_PROXY).toBe('workspace')
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/certs/ca-certificates.crt')
    expect(env.LANG).toBe('en_US.UTF-8')
    for (const name of [
      'WORKSPACE_OPENCODE_TOKEN',
      'OPENCODE_PASSWORD',
      'OPENCODE_SERVER_PASSWORD',
      'OPENCODE_CONFIG_CONTENT',
      'GITHUB_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'NODE_OPTIONS',
      'SSH_AUTH_SOCK',
    ]) {
      expect(env).not.toHaveProperty(name)
    }
    expect(env.PATH).toBe('/usr/local/bin:/usr/bin:/bin')
    expect(env.HOME).toBe('/home/opencode')
  })

  it('points the database at the fresh path and leaves the file watcher at its default', () => {
    // #when
    const env = buildOpencodeV2Env({}, '/db/spawn-a/opencode.db')

    // #then
    expect(env.OPENCODE_DB).toBe('/db/spawn-a/opencode.db')
    expect(env).not.toHaveProperty('OPENCODE_DISABLE_FILEWATCHER')
    expect(env).not.toHaveProperty('OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER')
    expect(env).not.toHaveProperty('OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS')
  })

  it('turns the models.dev catalog fetch off: the egress allowlist blocks it and the bundled snapshot is the floor', () => {
    // #when the parent asks for the opposite
    const env = buildOpencodeV2Env({OPENCODE_DISABLE_MODELS_FETCH: '0'}, '/db/opencode.db')

    // #then the workspace decides, not the parent
    expect(env.OPENCODE_DISABLE_MODELS_FETCH).toBe('1')
  })

  it('does not forward a parent file-watcher flag: it is not on the allowlist', () => {
    // #when
    const env = buildOpencodeV2Env({OPENCODE_DISABLE_FILEWATCHER: 'true'}, '/db/opencode.db')

    // #then
    expect(env).not.toHaveProperty('OPENCODE_DISABLE_FILEWATCHER')
  })
})

describe('the OpenCode CLI guard on the workspace PATH (#2369)', () => {
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
  })

  const runtimeLogger = {
    debug: () => undefined,
    info: () => undefined,
    warning: () => undefined,
    error: () => undefined,
  }

  it('starts the child PATH with the guard directory, ahead of the trusted directories that hold the real opencode', async () => {
    // #given a binary that records the PATH it was given and exits, so the start fails after the spawn
    const root = mkdtempSync(path.join(os.tmpdir(), 'ws-guard-'))
    roots.push(root)
    const recorded = path.join(root, 'path.txt')
    const binary = path.join(root, 'fake-opencode')
    writeFileSync(binary, `#!/bin/sh\nprintf '%s' "$PATH" > '${recorded}'\nexit 3\n`)
    chmodSync(binary, 0o755)
    const base = path.join(root, 'db')
    mkdirSync(base)

    // #when the real runtime start is given what the workspace gives it: its allowlist environment and its guard parent
    const result = await startOpenCodeV2Server(
      {
        binaryPath: binary,
        directory: root,
        expectedPluginIds: [],
        tracingHost: WORKSPACE_TRACING_HOST,
        env: buildOpencodeV2Env(process.env, path.join(base, 'spawn-x', 'opencode.db')),
        cliShimParentDirectory: base,
        timeouts: {listenTimeoutMs: 5000},
      },
      runtimeLogger,
    )

    // #then the child saw the guard first and the workspace's fixed PATH, unchanged, after it
    expect(result.success).toBe(false)
    const seen = readFileSync(recorded, 'utf8').split(':')
    expect(seen.slice(1)).toEqual(['/usr/local/bin', '/usr/bin', '/bin'])
    expect(path.dirname(seen[0] ?? '')).toBe(base)
    expect(path.basename(seen[0] ?? '').startsWith('fro-bot-opencode-cli-')).toBe(true)
  })
})

describe('readSpawnConfigFromFile', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
  })
  function configDir(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ws-v2-model-'))
    roots.push(root)
    return root
  }

  it('reads the model the merged config names, including one that came only from the overlay', () => {
    // #given the merged file for WORKSPACE_OPENCODE_MODEL unset and an overlay that carries `model`
    const file = path.join(configDir(), 'opencode.json')
    writeFileSync(file, JSON.stringify({autoupdate: false, model: 'openai/gpt-5.4-mini', provider: {openai: {}}}))

    // #when / #then
    expect(readSpawnConfigFromFile(file)).toEqual({model: 'openai/gpt-5.4-mini', authenticatedProviders: []})
  })

  it('reads inline-authenticated providers as ids only', () => {
    const file = path.join(configDir(), 'opencode.json')
    writeFileSync(file, JSON.stringify({model: 'anthropic/m', provider: {anthropic: {options: {apiKey: 'sk-INLINE'}}}}))

    const config = readSpawnConfigFromFile(file)

    expect(config).toEqual({model: 'anthropic/m', authenticatedProviders: ['anthropic']})
    expect(JSON.stringify(config)).not.toContain('INLINE')
  })

  it('reads no model for an absent file or one without a model', () => {
    const dir = configDir()
    const file = path.join(dir, 'opencode.json')
    writeFileSync(file, JSON.stringify({autoupdate: false}))
    expect(readSpawnConfigFromFile(path.join(dir, 'missing.json'))).toEqual({authenticatedProviders: []})
    expect(readSpawnConfigFromFile(file)).toEqual({authenticatedProviders: []})
  })

  it('refuses a symlink, an oversized file and malformed JSON, without quoting the file', () => {
    const dir = configDir()
    const target = path.join(dir, 'target.json')
    writeFileSync(target, '{"model":"x/y"}')
    const link = path.join(dir, 'link.json')
    symlinkSync(target, link)
    const big = path.join(dir, 'big.json')
    writeFileSync(big, `${' '.repeat(600 * 1024)}{}`)
    const bad = path.join(dir, 'bad.json')
    writeFileSync(bad, '{"provider":{"x":{"options":{"apiKey":"sk-SUPERSECRETKEY"')

    expect(() => readSpawnConfigFromFile(link)).toThrow(/symlink/)
    expect(() => readSpawnConfigFromFile(big)).toThrow(/too large/)
    expect(() => readSpawnConfigFromFile(bad)).toThrow(/not valid JSON/)
    const thrown = (): string => {
      try {
        readSpawnConfigFromFile(bad)
        return ''
      } catch (error) {
        return String(error)
      }
    }
    expect(thrown()).not.toContain('SUPERSECRET')
  })
})

describe('per-run database directories', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
  })

  function baseDir(): string {
    const root = mkdtempSync(path.join(os.tmpdir(), 'ws-v2-db-'))
    roots.push(root)
    return path.join(root, 'opencode-v2-db')
  }

  const uid = process.getuid?.() ?? 0
  const gid = process.getgid?.() ?? 0

  it('gives each run its own empty directory and leaves the others as they are', async () => {
    // #given a run that has written a database
    const dir = baseDir()
    const first = await prepareRunDatabase({baseDir: dir, uid, gid})
    writeFileSync(first, 'sessions of the first run')

    // #when another run is prepared
    const second = await prepareRunDatabase({baseDir: dir, uid, gid})

    // #then
    expect(path.dirname(second)).not.toBe(path.dirname(first))
    expect(path.basename(second)).toBe('opencode.db')
    expect(readdirSync(path.dirname(second))).toEqual([])
    expect(readFileSync(first, 'utf8')).toBe('sessions of the first run')
  })

  it('makes the directory owned by the agent identity and unreadable by others', async () => {
    // #given
    const dir = baseDir()

    // #when
    const dbPath = await prepareRunDatabase({baseDir: dir, uid, gid})

    // #then the run directory is 0700 for the agent, and the root-owned parent can only be traversed
    const runStat = statSync(path.dirname(dbPath))
    expect(runStat.uid).toBe(uid)
    expect(runStat.mode & 0o777).toBe(0o700)
    expect(statSync(dir).mode & 0o777).toBe(0o711)
  })

  it('passes the agent uid and gid to chown', async () => {
    // #given an injected chown, because the test process may not own files as uid 10001
    const dir = baseDir()
    const chown = vi.fn(async () => undefined)

    // #when
    await prepareRunDatabase({baseDir: dir, uid: 10_001, gid: 10_001, chown})

    // #then
    expect(chown).toHaveBeenCalledTimes(1)
    expect(chown).toHaveBeenCalledWith(expect.stringContaining(dir), 10_001, 10_001)
  })

  it('removes the database files and the run directory, and is safe to repeat', async () => {
    // #given
    const dbPath = await prepareRunDatabase({baseDir: baseDir(), uid, gid})
    writeFileSync(dbPath, 'db')
    writeFileSync(`${dbPath}-wal`, 'wal')

    // #when
    await removeRunDirectory(dbPath, createCapturingLogger().logger)
    await removeRunDirectory(dbPath, createCapturingLogger().logger)

    // #then
    expect(existsSync(path.dirname(dbPath))).toBe(false)
  })

  it('never follows what was planted in the directory: the service is root and the directory is agent-writable', async () => {
    // #given a link to a file outside, a link to a directory outside, and a subdirectory
    const dir = baseDir()
    const dbPath = await prepareRunDatabase({baseDir: dir, uid, gid})
    const outside = path.join(path.dirname(dir), 'outside')
    mkdirSync(outside)
    writeFileSync(path.join(outside, 'keep'), 'keep')
    symlinkSync(path.join(outside, 'keep'), path.join(path.dirname(dbPath), 'file-link'))
    symlinkSync(outside, path.join(path.dirname(dbPath), 'dir-link'))
    mkdirSync(path.join(path.dirname(dbPath), 'sub'))
    writeFileSync(path.join(path.dirname(dbPath), 'sub', 'inner'), 'inner')
    const capture = createCapturingLogger()

    // #when
    await removeRunDirectory(dbPath, capture.logger)

    // #then the links are gone, their targets are not, and the subdirectory is left for the sweep at boot
    expect(readFileSync(path.join(outside, 'keep'), 'utf8')).toBe('keep')
    expect(readdirSync(path.dirname(dbPath))).toEqual(['sub'])
    expect(capture.serialized()).toContain('could not remove a run directory')
  })
})

/** Headers arrive; the body never produces a byte and never closes. */
function stalledBody(): Response {
  return new Response(new ReadableStream<Uint8Array>({start: () => undefined}), {status: 200})
}

/** The `{file:}` path the spawn config names for a provider. */
function keyFileOf(start: StartOpenCodeV2ServerOptions | undefined, providerId: string): string {
  const provider = start?.config?.provider as Record<string, {options: {apiKey: string}}> | undefined
  const reference = provider?.[providerId]?.options.apiKey ?? ''
  expect(reference).toMatch(/^\{file:\/.+\}$/)
  return reference.slice('{file:'.length, -1)
}

function deferred<T>(): {readonly promise: Promise<T>; readonly resolve: (value: T) => void} {
  let resolve: (value: T) => void = () => undefined
  const promise = new Promise<T>(next => {
    resolve = next
  })
  return {promise, resolve}
}

/** Resolves when the signal aborts. */
async function aborted(signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>(resolve => {
    signal?.addEventListener('abort', () => resolve(), {once: true})
  })
}

const WIDGET: StartRunRequest = {owner: 'acme', repo: 'widget', runId: 'run-1'}
const GADGET: StartRunRequest = {owner: 'acme', repo: 'gadget', runId: 'run-2'}

describe('createOpencodeRunsV2', () => {
  const roots: string[] = []

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true})
  })

  /**
   * `model` is the effective model the merged config names (absent: none configured). `spawnConfigs` replaces it with
   * one config per start, in order, the last repeating: the file is read fresh for every server.
   */
  function setup(
    overrides: Partial<OpencodeRunsV2Options> & {
      readonly model?: string
      readonly spawnConfigs?: readonly SpawnConfig[]
      readonly servers?: readonly (FakeHandle | OpenCodeV2StartError)[]
    } = {},
  ) {
    const {model, spawnConfigs, servers, ...runOverrides} = overrides
    let spawnConfigReads = 0
    const capture = createCapturingLogger()
    const statusRef: SupervisedStatusRef = {status: 'starting'}
    const startOptions: StartOpenCodeV2ServerOptions[] = []
    const root = mkdtempSync(path.join(os.tmpdir(), 'workspace-runs-'))
    roots.push(root)
    const reposRoot = path.join(root, 'repos')
    mkdirSync(path.join(reposRoot, 'acme', 'widget'), {recursive: true})
    mkdirSync(path.join(reposRoot, 'acme', 'gadget'), {recursive: true})
    const dbBase = path.join(root, 'db')
    const keyBase = path.join(root, 'keys')
    const dbPaths: string[] = []
    const fake = createHandle({authorization: 'Basic one'})
    const options: Mutable<OpencodeRunsV2Options> = {
      rootDir: reposRoot,
      logger: capture.logger,
      statusRef,
      parentEnv: {HTTPS_PROXY: 'http://mitmproxy:8080'},
      ...runOverrides,
      deps: {
        startServer: scriptedStart(servers ?? [fake], startOptions),
        prepareDatabase: async () => {
          const dbPath = await prepareRunDatabase({baseDir: dbBase, chown: async () => undefined})
          writeFileSync(dbPath, 'db')
          dbPaths.push(dbPath)
          return dbPath
        },
        clearLeftovers: async () => clearRunLeftovers([dbBase, keyBase], capture.logger),
        verifyRules: OK_GATE,
        // Never the real image cache: the default reads /home/opencode/.cache.
        resolveBundledSkillsDirs: async () => [],
        // Never the real secret path: the default reads /run/workspace-agent/secrets.
        readAuthBlob: () => null,
        // The real writer, in a temporary directory, with no privilege to hand files to the agent uid.
        prepareKeyFiles: async entries =>
          prepareKeyFiles({entries, baseDir: keyBase, chown: async () => undefined, logger: capture.logger}),
        readSpawnConfig: () => {
          const configs = spawnConfigs ?? [{...(model === undefined ? {} : {model}), authenticatedProviders: []}]
          const next = configs[Math.min(spawnConfigReads, configs.length - 1)] as SpawnConfig
          spawnConfigReads += 1
          return next
        },
        ...overrides.deps,
      },
    }
    /** Every per-run directory still on disk. */
    const runDirectories = (): string[] =>
      [dbBase, keyBase].flatMap(base => (existsSync(base) ? readdirSync(base) : []))
    const boot = async (): Promise<OpencodeRunsV2> => {
      const runs = createOpencodeRunsV2(options)
      await runs.open()
      return runs
    }
    return {options, capture, statusRef, startOptions, dbPaths, dbBase, keyBase, reposRoot, fake, boot, runDirectories}
  }

  const kindOf = (runs: OpencodeRunsV2, runId: string): string => runs.target(runId).kind

  describe('a server for one run', () => {
    it('spawns as the agent identity in the run repository, with V2 config and both plugin ids expected', async () => {
      // #given
      const {boot, startOptions, dbPaths, dbBase, reposRoot} = setup()
      const runs = await boot()

      // #when
      expect(await runs.start(WIDGET)).toEqual({ok: true})

      // #then
      const [start] = startOptions
      expect(start?.uid).toBe(10_001)
      expect(start?.gid).toBe(10_001)
      expect(start?.binaryPath).toBe('/usr/local/bin/opencode')
      // Also where a request that names no location lands, so it is the run's checkout and never the repos root.
      expect(start?.directory).toBe(path.join(reposRoot, 'acme', 'widget'))
      // The runtime picks a free loopback port for each server.
      expect(start?.port).toBeUndefined()
      expect(start?.expectedPluginIds).toEqual([SYSTEMATIC_V2_PLUGIN_ID, FRO_BOT_PLUGIN_ID])
      // The workspace declares itself as the host, so the plugin is told tracing is off here.
      expect(start?.tracingHost).toBe(WORKSPACE_TRACING_HOST)
      expect(start?.config?.plugins).toEqual([
        `@fro.bot/systematic@${DEFAULT_SYSTEMATIC_VERSION}`,
        '@fro.bot/opencode-plugin@0.3.21',
      ])
      expect(start?.config?.permissions).toEqual(
        expect.arrayContaining([{action: 'external_directory', resource: '*', effect: 'ask'}]),
      )
      expect(start?.env?.OPENCODE_DB).toBe(dbPaths[0])
      expect(start?.env?.HTTPS_PROXY).toBe('http://mitmproxy:8080')
      // The guard for the agent's `opencode` command (#2369) is made in the root-owned base directory the agent can
      // traverse but not write; this is a plain spawn, not a sandbox launch, which makes its own.
      expect(start?.cliShimParentDirectory).toBe(dbBase)
      expect(start?.sandbox).toBeUndefined()
    })

    it('offers the proxy a target only once every gate has passed', async () => {
      // #given a permission gate the test releases
      const release = deferred<void>()
      const verifyRules = vi.fn(async () => {
        await release.promise
        return OK_GATE()
      })
      const {boot, options, reposRoot} = setup()
      options.deps = {...options.deps, verifyRules}
      const runs = await boot()
      const started = runs.start(WIDGET)
      await vi.waitFor(() => expect(verifyRules).toHaveBeenCalled())
      expect(runs.target('run-1')).toEqual({kind: 'starting'})

      // #when
      release.resolve()
      await started

      // #then
      expect(runs.target('run-1')).toEqual({
        kind: 'ready',
        url: 'http://127.0.0.1:54321',
        authorization: 'Basic one',
        directory: path.join(reposRoot, 'acme', 'widget'),
      })
    })

    it('runs two repositories at once, each with its own database, and stopping one leaves the other', async () => {
      // #given
      const first = createHandle({authorization: 'Basic first'})
      const second = createHandle({authorization: 'Basic second'})
      const {boot, dbPaths, runDirectories} = setup({servers: [first, second]})
      const runs = await boot()

      // #when
      expect(await runs.start(WIDGET)).toEqual({ok: true})
      expect(await runs.start(GADGET)).toEqual({ok: true})

      // #then
      expect(new Set(dbPaths.map(dbPath => path.dirname(dbPath))).size).toBe(2)
      expect(runs.target('run-1')).toMatchObject({authorization: 'Basic first'})
      expect(runs.target('run-2')).toMatchObject({authorization: 'Basic second'})

      // #and stopping one leaves the other working
      expect(await runs.stop('run-1')).toEqual({ok: true, server: 'stopped'})
      expect(second.shutdown).not.toHaveBeenCalled()
      expect(kindOf(runs, 'run-2')).toBe('ready')
      expect(existsSync(dbPaths[0] as string)).toBe(false)
      expect(existsSync(dbPaths[1] as string)).toBe(true)
      expect(runDirectories()).toHaveLength(1)
    })

    it.each([
      ['one after the other', false],
      ['together', true],
    ])('does not start a second server for the same run when two starts arrive %s', async (_label, together) => {
      // #given
      const {boot, startOptions} = setup()
      const runs = await boot()

      // #when
      const first = runs.start(WIDGET)
      if (!together) await first
      const second = runs.start(WIDGET)

      // #then
      expect(await Promise.all([first, second])).toEqual([{ok: true}, {ok: true}])
      expect(startOptions).toHaveLength(1)
    })

    it('refuses another run on the same repository, naming the run that holds it', async () => {
      // #given
      const {boot, startOptions} = setup()
      const runs = await boot()
      await runs.start(WIDGET)

      // #when
      const refused = await runs.start({...WIDGET, runId: 'run-9'})

      // #then
      expect(refused).toEqual({ok: false, error: 'repository-busy', runId: 'run-1'})
      expect(kindOf(runs, 'run-9')).toBe('unknown')
      expect(startOptions).toHaveLength(1)
    })

    it('refuses a run id that already names another repository', async () => {
      // #given
      const {boot, startOptions} = setup()
      const runs = await boot()
      await runs.start(WIDGET)

      // #when / #then
      expect(await runs.start({...GADGET, runId: 'run-1'})).toEqual({ok: false, error: 'run-mismatch'})
      expect(startOptions).toHaveLength(1)
    })

    it.each(['absent', 'a-file'])('refuses a repository with no checkout (%s), and keeps nothing', async repo => {
      // #given
      const {boot, startOptions, reposRoot, runDirectories} = setup()
      writeFileSync(path.join(reposRoot, 'acme', 'a-file'), '')
      const runs = await boot()

      // #when / #then
      expect(await runs.start({...WIDGET, repo})).toEqual({ok: false, error: 'no-checkout'})
      expect(startOptions).toHaveLength(0)
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      expect(runDirectories()).toEqual([])
    })
  })

  describe('a start that fails', () => {
    const KEY = 'sk-ant-SUPERSECRETKEY-1234'
    const BLOB = JSON.stringify({anthropic: {type: 'api', key: KEY}})

    const cases: readonly {
      readonly label: string
      readonly deps: (fake: FakeHandle) => NonNullable<OpencodeRunsV2Options['deps']>
      readonly expected: StartRunResult
      /** The server had been spawned, so it has to be stopped. */
      readonly spawned: boolean
    }[] = [
      {
        label: 'the database cannot be prepared',
        deps: () => ({
          prepareDatabase: async () => {
            throw new Error('EACCES')
          },
        }),
        expected: {ok: false, error: 'prepare-failed'},
        spawned: false,
      },
      {
        label: 'the key files cannot be written',
        deps: () => ({
          prepareKeyFiles: async () => ({
            success: false,
            error: {kind: 'credential-provision-failed', message: 'Could not write the provider key files (ENOSPC)'},
          }),
        }),
        expected: {ok: false, error: 'prepare-failed'},
        spawned: false,
      },
      {
        label: 'the server does not start',
        deps: () => ({
          startServer: async () => ({success: false, error: {kind: 'plugin-gate', message: 'not active'}}),
        }),
        expected: {ok: false, error: 'server-start-failed', reason: 'plugin-gate'},
        spawned: false,
      },
      {
        label: 'the start throws',
        deps: () => ({
          startServer: async () => {
            throw new Error('boom')
          },
        }),
        expected: {ok: false, error: 'prepare-failed'},
        spawned: false,
      },
      {
        label: 'the permission gate refuses the server',
        deps: () => ({verifyRules: async () => ({success: false, error: {kind: 'no-agents', message: 'no'}})}),
        expected: {ok: false, error: 'permission-gate'},
        spawned: true,
      },
      {
        label: 'the model provider has no credential',
        deps: () => ({readSpawnConfig: () => ({model: 'openai/gpt-5.4-mini', authenticatedProviders: []})}),
        expected: {ok: false, error: 'credential-missing'},
        spawned: true,
      },
      {
        label: 'the merged config cannot be read',
        deps: () => ({
          readSpawnConfig: () => {
            throw new Error('Secret path is not a regular file: opencode.json')
          },
        }),
        expected: {ok: false, error: 'model-config-invalid'},
        spawned: true,
      },
      {
        label: 'the server dies during the gates',
        deps: fake => ({
          verifyRules: async () => {
            fake.exit(1)
            return OK_GATE()
          },
        }),
        expected: {ok: false, error: 'server-exited'},
        spawned: true,
      },
    ]

    it.each(cases)('leaves no server, file or registration when $label', async ({deps, expected, spawned}) => {
      // #given
      const {boot, options, fake, runDirectories} = setup()
      options.deps = {...options.deps, readAuthBlob: () => BLOB, ...deps(fake)}
      const runs = await boot()

      // #when
      const result = await runs.start(WIDGET)

      // #then
      expect(result).toEqual(expected)
      expect(fake.shutdown).toHaveBeenCalledTimes(spawned ? 1 : 0)
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      expect(runDirectories()).toEqual([])

      // #and nothing holds the repository
      expect(await runs.start({...WIDGET, runId: 'run-3'})).not.toMatchObject({error: 'repository-busy'})
    })

    it('lets the same run start again after a failure', async () => {
      // #given a server that fails once
      const failure: OpenCodeV2StartError = {kind: 'not-ready', message: 'no'}
      const fake = createHandle({authorization: 'Basic one'})
      const {boot} = setup({servers: [failure, fake]})
      const runs = await boot()
      expect(await runs.start(WIDGET)).toEqual({ok: false, error: 'server-start-failed', reason: 'not-ready'})

      // #when / #then
      expect(await runs.start(WIDGET)).toEqual({ok: true})
    })

    it('keeps the repository held when a failed start cannot confirm the process exit', async () => {
      // #given
      const failure: OpenCodeV2StartError = {kind: 'not-ready', message: 'no', cleanup: 'unconfirmed'}
      const {boot} = setup({servers: [failure]})
      const runs = await boot()

      // #when
      await runs.start(WIDGET)

      // #then no second server can be started beside a process that may still be alive
      expect(await runs.start({...WIDGET, runId: 'run-9'})).toEqual({
        ok: false,
        error: 'repository-busy',
        runId: 'run-1',
      })
      expect(await runs.stop('run-1')).toEqual({ok: false, error: 'exit-unconfirmed'})
      expect(kindOf(runs, 'run-1')).toBe('unknown')
    })
  })

  describe('stop', () => {
    it('interrupts the active sessions, shuts the server down and removes its files', async () => {
      // #given a ready server with two running sessions
      const fake = createHandle({authorization: 'Basic one', activeSessions: ['ses_a', 'ses_b']})
      const {boot, runDirectories, startOptions} = setup({servers: [fake]})
      const runs = await boot()
      await runs.start(WIDGET)

      // #when
      const stopped = await runs.stop('run-1')

      // #then
      expect(stopped).toEqual({ok: true, server: 'stopped'})
      expect(fake.shutdown).toHaveBeenCalledWith({ownedSessionIds: ['ses_a', 'ses_b']})
      // The spawn's signal governs the runtime's own shutdown, which has no sessions to interrupt: never abort it here.
      expect(startOptions[0]?.signal?.aborted).toBe(false)
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      expect(runDirectories()).toEqual([])
    })

    it('still shuts down when the active sessions cannot be listed', async () => {
      const fake = createHandle({authorization: 'Basic one', activeSessions: 'fail'})
      const {boot} = setup({servers: [fake]})
      const runs = await boot()
      await runs.start(WIDGET)

      await runs.stop('run-1')

      expect(fake.shutdown).toHaveBeenCalledWith({ownedSessionIds: []})
    })

    it('answers only after the process has exited, and forwards nothing meanwhile', async () => {
      // #given a shutdown the test releases
      const exit = deferred<void>()
      const fake = createHandle({authorization: 'Basic one'})
      fake.shutdown.mockImplementation(async () => {
        await exit.promise
        fake.exit(0)
        return {
          interrupts: {stopped: [], notRunning: [], unconfirmed: []},
          exit: {outcome: 'graceful', code: 0, signal: null},
        }
      })
      const {boot} = setup({servers: [fake]})
      const runs = await boot()
      await runs.start(WIDGET)
      let answered = false

      // #when
      const stopping = runs.stop('run-1').then(result => {
        answered = true
        return result
      })
      const again = runs.stop('run-1')
      await vi.waitFor(() => expect(fake.shutdown).toHaveBeenCalled())

      // #then
      expect(answered).toBe(false)
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      // The repository stays held until the process is gone, and a repeated start does not revive the run.
      expect(await runs.start({...WIDGET, runId: 'run-9'})).toMatchObject({error: 'repository-busy', runId: 'run-1'})
      expect(await runs.start(WIDGET)).toEqual({ok: false, error: 'stopped'})
      exit.resolve()
      expect(await stopping).toEqual({ok: true, server: 'stopped'})
      expect(await again).toEqual({ok: true, server: 'stopped'})
      expect(fake.shutdown).toHaveBeenCalledTimes(1)
    })

    it('succeeds for a run it does not know, and again for one already stopped', async () => {
      const {boot} = setup()
      const runs = await boot()
      await runs.start(WIDGET)

      expect(await runs.stop('run-unknown')).toEqual({ok: true, server: 'none'})
      await runs.stop('run-1')
      expect(await runs.stop('run-1')).toEqual({ok: true, server: 'none'})
    })

    it.each([
      ['a run it never started', false],
      ['a run it has stopped', true],
    ])('refuses a later start of %s, and spawns nothing', async (_label, started) => {
      // #given
      const fake = createHandle({authorization: 'Basic one'})
      const {boot, startOptions} = setup({servers: [fake]})
      const runs = await boot()
      if (started) await runs.start(WIDGET)
      await runs.stop('run-1')
      const spawned = startOptions.length

      // #when a start that was delayed, or sent twice, arrives after the stop
      const late = await runs.start(WIDGET)

      // #then
      expect(late).toEqual({ok: false, error: 'stopped'})
      expect(startOptions).toHaveLength(spawned)
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      // #and it holds nothing: the next run of the repository is free to start
      expect(await runs.start({...WIDGET, runId: 'run-9'})).not.toMatchObject({error: 'repository-busy'})
    })

    it('remembers the last 1,000 stopped runs and forgets the oldest', async () => {
      // #given 1,001 stops
      const fake = createHandle({authorization: 'Basic one'})
      const {boot} = setup({servers: [fake]})
      const runs = await boot()
      for (let index = 0; index <= 1_000; index++) await runs.stop(`gone-${index}`)

      // #then the second oldest is still refused, and the oldest was dropped
      expect(await runs.start({...WIDGET, runId: 'gone-1'})).toEqual({ok: false, error: 'stopped'})
      expect(await runs.start({...WIDGET, runId: 'gone-0'})).toEqual({ok: true})
    })

    it('reports an exit it could not confirm, and succeeds once the process is gone', async () => {
      // #given a process that ignores the shutdown
      const fake = createHandle({authorization: 'Basic one'})
      fake.shutdown.mockImplementation(async () => ({
        interrupts: {stopped: [], notRunning: [], unconfirmed: []},
        exit: {outcome: 'unconfirmed', code: null, signal: null},
      }))
      const {boot, runDirectories} = setup({servers: [fake]})
      const runs = await boot()
      await runs.start(WIDGET)

      // #when
      expect(await runs.stop('run-1')).toEqual({ok: false, error: 'exit-unconfirmed'})

      // #then the repository stays held, and the run itself still reports the unconfirmed exit
      expect(await runs.start({...WIDGET, runId: 'run-9'})).toMatchObject({error: 'repository-busy'})
      expect(await runs.start(WIDGET)).toEqual({ok: false, error: 'exit-unconfirmed'})
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      fake.exit(137)
      await vi.waitFor(() => expect(runDirectories()).toEqual([]))
      expect(await runs.stop('run-1')).toEqual({ok: true, server: 'exited'})
    })

    it('ends a start that is still in flight', async () => {
      // #given a start that waits for the signal it was given
      const {boot, options, startOptions, runDirectories} = setup()
      options.deps = {
        ...options.deps,
        startServer: async startOpts => {
          startOptions.push(startOpts)
          await aborted(startOpts.signal)
          return {success: false, error: {kind: 'aborted', message: 'cancelled'}}
        },
      }
      const runs = await boot()
      const started = runs.start(WIDGET)
      await vi.waitFor(() => expect(startOptions).toHaveLength(1))

      // #when
      const stopped = await runs.stop('run-1')

      // #then
      expect(stopped).toEqual({ok: true, server: 'stopped'})
      expect(await started).toEqual({ok: false, error: 'stopped'})
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      expect(runDirectories()).toEqual([])
    })

    it('does not spawn when it arrives while the database is being prepared', async () => {
      // #given
      const preparing = deferred<string>()
      const {boot, options, startOptions} = setup()
      const prepareDatabase = vi.fn(async () => preparing.promise)
      options.deps = {...options.deps, prepareDatabase}
      const runs = await boot()
      const started = runs.start(WIDGET)
      await vi.waitFor(() => expect(prepareDatabase).toHaveBeenCalled())

      // #when
      const stopping = runs.stop('run-1')
      preparing.resolve('/db/run-x/opencode.db')

      // #then
      expect(await stopping).toEqual({ok: true, server: 'stopped'})
      expect(await started).toEqual({ok: false, error: 'stopped'})
      expect(startOptions).toHaveLength(0)
    })

    it('ends a gate read-back without reporting a gate failure', async () => {
      // #given a server whose integration route never answers
      const reached = deferred<void>()
      const fake = createHandle({
        authorization: 'Basic one',
        routes: async pathname => {
          if (!pathname.startsWith('/api/integration/')) return undefined
          reached.resolve()
          return new Promise<Response>(() => undefined)
        },
      })
      const {boot, capture, runDirectories} = setup({
        model: 'openai/gpt-5.4-mini',
        requestTimeoutMs: 60_000,
        servers: [fake],
      })
      const runs = await boot()
      const started = runs.start(WIDGET)
      await reached.promise

      // #when
      await runs.stop('run-1')

      // #then
      expect(await started).toEqual({ok: false, error: 'stopped'})
      expect(fake.shutdown).toHaveBeenCalledTimes(1)
      expect(capture.serialized()).not.toContain('credential gate failed')
      expect(runDirectories()).toEqual([])
    })
  })

  describe('a server that dies', () => {
    it('is reported, has its files removed, and is not restarted', async () => {
      // #given
      const fake = createHandle({authorization: 'Basic one'})
      const {boot, startOptions, runDirectories, capture} = setup({servers: [fake]})
      const runs = await boot()
      await runs.start(WIDGET)

      // #when
      fake.exit(1)
      await vi.waitFor(() => expect(kindOf(runs, 'run-1')).toBe('exited'))

      // #then
      await vi.waitFor(() => expect(runDirectories()).toEqual([]))
      expect(await runs.start(WIDGET)).toEqual({ok: false, error: 'server-exited'})
      expect(startOptions).toHaveLength(1)
      expect(capture.serialized()).toContain('server exited unexpectedly')
      expect(await runs.stop('run-1')).toEqual({ok: true, server: 'exited'})
      expect(kindOf(runs, 'run-1')).toBe('unknown')
    })

    it.each([
      ['killed as the stop arrives', {outcome: 'graceful', code: null, signal: 'SIGKILL'}],
      ['failed as the stop arrives', {outcome: 'graceful', code: 1, signal: null}],
      ['gone before the stop reached it', {outcome: 'already-exited', code: 0, signal: null}],
    ] as const)('is reported by the stop that finds it first: %s', async (_name, exit) => {
      // #given a stop that comes before the exit was noticed
      const fake = createHandle({authorization: 'Basic one'})
      fake.shutdown.mockImplementation(async () => ({
        interrupts: {stopped: [], notRunning: [], unconfirmed: []},
        exit,
      }))
      const {boot} = setup({servers: [fake]})
      const runs = await boot()
      await runs.start(WIDGET)

      // #when / #then
      expect(await runs.stop('run-1')).toEqual({ok: true, server: 'exited'})
    })

    it('does not hold its repository: a new run starts, and the earlier run id is refused', async () => {
      // #given a run whose server died
      const first = createHandle({authorization: 'Basic first'})
      const second = createHandle({authorization: 'Basic second'})
      const {boot} = setup({servers: [first, second]})
      const runs = await boot()
      await runs.start(WIDGET)
      first.exit(1)
      await vi.waitFor(() => expect(kindOf(runs, 'run-1')).toBe('exited'))

      // #when
      expect(await runs.start({...WIDGET, runId: 'run-9'})).toEqual({ok: true})

      // #then
      expect(runs.target('run-9')).toMatchObject({authorization: 'Basic second'})
      expect(kindOf(runs, 'run-1')).toBe('unknown')
    })
  })

  describe('service shutdown', () => {
    it('stops every server, ends a start in flight, and refuses new ones', async () => {
      // #given two ready servers and one start that is still waiting
      const first = createHandle({authorization: 'Basic first'})
      const second = createHandle({authorization: 'Basic second'})
      const {boot, options, startOptions, reposRoot, runDirectories, statusRef} = setup()
      const ready = scriptedStart([first, second], startOptions)
      options.deps = {
        ...options.deps,
        startServer: async (startOpts, log) => {
          if (!startOpts.directory.endsWith('third')) return ready(startOpts, log)
          startOptions.push(startOpts)
          await aborted(startOpts.signal)
          return {success: false, error: {kind: 'aborted', message: 'cancelled'}}
        },
      }
      mkdirSync(path.join(reposRoot, 'acme', 'third'))
      const runs = await boot()
      await runs.start(WIDGET)
      await runs.start(GADGET)
      const third = runs.start({owner: 'acme', repo: 'third', runId: 'run-3'})
      await vi.waitFor(() => expect(startOptions).toHaveLength(3))

      // #when
      await runs.close()

      // #then
      expect(first.shutdown).toHaveBeenCalledTimes(1)
      expect(second.shutdown).toHaveBeenCalledTimes(1)
      // A start the shutdown cut short says so: the caller must not read it as a stop of its own.
      expect(await third).toEqual({ok: false, error: 'shutting-down'})
      expect(runDirectories()).toEqual([])
      expect(statusRef.status).toBe('down')
      expect(await runs.start({...WIDGET, runId: 'run-4'})).toEqual({ok: false, error: 'shutting-down'})
    })

    it.each([
      ['graceful', {ok: true, server: 'stopped'}],
      ['unconfirmed', {ok: false, error: 'exit-unconfirmed'}],
    ] as const)('tells a stop it answers while closing that it is shutting down (exit %s)', async (outcome, answer) => {
      // #given a server whose shutdown the test releases
      const exit = deferred<void>()
      const fake = createHandle({authorization: 'Basic one'})
      fake.shutdown.mockImplementation(async () => {
        await exit.promise
        if (outcome === 'graceful') fake.exit(0)
        return {
          interrupts: {stopped: [], notRunning: [], unconfirmed: []},
          exit: {outcome, code: outcome === 'graceful' ? 0 : null, signal: null},
        }
      })
      const {boot} = setup({servers: [fake]})
      const runs = await boot()
      await runs.start(WIDGET)

      // #when the caller's stop arrives while the service is closing
      const closing = runs.close()
      const stopping = runs.stop('run-1')
      exit.resolve()

      // #then
      expect(await stopping).toEqual({...answer, shuttingDown: true})
      await closing
      expect(await runs.stop('run-unknown')).toEqual({ok: true, server: 'none', shuttingDown: true})
    })

    it('does not report ready when it closes while it is still opening', async () => {
      const resolved = deferred<readonly string[]>()
      const {options, statusRef} = setup()
      options.deps = {...options.deps, resolveBundledSkillsDirs: async () => resolved.promise}
      const runs = createOpencodeRunsV2(options)
      const opening = runs.open()

      await runs.close()
      resolved.resolve([])
      await opening

      expect(statusRef.status).toBe('down')
    })
  })

  describe('boot', () => {
    const KEY = 'sk-ant-SUPERSECRETKEY-1234'

    it('accepts no start until it has opened, and starts no server by itself', async () => {
      // #given
      const {options, startOptions, statusRef} = setup()
      const runs = createOpencodeRunsV2(options)
      expect(await runs.start(WIDGET)).toEqual({ok: false, error: 'not-ready'})

      // #when
      await runs.open()

      // #then ready means a start can be accepted
      expect(statusRef.status).toBe('ready')
      expect(startOptions).toHaveLength(0)
    })

    it.each([
      [
        'the config cannot be built',
        {allowedExternalDirectories: ['/srv/*']},
        null,
        'cannot build the workspace config',
      ],
      [
        'the blob holds a credential type it cannot provision',
        {},
        JSON.stringify({anthropic: {type: 'oauth', access: 'SUPERSECRETACCESS', refresh: 'x'}}),
        'credential-blob-invalid',
      ],
      ['the blob is not JSON', {}, '{"anthropic": SUPERSECRETKEY', 'credential-blob-invalid'],
      ['the secret file cannot be read', {}, 'throw', 'cannot read the provider credential blob'],
    ] as const)('is degraded and refuses starts when %s', async (_label, overrides, blob, logged) => {
      // #given
      const {options, startOptions, statusRef, capture} = setup(overrides)
      options.deps = {
        ...options.deps,
        readAuthBlob: () => {
          if (blob === 'throw') throw new Error('Secret path is not a regular file')
          return blob
        },
      }
      const runs = createOpencodeRunsV2(options)

      // #when
      await runs.open()

      // #then
      expect(statusRef.status).toBe('degraded')
      expect(await runs.start(WIDGET)).toEqual({ok: false, error: 'not-ready'})
      expect(startOptions).toHaveLength(0)
      expect(capture.serialized()).toContain(logged)
      expect(capture.serialized()).not.toContain('SUPERSECRET')
    })

    /** What a killed service leaves: a database and a key file. */
    function plantLeftovers(context: ReturnType<typeof setup>): {readonly database: string; readonly key: string} {
      const database = path.join(context.dbBase, 'run-stale', 'opencode.db')
      const key = path.join(context.keyBase, 'run-stale', 'spawn-x', 'anthropic.key')
      mkdirSync(path.dirname(database), {recursive: true})
      mkdirSync(path.dirname(key), {recursive: true})
      writeFileSync(database, 'old')
      writeFileSync(key, KEY)
      return {database, key}
    }

    it.each([
      ['', {}],
      [', even when the config cannot be built', {allowedExternalDirectories: ['/srv/*']}],
    ])('removes what a killed service left behind%s', async (_label, overrides) => {
      // #given
      const context = setup(overrides)
      const stale = plantLeftovers(context)

      // #when
      await context.boot()

      // #then
      expect(existsSync(stale.database)).toBe(false)
      expect(existsSync(stale.key)).toBe(false)
    })

    // Root ignores the directory mode, and the image runs these tests as root.
    it.skipIf(process.getuid?.() === 0)('warns with the errno code only when leftovers cannot be removed', async () => {
      // #given a directory the service cannot delete from
      const context = setup()
      const stale = plantLeftovers(context)
      chmodSync(path.dirname(stale.key), 0o500)

      // #when
      await context.boot()
      chmodSync(path.dirname(stale.key), 0o700)

      // #then
      expect(existsSync(stale.key)).toBe(true)
      expect(context.capture.serialized()).toContain(
        '{"level":"warn","message":"opencode-server-v2: could not remove leftover run files","meta":{"code":"EACCES"}}',
      )
      expect(context.capture.serialized()).not.toContain(context.keyBase)
      expect(context.capture.serialized()).not.toContain('SUPERSECRETKEY')
    })
  })

  async function spawnWith(
    {boot, options, startOptions, capture}: ReturnType<typeof setup>,
    resolveBundledSkillsDirs: () => Promise<readonly string[]>,
  ) {
    options.deps = {...options.deps, resolveBundledSkillsDirs}
    const runs = await boot()
    await runs.start(WIDGET)
    return {start: startOptions[0], capture}
  }

  describe('bundled Systematic skills directory', () => {
    const PACKAGE = `/home/opencode/.cache/opencode/npm/@fro.bot/systematic@${DEFAULT_SYSTEMATIC_VERSION}/1800000000000/node_modules/@fro.bot/systematic`
    const SKILLS = `${PACKAGE}/skills`

    it('allows the resolved directory without an ask and keeps every other outside path at ask', async () => {
      // #given the image baked the plugin and the directory resolves
      const {start} = await spawnWith(setup(), async () => [SKILLS])
      const rules = start?.config?.permissions as {action: string; resource: string; effect: string}[]

      // #then the spawn config allows exactly that directory
      expect(rules).toEqual(
        expect.arrayContaining([{action: 'external_directory', resource: `${SKILLS}/*`, effect: 'allow'}]),
      )
      // #then it is the only allow, so the package root, the cache and every unrelated path still fall to the ask
      expect(rules.filter(rule => rule.action === 'external_directory' && rule.effect === 'allow')).toEqual([
        {action: 'external_directory', resource: `${SKILLS}/*`, effect: 'allow'},
      ])
      expect(rules.filter(rule => rule.action === 'external_directory' && rule.resource === '*')).toEqual([
        {action: 'external_directory', resource: '*', effect: 'ask'},
      ])
      // #then the edit tools cannot rewrite it
      expect(rules).toEqual(expect.arrayContaining([{action: 'edit', resource: `${SKILLS}/*`, effect: 'deny'}]))
    })

    it('warns and keeps the ask when the directory is not on disk, without failing the start', async () => {
      // #given a harness-only or cleared cache
      const {start, capture} = await spawnWith(setup(), async () => [])
      const rules = start?.config?.permissions as {action: string; resource: string; effect: string}[]

      // #then no exception is configured and the operator is told once
      expect(rules.filter(rule => rule.action === 'external_directory' && rule.effect === 'allow')).toEqual([])
      expect(capture.serialized()).toContain('bundled Systematic skills directory was not found')
    })

    it('resolves the default from the agent cache at the pinned Systematic version, not a literal version', async () => {
      // #given a throwaway agent cache laid out the way the installer lays it out
      const cache = mkdtempSync(path.join(os.tmpdir(), 'ws-skills-'))
      try {
        const skills = path.join(
          cache,
          'opencode',
          'npm',
          '@fro.bot',
          `systematic@${DEFAULT_SYSTEMATIC_VERSION}`,
          '1800000000000',
          'node_modules',
          '@fro.bot',
          'systematic',
          'skills',
        )
        mkdirSync(skills, {recursive: true})

        // #when the same resolver the default uses reads that cache
        const dirs = await resolveSystematicSkillsDirsV2(cache, DEFAULT_SYSTEMATIC_VERSION, {
          debug: () => undefined,
          info: () => undefined,
          warning: () => undefined,
          error: () => undefined,
        })

        // #then
        expect(dirs[0]).toBe(skills)
      } finally {
        rmSync(cache, {recursive: true, force: true})
      }
    })
  })

  describe('permission-gate request', () => {
    const REAL_GATE = {verifyRules: verifyPermissionRules}

    async function startWith(
      agent: () => Promise<Response>,
      requestTimeoutMs: number,
    ): Promise<{fake: FakeHandle; runs: OpencodeRunsV2; started: Promise<StartRunResult>; logged: () => string}> {
      const fake = createHandle({authorization: 'Basic one', agentResponse: agent})
      const {boot, options, capture} = setup({requestTimeoutMs, servers: [fake]})
      options.deps = {...options.deps, ...REAL_GATE}
      const runs = await boot()
      return {fake, runs, started: runs.start(WIDGET), logged: capture.serialized}
    }

    it.each([
      ['headers', async () => new Promise<Response>(() => {})],
      ['body', async () => stalledBody()],
    ])('fails the start and stops the server when the response %s stall', async (_label, agent) => {
      // #given a short bound
      const {fake, runs, started, logged} = await startWith(agent, 50)

      // #when / #then the timeout stays in force through the body read
      expect(await started).toEqual({ok: false, error: 'permission-gate'})
      expect(fake.shutdown).toHaveBeenCalledTimes(1)
      expect(kindOf(runs, 'run-1')).toBe('unknown')
      expect(logged()).toContain('agent-list-unavailable')
    })

    it('ends a stalled request when the run is stopped', async () => {
      // #given a bound far longer than the test
      const {fake, runs, started} = await startWith(async () => stalledBody(), 60_000)
      await vi.waitFor(() => expect(fake.fetchPaths).toContain('/api/agent'))

      // #when
      await runs.stop('run-1')

      // #then
      expect(await started).toEqual({ok: false, error: 'stopped'})
      expect(fake.shutdown).toHaveBeenCalledTimes(1)
    })

    it('reads the agent list from the spawned server', async () => {
      // #given a gate that calls the list source it is given
      const fake = createHandle({authorization: 'Basic one'})
      const verifyRules = vi.fn(async (source: {listAgents: () => Promise<unknown>}) => {
        await source.listAgents()
        return {success: true as const, data: {checkedAgents: ['build']}}
      })
      const {boot, options} = setup({servers: [fake]})
      options.deps = {...options.deps, verifyRules}
      const runs = await boot()

      // #when
      await runs.start(WIDGET)

      // #then
      expect(fake.fetchPaths).toContain('/api/agent')
    })
  })

  it('never writes the server credential to a log line', async () => {
    // #given a credential that would be recognisable
    const fake = createHandle({authorization: 'Basic TOPSECRETCREDENTIAL'})
    const {boot, capture} = setup({servers: [fake]})
    const runs = await boot()

    // #when the whole lifecycle ran
    await runs.start(WIDGET)
    await runs.stop('run-1')

    // #then
    expect(capture.serialized()).not.toContain('TOPSECRETCREDENTIAL')
  })

  describe('provider credentials', () => {
    const KEY = 'sk-ant-SUPERSECRETKEY-1234'
    const MODEL = 'anthropic/claude-sonnet-4-6'
    const BLOB = JSON.stringify({anthropic: {type: 'api', key: KEY}})

    const askedTheCredentialRoutes = (fake: FakeHandle): boolean =>
      fake.fetchPaths.some(p => p.startsWith('/api/credential') || p.startsWith('/api/integration'))

    interface Scenario {
      readonly blob?: string
      readonly model?: string
      readonly spawnConfigs?: readonly SpawnConfig[]
      readonly mergedConfig?: string
    }

    async function startOne(scenario: Scenario) {
      const context = setup({
        ...(scenario.model === undefined ? {} : {model: scenario.model}),
        ...(scenario.spawnConfigs === undefined ? {} : {spawnConfigs: scenario.spawnConfigs}),
      })
      const {blob, mergedConfig} = scenario
      context.options.deps = {
        ...context.options.deps,
        readAuthBlob: () => blob ?? null,
        ...(mergedConfig === undefined
          ? {}
          : {
              readSpawnConfig: () => {
                const parsed = spawnConfigFromMergedConfig(mergedConfig)
                if (!parsed.success) throw new Error(parsed.error.message)
                return parsed.data
              },
            }),
      }
      const runs = await context.boot()
      return {...context, runs, result: await runs.start(WIDGET)}
    }

    it('references one private key file per provider from the spawn config, and keeps the key out of every other channel', async () => {
      // #given a two-provider blob and a model
      const blob = JSON.stringify({anthropic: {type: 'api', key: KEY}, openai: {type: 'api', key: `${KEY}-openai`}})

      // #when
      const {result, runs, startOptions, fake, capture} = await startOne({blob, model: MODEL})

      // #then each provider has its own file holding its key, and nothing was asked of the server's credential routes
      expect(result).toEqual({ok: true})
      const anthropic = keyFileOf(startOptions[0], 'anthropic')
      const openai = keyFileOf(startOptions[0], 'openai')
      expect(anthropic).not.toBe(openai)
      expect(readFileSync(anthropic, 'utf8')).toBe(KEY)
      expect(readFileSync(openai, 'utf8')).toBe(`${KEY}-openai`)
      expect(askedTheCredentialRoutes(fake)).toBe(false)
      expect(JSON.stringify(startOptions)).not.toContain('SUPERSECRETKEY')

      // #and a stop removes the files
      await runs.stop('run-1')
      expect(existsSync(anthropic)).toBe(false)
      expect(existsSync(openai)).toBe(false)
      expect(capture.serialized()).not.toContain('SUPERSECRETKEY')
      expect(capture.serialized()).toContain('provider credentials provisioned')
    })

    it('gives each run its own key files, and stopping one leaves the other', async () => {
      // #given
      const first = createHandle({authorization: 'Basic first'})
      const second = createHandle({authorization: 'Basic second'})
      const {boot, options, startOptions} = setup({model: MODEL, servers: [first, second]})
      options.deps = {...options.deps, readAuthBlob: () => BLOB}
      const runs = await boot()
      await runs.start(WIDGET)
      await runs.start(GADGET)
      const firstFile = keyFileOf(startOptions[0], 'anthropic')
      const secondFile = keyFileOf(startOptions[1], 'anthropic')
      expect(secondFile).not.toBe(firstFile)

      // #when
      await runs.stop('run-1')

      // #then
      expect(existsSync(firstFile)).toBe(false)
      expect(readFileSync(secondFile, 'utf8')).toBe(KEY)
    })

    it.each([
      ['the model is configured and the blob is absent', {model: MODEL}, 'anthropic'],
      [
        'the blob has credentials for other providers only',
        {model: MODEL, blob: JSON.stringify({openai: {type: 'api', key: KEY}})},
        'anthropic',
      ],
      ['an overlay-only model is not covered by the blob', {model: 'openai/gpt-5.4-mini', blob: BLOB}, 'openai'],
      [
        'only another provider has an inline key',
        {spawnConfigs: [{model: MODEL, authenticatedProviders: ['openai']}]},
        'anthropic',
      ],
      ['the only configured key is empty', {mergedConfig: keyedConfig('')}, 'anthropic'],
      ['the only key is a {file:} reference with no target', {mergedConfig: keyedConfig('{file:}')}, 'anthropic'],
      ['the only key is an {env:} reference with no target', {mergedConfig: keyedConfig('{env:}')}, 'anthropic'],
    ] as const)('refuses the start when %s', async (_label, scenario, provider) => {
      // #when
      const {result, capture} = await startOne(scenario)

      // #then
      expect(result).toEqual({ok: false, error: 'credential-missing'})
      expect(capture.serialized()).toContain('credential-missing')
      expect(capture.serialized()).toContain(provider)
      expect(capture.serialized()).not.toContain('SUPERSECRETKEY')
    })

    it.each([
      ['neither a model nor a blob is configured (clone-only)', {}],
      ['there is a blob and no model, since every provider in it has its file', {blob: BLOB}],
      [
        'an overlay-only model is covered by the blob',
        {model: 'openai/gpt-5.4-mini', blob: JSON.stringify({openai: {type: 'api', key: KEY}})},
      ],
      ['the model provider has an inline key', {spawnConfigs: [{model: MODEL, authenticatedProviders: ['anthropic']}]}],
      ['the only key is a {file:} reference', {mergedConfig: keyedConfig('{file:/home/opencode/provider-key}')}],
      ['the only key is an {env:} reference', {mergedConfig: keyedConfig('{env:ANTHROPIC_API_KEY}')}],
    ] as const)('starts without reading a connection when %s', async (_label, scenario) => {
      // #when
      const {result, fake} = await startOne(scenario)

      // #then
      expect(result).toEqual({ok: true})
      expect(askedTheCredentialRoutes(fake)).toBe(false)
    })

    it('names no provider in the config of a clone-only deployment', async () => {
      const {startOptions, capture} = await startOne({})

      expect(startOptions[0]?.config).not.toHaveProperty('provider')
      expect(capture.serialized()).toContain('credential gate skipped')
    })

    it('reads the merged config fresh for every server and gates the provider that server loaded', async () => {
      // #given the file names anthropic for the first server and openai for the second, and a blob for anthropic only
      const first = createHandle({authorization: 'Basic first'})
      const second = createHandle({authorization: 'Basic second'})
      const {boot, options} = setup({
        servers: [first, second],
        spawnConfigs: [
          {model: MODEL, authenticatedProviders: []},
          {model: 'openai/gpt-5.4-mini', authenticatedProviders: []},
        ],
      })
      options.deps = {...options.deps, readAuthBlob: () => BLOB}
      const runs = await boot()
      expect(await runs.start(WIDGET)).toEqual({ok: true})
      await runs.stop('run-1')

      // #when / #then
      expect(await runs.start(GADGET)).toEqual({ok: false, error: 'credential-missing'})
      expect(askedTheCredentialRoutes(first)).toBe(false)
      expect(second.fetchPaths).toContain('/api/integration/openai')
      expect(second.fetchPaths).not.toContain('/api/integration/anthropic')
    })

    it('puts OPENCODE_DISABLE_MODELS_FETCH=1 in the spawn environment', async () => {
      const {boot, startOptions} = setup({parentEnv: {OPENCODE_DISABLE_MODELS_FETCH: '0'}})
      const runs = await boot()

      await runs.start(WIDGET)

      expect(startOptions[0]?.env?.OPENCODE_DISABLE_MODELS_FETCH).toBe('1')
    })
  })
})

/** A merged config whose only Anthropic credential is `value`. */
function keyedConfig(value: string): string {
  return JSON.stringify({model: 'anthropic/claude-sonnet-4-6', provider: {anthropic: {options: {apiKey: value}}}})
}

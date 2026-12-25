/**
 * OpenCode V2 servers for the workspace-agent: one server per run, started and stopped on the gateway's request.
 *
 * Spawn, password, readiness, plugin gate and shutdown come from `@fro-bot/runtime/workspace-v2`
 * (`startOpenCodeV2Server`). This module adds what only the workspace needs:
 *
 * - the child runs as the unprivileged agent identity with an environment built from an allowlist;
 * - each run has its own database directory, key files and loopback port, and its server's working directory is the
 *   run's repository checkout. A repository has at most one server at a time, and no server exists without a run;
 * - a server is offered to the proxy only after the plugin, permission and credential gates have passed, and one that
 *   fails a gate never serves (opencode-credentials-v2.ts, fro-bot/agent#1992);
 * - stopping a run interrupts what is active (reason `user`) before stdin closes, and answers once the process has
 *   exited;
 * - a server that dies is reported and not restarted.
 *
 * SECURITY INVARIANTS:
 * 1. Each server binds 127.0.0.1 only. The :9200 bearer proxy is the sole externally reachable surface.
 * 2. A server password lives inside its runtime handle. It is never logged and never put in the environment of anything
 *    but its own spawn.
 * 3. `target` hands out a server's address and credential only while that server is ready: a stop or an unexpected exit
 *    withdraws it at once, so the proxy never sends a credential to a process this service did not start.
 * 4. The service is root and a database directory is agent-writable, so it is removed entry by entry, never walked.
 */

import type {OpenCodeV2ServerHandle, Logger as RuntimeLogger} from '@fro-bot/runtime/workspace-v2'
import type {CredentialResult, PreparedKeyFiles, ProviderKeyEntry, SpawnConfig} from './opencode-credentials-v2.js'
import type {Logger, RunTarget, StartRunRequest, StartRunResult, StopRunResult} from './types.js'
import {chmod, mkdir, mkdtemp, chown as nodeChown, readdir, rm, rmdir, stat, unlink} from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

import {
  buildWorkspaceConfigV2,
  DEFAULT_SYSTEMATIC_VERSION,
  FRO_BOT_PLUGIN_ID,
  FRO_BOT_PLUGIN_PACKAGE,
  FRO_BOT_PLUGIN_VERSION,
  resolveSystematicSkillsDirsV2,
  startOpenCodeV2Server,
  SYSTEMATIC_PACKAGE,
  SYSTEMATIC_V2_PLUGIN_ID,
  verifyPermissionRules,
  withProviderKeyFiles,
  WORKSPACE_TRACING_HOST,
} from '@fro-bot/runtime/workspace-v2'
import {MAX_CONFIG_FILE_BYTES, readOptionalBoundedFile, readOptionalSecretBlob} from './config.js'
import {
  AGENT_GID,
  AGENT_HOME,
  AGENT_TMPDIR,
  AGENT_UID,
  AGENT_USERNAME,
  AGENT_XDG_CACHE_HOME,
  AGENT_XDG_CONFIG_HOME,
  AGENT_XDG_DATA_HOME,
  AGENT_XDG_STATE_HOME,
  OPENCODE_EXECUTABLE_PATH,
} from './identity.js'
import {
  modelProviderId,
  parseAuthBlob,
  prepareKeyFiles,
  spawnConfigFromMergedConfig,
  verifyCredentialGate,
  WORKSPACE_OPENCODE_V2_KEY_DIR,
} from './opencode-credentials-v2.js'

/**
 * `ready` means a start can be accepted; `starting` that boot is not finished; `degraded` that the config or the
 * credential blob is broken; `down` that the service is stopping.
 */
export type SupervisedOpencodeStatus = 'starting' | 'ready' | 'down' | 'degraded'

/** Mutable status reference updated by the run holder. */
export interface SupervisedStatusRef {
  status: SupervisedOpencodeStatus
}

/**
 * Where the runs' database directories live. Root-owned and never agent-writable: the service creates it, so a
 * path the agent can influence is never the target of a root-privileged `chown`. The parent
 * `/var/lib/workspace-agent` is created by deploy/workspace.Dockerfile next to the service's own home.
 */
export const WORKSPACE_OPENCODE_V2_DB_DIR = '/var/lib/workspace-agent/opencode-v2-db'

/** The file name inside a run directory (probe P15: V2 names it `opencode.db` on the release channel). */
const DATABASE_FILE_NAME = 'opencode.db'

/** The plugin specs the image installs at build time, in the order the config lists them. */
export const WORKSPACE_V2_PLUGIN_SPECS: readonly string[] = [
  `${SYSTEMATIC_PACKAGE}@${DEFAULT_SYSTEMATIC_VERSION}`,
  `${FRO_BOT_PLUGIN_PACKAGE}@${FRO_BOT_PLUGIN_VERSION}`,
]

/** The ids `GET /api/plugin` must list active after spawn (probe P13: matched by id, never by presence). */
export const WORKSPACE_V2_EXPECTED_PLUGIN_IDS: readonly string[] = [SYSTEMATIC_V2_PLUGIN_ID, FRO_BOT_PLUGIN_ID]

/** Where the entrypoint reads the root-only provider credential blob from when `WORKSPACE_OPENCODE_AUTH_FILE` is unset. */
export const DEFAULT_WORKSPACE_AUTH_FILE = '/run/workspace-agent/secrets/workspace_opencode_auth'

// ── Child environment ──────────────────────────────────────────────────────────

const PROXY_ENV_NAMES = ['HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'] as const
const CA_BUNDLE_ENV_NAMES = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'GIT_SSL_CAINFO'] as const
const LOCALE_ENV_NAMES = ['LANG', 'LANGUAGE', 'LC_ALL', 'LC_CTYPE'] as const

/** Trusted PATH for the child and its tools: the locations deploy/workspace.Dockerfile installs binaries at. */
const TRUSTED_OPENCODE_PATH = '/usr/local/bin:/usr/bin:/bin'

function copyEnvIfSet(source: NodeJS.ProcessEnv, target: Record<string, string>, name: string): void {
  const value = source[name]
  if (value !== undefined) target[name] = value
}

/**
 * Builds the V2 child environment from an allowlist, never by subtracting from `parentEnv`. The runtime spawn then
 * adds the password, the config content and the project-config and auto-update switches itself.
 *
 * The file watcher stays at V2's default: probe P3 found no difference with it on or off, so
 * `OPENCODE_DISABLE_FILEWATCHER` is neither set nor defaulted here, and the allowlist does not forward it from the
 * parent. V2 has no environment flag for background subagents (they are native).
 */
export function buildOpencodeV2Env(parentEnv: NodeJS.ProcessEnv, databasePath: string): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    HOME: AGENT_HOME,
    USER: AGENT_USERNAME,
    LOGNAME: AGENT_USERNAME,
    PATH: TRUSTED_OPENCODE_PATH,
    XDG_DATA_HOME: AGENT_XDG_DATA_HOME,
    XDG_CONFIG_HOME: AGENT_XDG_CONFIG_HOME,
    XDG_CACHE_HOME: AGENT_XDG_CACHE_HOME,
    XDG_STATE_HOME: AGENT_XDG_STATE_HOME,
    TMPDIR: AGENT_TMPDIR,
    OPENCODE_DB: databasePath,
    // The egress allowlist blocks models.opencode.ai (403); the bundled snapshot is the floor, so the fetch is noise.
    OPENCODE_DISABLE_MODELS_FETCH: '1',
  }

  for (const name of PROXY_ENV_NAMES) copyEnvIfSet(parentEnv, env, name)
  for (const name of CA_BUNDLE_ENV_NAMES) copyEnvIfSet(parentEnv, env, name)
  for (const name of LOCALE_ENV_NAMES) copyEnvIfSet(parentEnv, env, name)

  return env
}

// ── Run directories ────────────────────────────────────────────────────────────

export interface PrepareRunDatabaseOptions {
  /** Defaults to `WORKSPACE_OPENCODE_V2_DB_DIR`. */
  readonly baseDir?: string
  /** Defaults to the agent uid (identity.ts). */
  readonly uid?: number
  /** Defaults to the agent gid (identity.ts). */
  readonly gid?: number
  /** Test seam: the real `chown` needs privilege the test process does not have for uid 10001. */
  readonly chown?: (target: string, uid: number, gid: number) => Promise<void>
}

/**
 * Gives one run an empty database directory and returns the database path inside it.
 *
 * The base directory is root-owned and mode 0711: the agent can traverse it to reach a run's directory but can neither
 * list nor modify it. The run directory is created by `mkdtemp` under that root-owned parent, so the path the `chown`
 * acts on cannot be swapped for a symlink by the agent.
 */
export async function prepareRunDatabase(options: PrepareRunDatabaseOptions = {}): Promise<string> {
  const {baseDir = WORKSPACE_OPENCODE_V2_DB_DIR, uid = AGENT_UID, gid = AGENT_GID, chown = nodeChown} = options
  await mkdir(baseDir, {recursive: true, mode: 0o711})
  // `mkdir` applies the umask; the mode the agent needs is exact.
  await chmod(baseDir, 0o711)
  const runDir = await mkdtemp(path.join(baseDir, 'run-'))
  await chown(runDir, uid, gid)
  await chmod(runDir, 0o700)
  return path.join(runDir, DATABASE_FILE_NAME)
}

function errorCode(error: unknown): string {
  return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'unknown'
}

/**
 * Removes a run's database directory. Its owner is the agent, which can plant links and directories in it (also from
 * another run's server), so the root service never walks it: each entry is unlinked by name, which removes a link and
 * never follows one. A planted directory stays until the boot sweep, when no agent process exists.
 */
export async function removeRunDirectory(databasePath: string, logger: Logger): Promise<void> {
  const runDir = path.dirname(databasePath)
  try {
    for (const name of await readdir(runDir)) await unlink(path.join(runDir, name)).catch(() => undefined)
    await rmdir(runDir)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return
    logger.warn('opencode-server-v2: could not remove a run directory', {code: errorCode(error)})
  }
}

/** Removes what a killed service left behind. Only for boot: no server, and so no agent process, exists then. */
export async function clearRunLeftovers(directories: readonly string[], logger: Logger): Promise<void> {
  for (const directory of directories) {
    try {
      await rm(directory, {recursive: true, force: true})
    } catch (error) {
      logger.warn('opencode-server-v2: could not remove leftover run files', {code: errorCode(error)})
    }
  }
}

// ── Runs ───────────────────────────────────────────────────────────────────────

type StartServerFn = typeof startOpenCodeV2Server
type VerifyRulesFn = typeof verifyPermissionRules

export interface OpencodeRunsV2Deps {
  readonly startServer: StartServerFn
  readonly verifyRules: VerifyRulesFn
  /** Returns the database path for the next run, in a directory of its own. Default: `prepareRunDatabase()`. */
  readonly prepareDatabase: () => Promise<string>
  /** Removes every run directory, once, at boot. Default: both base directories. */
  readonly clearLeftovers: () => Promise<void>
  /**
   * Returns the raw provider credential blob, or null when none is provisioned (a clone-only deployment). May throw
   * for an unreadable file. Default: the hardened root-only secret read of `WORKSPACE_OPENCODE_AUTH_FILE`.
   */
  readonly readAuthBlob: () => string | null
  /** Writes the key files of one server start. Default: `prepareKeyFiles()`. */
  readonly prepareKeyFiles: (entries: readonly ProviderKeyEntry[]) => Promise<CredentialResult<PreparedKeyFiles>>
  /**
   * The model and the inline-authenticated providers the NEXT server will see. Called once per start, after the server
   * is up, because the file is agent-writable and a later server may load a different one. May throw for an unreadable
   * or malformed config. Default: the merged `opencode.json` the entrypoint wrote.
   */
  readonly readSpawnConfig: () => SpawnConfig
  /**
   * The installed Systematic `skills/` directory the image baked, or none when it is not on disk. Called once, at boot.
   * Default: the cache the image build filled, at the pinned Systematic version.
   */
  readonly resolveBundledSkillsDirs: (logger: RuntimeLogger) => Promise<readonly string[]>
}

export interface OpencodeRunsV2Options {
  /** The repos root: a run's checkout is `<rootDir>/<owner>/<repo>`. */
  readonly rootDir: string
  readonly logger: Logger
  /** Mutable status reference: boot and shutdown write transitions here. */
  readonly statusRef: SupervisedStatusRef
  /** Service environment the allowlisted child environment is sourced from. Default: `process.env`. */
  readonly parentEnv?: NodeJS.ProcessEnv
  /** Per-phase readiness bound for each start (listen, `/api/info`, plugin activation). Default 60000. */
  readonly readyTimeoutMs?: number
  /** Bound on each runtime request and on the permission-gate read, headers and body together. Default 5000. */
  readonly requestTimeoutMs?: number
  /** Absolute OpenCode executable. Default: `/usr/local/bin/opencode`. */
  readonly binaryPath?: string
  /** Literal absolute directories outside the checkout that stay reachable without a prompt. Default none. */
  readonly allowedExternalDirectories?: readonly string[]
  readonly deps?: Partial<OpencodeRunsV2Deps>
}

export interface OpencodeRunsV2 {
  /** Boot: clears leftovers and checks what can be checked without a server. Starts are refused until it is done. */
  readonly open: () => Promise<void>
  /** Starts the run's server and answers when it is ready. Safe to repeat. */
  readonly start: (request: StartRunRequest) => Promise<StartRunResult>
  /** Interrupts, stops and confirms the exit of the run's server, also one still starting. Safe to repeat. */
  readonly stop: (runId: string) => Promise<StopRunResult>
  /** Where the proxy sends the run's requests. Read on every request. */
  readonly target: (runId: string) => RunTarget
  /** Service shutdown: refuses new starts and stops every server. */
  readonly close: () => Promise<void>
}

interface RunningServer {
  readonly handle: OpenCodeV2ServerHandle
  /** Removes the run's files. Call only once the process is gone. */
  readonly release: () => Promise<void>
}

/** One registered run. Its mutable fields are the lifecycle; only this module writes them. */
interface Run {
  readonly runId: string
  /** `owner/repo`. */
  readonly repository: string
  readonly directory: string
  /** Aborted by a stop: it cancels a start in flight and the gates. */
  readonly abort: AbortController
  /** `unconfirmed`: the process may still be alive, so the repository stays held. */
  phase: 'starting' | 'ready' | 'exited' | 'stopping' | 'unconfirmed'
  /** Settles when the start has finished either way, never rejects. */
  started?: Promise<StartRunResult>
  server?: RunningServer
  stopping?: Promise<StopRunResult>
}

/** How many stopped run ids are remembered, the oldest dropped first. */
const STOPPED_RUNS_REMEMBERED = 1_000

/** The merged config the entrypoint writes and the server loads as its global config. */
export const MERGED_CONFIG_PATH = path.join(AGENT_XDG_CONFIG_HOME, 'opencode', 'opencode.json')

/**
 * The effective model and the providers that carry an inline credential setting, read from the merged config the spawn
 * loads (base + `WORKSPACE_OPENCODE_CONFIG` overlay + the `WORKSPACE_OPENCODE_MODEL` that wins when non-blank, all
 * resolved by `merge-config.mjs`). Reading the file the server loads, rather than recomputing the rule from the
 * environment, leaves one source that cannot drift from the server's. Absent file: no model, no inline auth. The file
 * is agent-writable, so it is opened without following symlinks and size-capped; the answer only selects which
 * providers the gate checks, it grants nothing, and it carries provider ids, never a value.
 */
export function readSpawnConfigFromFile(configPath: string = MERGED_CONFIG_PATH): SpawnConfig {
  const raw = readOptionalBoundedFile(configPath, MAX_CONFIG_FILE_BYTES)
  if (raw === null) return {authenticatedProviders: []}
  const parsed = spawnConfigFromMergedConfig(raw)
  if (!parsed.success) throw new Error(parsed.error.message)
  return parsed.data
}

/** `WORKSPACE_OPENCODE_AUTH_FILE` when set and non-blank, else the path the entrypoint defaults to. */
function authFilePath(env: NodeJS.ProcessEnv): string {
  const configured = env.WORKSPACE_OPENCODE_AUTH_FILE?.trim() ?? ''
  return configured === '' ? DEFAULT_WORKSPACE_AUTH_FILE : configured
}

/** The runtime logger takes `warning` and `debug`; the workspace logger takes `warn` and has no debug level. */
function toRuntimeLogger(logger: Logger): RuntimeLogger {
  return {
    debug: () => undefined,
    info: (message, context) => logger.info(message, context),
    warning: (message, context) => logger.warn(message, context),
    error: (message, context) => logger.error(message, context),
  }
}

/** Bound on the active-session listing a shutdown does before it interrupts. */
const ACTIVE_LISTING_TIMEOUT_MS = 5000

/** Per-request bound for the runtime's own calls and for the permission-gate read. */
const REQUEST_TIMEOUT_MS = 5000

/**
 * Settles with `work`, or rejects as soon as `signal` aborts, whichever comes first. A response whose body stalls
 * after the headers arrived is covered even when the transport underneath ignores the signal.
 */
async function untilAborted<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason)
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, {once: true})
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * Every session still active on this server. A server runs one run, so every active session on it belongs to that run.
 * Fail-soft: a listing that cannot be read leaves the shutdown with nothing to interrupt, and the process is still
 * stopped.
 */
async function listActiveSessionIds(handle: OpenCodeV2ServerHandle, logger: Logger): Promise<readonly string[]> {
  try {
    const response = await handle.fetch('/api/session/active', {signal: AbortSignal.timeout(ACTIVE_LISTING_TIMEOUT_MS)})
    if (!response.ok) {
      logger.warn('opencode-server-v2: could not list active sessions for shutdown', {status: response.status})
      return []
    }
    const body = (await response.json()) as {data?: unknown}
    if (typeof body.data !== 'object' || body.data === null || Array.isArray(body.data)) return []
    return Object.keys(body.data)
  } catch {
    logger.warn('opencode-server-v2: could not list active sessions for shutdown')
    return []
  }
}

/** The workspace config with a `{file:}` reference for each provider that has a key file. */
function configWithKeyFiles(
  content: Readonly<Record<string, unknown>>,
  keyFiles: Readonly<Record<string, string>>,
): Readonly<Record<string, unknown>> {
  if (Object.keys(keyFiles).length === 0) return content
  const provider = withProviderKeyFiles(content.provider, keyFiles)
  if (!provider.success) throw new Error(provider.error)
  return {...content, provider: provider.data}
}

/** What every server shares, decided once at boot. */
interface Boot {
  readonly config: Readonly<Record<string, unknown>>
  readonly expectations: Parameters<VerifyRulesFn>[1]
  readonly keyEntries: readonly ProviderKeyEntry[]
}

export function createOpencodeRunsV2(options: OpencodeRunsV2Options): OpencodeRunsV2 {
  const {
    rootDir,
    logger,
    statusRef,
    parentEnv = process.env,
    readyTimeoutMs = 60_000,
    requestTimeoutMs = REQUEST_TIMEOUT_MS,
    binaryPath = OPENCODE_EXECUTABLE_PATH,
    allowedExternalDirectories = [],
  } = options
  const {
    startServer = startOpenCodeV2Server,
    verifyRules = verifyPermissionRules,
    prepareDatabase = async () => prepareRunDatabase(),
    clearLeftovers = async () =>
      clearRunLeftovers([WORKSPACE_OPENCODE_V2_DB_DIR, WORKSPACE_OPENCODE_V2_KEY_DIR], logger),
    readAuthBlob = () => readOptionalSecretBlob(authFilePath(parentEnv)),
    readSpawnConfig = () => readSpawnConfigFromFile(),
    prepareKeyFiles: prepareKeys = async (entries: readonly ProviderKeyEntry[]) => prepareKeyFiles({entries, logger}),
    resolveBundledSkillsDirs = async (skillsLogger: RuntimeLogger) =>
      resolveSystematicSkillsDirsV2(AGENT_XDG_CACHE_HOME, DEFAULT_SYSTEMATIC_VERSION, skillsLogger),
  } = options.deps ?? {}

  const runtimeLogger = toRuntimeLogger(logger)
  const runs = new Map<string, Run>()
  // Run ids are never reused, so a stop is final: a start that arrives after it (delayed, or sent twice) would make a
  // server nobody owns. In memory only: a restart of this service ends every server anyway.
  const stoppedRunIds = new Set<string>()
  let boot: Boot | undefined
  let closed = false

  /** The config and the credential blob are static, so a failure here is final: no start is ever accepted. */
  const readBoot = async (): Promise<Boot | undefined> => {
    // A skill reads its own references and runs its own scripts from the Systematic package the image installed. That
    // directory is outside the checkout, so without an exception every read raises a Discord approval. The exact
    // directory (the installer's generation directory is a timestamp) is read from the cache the image build filled.
    //
    // The exception also lets the agent write there during its run: the cache is owned by uid 10001, who installed it
    // (deploy/scripts/install-opencode-v2-plugins.sh drops to that uid), so the directory is writable by the agent and a
    // change persists until the container is recreated. The `edit`/`write`/`patch` tools are denied for it
    // (permission-rules-v2.ts `bundledSkillsDirectories`); a shell command is not, and nothing but the agent's own
    // container reads what it writes. Not found (a harness-only image, a cache that was cleared): the ask stays.
    const bundledSkillsDirectories = await resolveBundledSkillsDirs(runtimeLogger)
    if (bundledSkillsDirectories.length === 0) {
      logger.warn('opencode-server-v2: the bundled Systematic skills directory was not found; skill reads will ask', {
        systematicVersion: DEFAULT_SYSTEMATIC_VERSION,
      })
    }
    const built = buildWorkspaceConfigV2(
      {plugins: WORKSPACE_V2_PLUGIN_SPECS, allowedExternalDirectories, bundledSkillsDirectories},
      runtimeLogger,
    )
    if (!built.success) {
      logger.error('opencode-server-v2: cannot build the workspace config', {message: built.error})
      return undefined
    }
    const shared = {config: built.data.content, expectations: built.data.expectations}
    // Errors name the provider id or the file path, never a key.
    try {
      const rawBlob = readAuthBlob()
      if (rawBlob === null) return {...shared, keyEntries: []}
      const parsed = parseAuthBlob(rawBlob)
      if (parsed.success) return {...shared, keyEntries: parsed.data}
      logger.error('opencode-server-v2: provider credential blob is unusable', {
        kind: parsed.error.kind,
        message: parsed.error.message,
      })
    } catch (error) {
      logger.error('opencode-server-v2: cannot read the provider credential blob', {
        message: error instanceof Error ? error.message : 'unknown',
      })
    }
    return undefined
  }

  /** Interrupt what is running, close stdin and confirm the exit. `exited`: the server had died on its own. */
  const stopServer = async (handle: OpenCodeV2ServerHandle): Promise<'stopped' | 'exited' | 'unconfirmed'> => {
    const ownedSessionIds = await listActiveSessionIds(handle, logger)
    try {
      const result = await handle.shutdown({ownedSessionIds})
      logger.info('opencode-server-v2: server stopped', {
        outcome: result.exit.outcome,
        interrupted: result.interrupts.stopped.length,
        unconfirmed: result.interrupts.unconfirmed.length,
      })
      const {outcome, code} = result.exit
      if (outcome === 'unconfirmed') return 'unconfirmed'
      // A stop can arrive before the exit of a server that died is noticed. One that this stop ended exits with 0.
      return outcome === 'already-exited' || (outcome === 'graceful' && code !== 0) ? 'exited' : 'stopped'
    } catch (error) {
      logger.error('opencode-server-v2: shutdown failed', {message: error instanceof Error ? error.message : 'unknown'})
      return 'unconfirmed'
    }
  }

  /**
   * Gates on the model this server will use, reading the merged config fresh: the file is agent-writable, so a later
   * server can load a different model than an earlier one, and the gate must check the one this server loaded.
   *
   * The gate checks the provider of the effective model (from the overlay or the env, whichever the merge chose). With
   * no model (a clone-only deployment) there is no request it could fail, so it checks the providers in the blob
   * instead, and with neither it has nothing to check. A provider with a key file, or whose merged config carries an
   * inline credential setting, needs no stored connection.
   */
  const credentialStep = async (
    serving: OpenCodeV2ServerHandle,
    keyEntries: readonly ProviderKeyEntry[],
    signal: AbortSignal,
  ): Promise<CredentialResult<unknown>> => {
    let spawnConfig: SpawnConfig
    try {
      spawnConfig = readSpawnConfig()
    } catch (error) {
      return {
        success: false,
        error: {
          kind: 'model-config-invalid',
          message: `Cannot read the effective model from the merged config: ${error instanceof Error ? error.message : 'unknown'}`,
        },
      }
    }
    const modelProvider = modelProviderId(spawnConfig.model)
    const requiredProviders = modelProvider === undefined ? keyEntries.map(entry => entry.providerId) : [modelProvider]
    if (requiredProviders.length === 0) {
      logger.info('opencode-server-v2: no model or provider credentials configured, credential gate skipped')
      return {success: true, data: []}
    }
    return verifyCredentialGate({
      handle: serving,
      requestTimeoutMs,
      signal,
      providers: requiredProviders,
      configuredAuth: [...spawnConfig.authenticatedProviders, ...keyEntries.map(entry => entry.providerId)],
    })
  }

  /** Spawns the run's server and passes it through the gates. A failure leaves no process and no file. */
  const launch = async (
    run: Run,
    {config, expectations, keyEntries}: Boot,
  ): Promise<{readonly server: RunningServer} | {readonly failure: StartRunResult}> => {
    const {signal} = run.abort
    const context = {runId: run.runId, repository: run.repository}
    let handle: OpenCodeV2ServerHandle | undefined
    let databasePath: string | undefined
    let removeKeys = async (): Promise<void> => undefined
    let died = false
    // Once, however many callers: the exit handler and a stop can both ask. Runs after the server's exit, so a database
    // that has to outlive the run is read before this.
    let released: Promise<void> | undefined
    const removeFiles = async (): Promise<void> => {
      await removeKeys()
      if (databasePath !== undefined) await removeRunDirectory(databasePath, logger)
    }
    const release = async (): Promise<void> => {
      released ??= removeFiles()
      return released
    }
    const abandon = async (failure: StartRunResult): Promise<{readonly failure: StartRunResult}> => {
      // Read before `stopServer`, whose own shutdown ends the process.
      const exitedByItself = died
      if (handle !== undefined && (await stopServer(handle)) === 'unconfirmed') run.phase = 'unconfirmed'
      await release()
      if (signal.aborted) return {failure: {ok: false, error: 'stopped'}}
      return {failure: exitedByItself ? {ok: false, error: 'server-exited'} : failure}
    }
    // A function, not a repeated property read: TypeScript would otherwise narrow `signal.aborted` across the awaits.
    const isStopped = (): boolean => signal.aborted
    const stopped = async (): Promise<{readonly failure: StartRunResult}> => abandon({ok: false, error: 'stopped'})

    try {
      const isCheckout = await stat(run.directory).then(
        entry => entry.isDirectory(),
        () => false,
      )
      if (!isCheckout) return await abandon({ok: false, error: 'no-checkout'})

      databasePath = await prepareDatabase()
      const keys = await prepareKeys(keyEntries)
      if (!keys.success) {
        logger.error('opencode-server-v2: cannot write the provider key files', {
          ...context,
          message: keys.error.message,
        })
        return await abandon({ok: false, error: 'prepare-failed'})
      }
      removeKeys = keys.data.remove
      if (keyEntries.length > 0) {
        logger.info('opencode-server-v2: provider credentials provisioned', {
          providers: Object.keys(keys.data.keyFiles),
          count: keyEntries.length,
        })
      }
      // A stop during preparation found no start in flight to cancel, so nothing else ends this one.
      if (isStopped()) return await stopped()

      // The signal given to the runtime spawn governs the server for its whole life, and aborting it after the start
      // runs the handle's own shutdown with no sessions to interrupt; that shutdown is memoized, so it would win over
      // `stopServer`. So the spawn gets its own signal, forwarded only while the start is in flight.
      const startAbort = new AbortController()
      const cancelStart = (): void => startAbort.abort()
      signal.addEventListener('abort', cancelStart, {once: true})
      let started: Awaited<ReturnType<StartServerFn>>
      try {
        started = await startServer(
          {
            binaryPath,
            // The server's working directory is also the location of a request that names none, so it is the run's own
            // checkout. 2.6.6 loads neither `.env` nor `bunfig.toml` from it, and project config is off.
            directory: run.directory,
            expectedPluginIds: WORKSPACE_V2_EXPECTED_PLUGIN_IDS,
            // The plugin stays off in the workspace; the spawn writes the launcher variable that says so.
            tracingHost: WORKSPACE_TRACING_HOST,
            config: configWithKeyFiles(config, keys.data.keyFiles),
            env: buildOpencodeV2Env(parentEnv, databasePath),
            // The guard for the agent's `opencode` command (#2369) goes in the root-owned base directory
            // (`<base>/run-x/opencode.db`), which the agent can traverse but not write.
            cliShimParentDirectory: path.dirname(path.dirname(databasePath)),
            uid: AGENT_UID,
            gid: AGENT_GID,
            timeouts: {
              listenTimeoutMs: readyTimeoutMs,
              infoTimeoutMs: readyTimeoutMs,
              agentReadyTimeoutMs: readyTimeoutMs,
              // Teardown has to finish inside main.ts's 25s drain: listing 5s + interrupts 8s + exit 5s + kill 2s.
              requestTimeoutMs,
              interruptSettleTimeoutMs: 8000,
              exitTimeoutMs: 5000,
              killConfirmTimeoutMs: 2000,
            },
            signal: startAbort.signal,
          },
          runtimeLogger,
        )
      } finally {
        signal.removeEventListener('abort', cancelStart)
      }
      if (!started.success) {
        if (started.error.cleanup === 'unconfirmed') run.phase = 'unconfirmed'
        if (!isStopped()) {
          logger.warn('opencode-server-v2: start failed', {
            ...context,
            kind: started.error.kind,
            message: started.error.message,
            ...(started.error.plugins === undefined ? {} : {plugins: started.error.plugins}),
          })
        }
        return await abandon({ok: false, error: 'server-start-failed', reason: started.error.kind})
      }
      const serving = started.data
      handle = serving
      serving.exited.then(
        () => {
          died = true
        },
        () => undefined,
      )

      // The effective rules are the source of truth: a server whose rules do not hold never serves.
      const gate = await verifyRules(
        {
          listAgents: async () => {
            // One bound for headers and body, joined with the stop signal: the handle's raw fetch has none.
            const gateSignal = AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)])
            const read = async (): Promise<unknown> => {
              const response = await serving.fetch('/api/agent', {signal: gateSignal})
              if (!response.ok) throw new Error(`HTTP ${response.status}`)
              return response.json()
            }
            return untilAborted(gateSignal, read())
          },
        },
        expectations,
        runtimeLogger,
      )
      if (isStopped()) return await stopped()
      if (!gate.success) {
        logger.error('opencode-server-v2: permission gate failed', {
          ...context,
          kind: gate.error.kind,
          message: gate.error.message,
        })
        return await abandon({ok: false, error: 'permission-gate'})
      }

      const gated = await credentialStep(serving, keyEntries, signal)
      // A request cut short by a stop was not refused.
      if (isStopped()) return await stopped()
      if (!gated.success) {
        logger.error('opencode-server-v2: credential gate failed', {
          ...context,
          kind: gated.error.kind,
          message: gated.error.message,
          ...(gated.error.providers === undefined ? {} : {providers: gated.error.providers}),
        })
        const error = gated.error.kind === 'model-config-invalid' ? 'model-config-invalid' : 'credential-missing'
        return await abandon({ok: false, error})
      }
      if (died) return await abandon({ok: false, error: 'server-exited'})
      logger.info('opencode-server-v2: ready', {...context, pid: serving.pid})
      return {server: {handle: serving, release}}
    } catch (error) {
      logger.error('opencode-server-v2: start threw', {
        ...context,
        message: error instanceof Error ? error.message : 'unknown',
      })
      return abandon({ok: false, error: 'prepare-failed'})
    }
  }

  /** A start the service's own shutdown cut short says so: the caller must not read it as this run's failure. */
  const cutShort = (failure: StartRunResult): StartRunResult => (closed ? {ok: false, error: 'shutting-down'} : failure)

  const begin = async (run: Run, shared: Boot): Promise<StartRunResult> => {
    const launched = await launch(run, shared)
    if ('failure' in launched) {
      if (run.phase !== 'unconfirmed') runs.delete(run.runId)
      return cutShort(launched.failure)
    }
    const {server} = launched
    run.server = server
    server.handle.exited.then(
      async () => {
        // A stop in progress owns the cleanup.
        if (run.phase === 'starting' || run.phase === 'stopping') return
        logger.error('opencode-server-v2: server exited unexpectedly', {
          runId: run.runId,
          repository: run.repository,
        })
        run.phase = 'exited'
        await server.release()
      },
      () => undefined,
    )
    // A stop that arrived with the last gate shuts this server down; the start it cut short does not report success.
    if (run.abort.signal.aborted) return cutShort({ok: false, error: 'stopped'})
    run.phase = 'ready'
    return {ok: true}
  }

  const teardown = async (run: Run): Promise<StopRunResult> => {
    const hadExited = run.phase === 'exited'
    if (run.phase !== 'unconfirmed') run.phase = 'stopping'
    run.abort.abort()
    await run.started
    // A function, not a property read: TypeScript would otherwise keep the phase assigned above across the await.
    const phase = (): Run['phase'] => run.phase
    if (phase() === 'unconfirmed') return {ok: false, error: 'exit-unconfirmed'}
    // A start that was cut short has stopped its own server and removed its files.
    const {server} = run
    if (server === undefined) return {ok: true, server: 'stopped'}
    const ended = hadExited ? 'exited' : await stopServer(server.handle)
    if (ended === 'unconfirmed') {
      run.phase = 'unconfirmed'
      return {ok: false, error: 'exit-unconfirmed'}
    }
    await server.release()
    runs.delete(run.runId)
    return {ok: true, server: ended}
  }

  const stop = async (runId: string): Promise<StopRunResult> => {
    stoppedRunIds.add(runId)
    if (stoppedRunIds.size > STOPPED_RUNS_REMEMBERED) {
      const [oldest] = stoppedRunIds
      if (oldest !== undefined) stoppedRunIds.delete(oldest)
    }
    let result: StopRunResult = {ok: true, server: 'none'}
    const run = runs.get(runId)
    if (run !== undefined) {
      run.stopping ??= teardown(run).finally(() => {
        run.stopping = undefined
      })
      result = await run.stopping
    }
    // Read after the teardown: a shutdown that began while it ran is what the caller's run is failing on.
    return closed ? {...result, shuttingDown: true} : result
  }

  const start = async ({owner, repo, runId}: StartRunRequest): Promise<StartRunResult> => {
    if (closed) return {ok: false, error: 'shutting-down'}
    if (boot === undefined) return {ok: false, error: 'not-ready'}
    const repository = `${owner}/${repo}`
    const existing = runs.get(runId)
    if (existing !== undefined) {
      if (existing.repository !== repository) return {ok: false, error: 'run-mismatch'}
      if (existing.phase === 'ready') return {ok: true}
      if (existing.phase === 'exited') return {ok: false, error: 'server-exited'}
      if (existing.phase === 'stopping') return {ok: false, error: 'stopped'}
      if (existing.phase === 'unconfirmed') return {ok: false, error: 'exit-unconfirmed'}
      return existing.started ?? {ok: false, error: 'not-ready'}
    }
    if (stoppedRunIds.has(runId)) return {ok: false, error: 'stopped'}
    for (const other of runs.values()) {
      if (other.repository !== repository) continue
      if (other.phase !== 'exited') return {ok: false, error: 'repository-busy', runId: other.runId}
      // Its server is gone, so the new run replaces it.
      runs.delete(other.runId)
    }
    // Registered before the first await, so a second start for this run or repository finds it.
    const run: Run = {
      runId,
      repository,
      directory: path.join(rootDir, owner, repo),
      abort: new AbortController(),
      phase: 'starting',
    }
    runs.set(runId, run)
    run.started = begin(run, boot)
    return run.started
  }

  return {
    start,
    stop,

    async open(): Promise<void> {
      await clearLeftovers()
      const read = await readBoot()
      // A shutdown that arrived meanwhile wins: the status stays as it set it.
      if (closed) return
      boot = read
      statusRef.status = read === undefined ? 'degraded' : 'ready'
    },

    target(runId: string): RunTarget {
      const run = runs.get(runId)
      if (run?.phase === 'starting') return {kind: 'starting'}
      if (run?.phase === 'exited') return {kind: 'exited'}
      if (run?.phase !== 'ready' || run.server === undefined) return {kind: 'unknown'}
      const {handle} = run.server
      return {kind: 'ready', url: handle.url, authorization: handle.authorizationHeader(), directory: run.directory}
    },

    async close(): Promise<void> {
      closed = true
      statusRef.status = 'down'
      await Promise.all([...runs.keys()].map(stop))
    },
  }
}

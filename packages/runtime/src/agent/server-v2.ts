import type {ChildProcess} from 'node:child_process'
import type {Result} from '@bfra.me/es/result'
import type {Logger} from '../shared/logger.js'
import type {OpencodeCliShim} from './cli-shim.js'
import type {SandboxViewPolicy} from './sandbox-view.js'
import {Buffer} from 'node:buffer'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {readFileSync} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'
import {sleep} from '../shared/async.js'
import {FRO_BOT_TRACING_LAUNCHER_ENV} from '../shared/constants.js'
import {toErrorMessage} from '../shared/errors.js'
import {err, ok} from '../shared/types.js'
import {createOpencodeCliShim, OPENCODE_CLI_SHIM_FILE, prependPathDirectory, probeOpencodeCliShim} from './cli-shim.js'
import {filterAgentEnv} from './filter-env.js'
import {buildSetprivDropArgs} from './sandbox-identity.js'
import {
  GATE_ERR_FILE,
  GATE_GO_FILE,
  GATE_NS_FILE,
  rootChainMounts,
  rootChainReport,
  rootChainTail,
} from './sandbox-namespace.js'
import {
  buildTracingLauncherValue,
  type OpenCodeV2TracingDecision,
  type OpenCodeV2TracingSetting,
} from './tracing-launcher.js'

/**
 * Spawn, authenticate to, gate and shut down a stock OpenCode V2 server (`serve --stdio`).
 *
 * Raw HTTP with a few minimal response parsers: only the endpoints this lifecycle needs, no SDK dependency.
 *
 * Facts this module is built on, all measured against v2.2.0 (probe results P1, P10, P11, P13, P15):
 * - `--stdio` exits when stdin closes, and exits after about 150 ms if stdin is `ignore`, so stdin is a held pipe.
 * - Without `--port` upstream binds 4096 and increments, so `--port` is always passed: the caller's, or 0, which makes
 *   the server bind a free port and report it. A port picked here and released could be taken before the server binds it.
 * - `GET /api/info` answers 200 while plugins are still activating. Up to v2.2.6 `GET /api/agent` answers 503
 *   ("Location plugins did not finish activating") until they finish. From v2.2.7 (anomalyco/opencode#62796) it
 *   answers 200 at once and `GET /api/plugin` lists `data: []` until activation lands, so only the plugin gate proves
 *   activation. Both gates stay, and the code does not depend on which version it talks to.
 * - Nothing upstream bounds a hung plugin activation. Every wait here has its own bound.
 * - A failed plugin leaves the server up and shows only as `state.status: 'failed'` in `GET /api/plugin`, whose
 *   error string carries paths and a stack. Only ids and statuses are ever reported here.
 * - Every 401 has the same body, so a 401 is reported as an auth failure and never retried.
 * - A stdin close or SIGTERM keeps an in-flight turn's execution claim (the shutdown reason is not `user`), and
 *   the next server may resume it. An interrupt over HTTP carries reason `user` and releases the claim, so
 *   shutdown interrupts first and closes stdin second.
 * - `{interrupted: false}` is ambiguous (idle, or the turn is not yet admitted), so it is never read as a stop.
 *   A stop needs the session to be absent from `GET /api/session/active` after an `{interrupted: true}` reply.
 */

export interface OpenCodeV2Timeouts {
  /** Time from spawn to the `{url}` line on stdout. Upstream boots in well under a second; this covers a cold runner. */
  readonly listenTimeoutMs: number
  /** Time for `GET /api/info` to answer 200. */
  readonly infoTimeoutMs: number
  /**
   * Time for `GET /api/agent` to stop answering 503. Up to v2.2.6 this covers a hung plugin activation, which
   * upstream never bounds (P10); from v2.2.7 `/api/agent` answers 200 at once, so `pluginGateTimeoutMs` bounds it.
   * Plugins are installed before the spawn, so a healthy activation takes seconds.
   */
  readonly agentReadyTimeoutMs: number
  /**
   * Time, after `/api/agent` is ready, for every expected plugin to be listed active. From v2.2.7 the list is empty
   * until activation lands, so this gate polls rather than reading once. An expected id listed `failed` ends it at once.
   */
  readonly pluginGateTimeoutMs: number
  /** Cap on a single gate or shutdown request, so one unanswered request cannot consume a whole phase. */
  readonly requestTimeoutMs: number
  readonly pollIntervalMs: number
  /** Time for interrupted sessions to leave `GET /api/session/active`. Measured interrupts land in under 30 ms. */
  readonly interruptSettleTimeoutMs: number
  /** Time for the process to exit after stdin closes. Measured 10 to 150 ms. */
  readonly exitTimeoutMs: number
  /** Time to observe the exit after SIGKILL. */
  readonly killConfirmTimeoutMs: number
}

export const DEFAULT_OPENCODE_V2_TIMEOUTS: OpenCodeV2Timeouts = {
  listenTimeoutMs: 30_000,
  infoTimeoutMs: 15_000,
  agentReadyTimeoutMs: 120_000,
  // Since 2.2.7 `/api/agent` no longer waits for plugins, so this gate alone bounds their activation.
  pluginGateTimeoutMs: 60_000,
  requestTimeoutMs: 10_000,
  pollIntervalMs: 100,
  interruptSettleTimeoutMs: 10_000,
  exitTimeoutMs: 5000,
  killConfirmTimeoutMs: 2000,
}

export type OpenCodeV2StartErrorKind =
  | 'aborted'
  | 'auth-failed'
  | 'exited-early'
  | 'invalid-options'
  | 'listen-timeout'
  | 'not-ready'
  | 'plugin-gate'
  | 'secret-registration-failed'
  | 'spawn-failed'
  | 'url-mismatch'

export type OpenCodeV2ExitOutcome = 'already-exited' | 'forced' | 'graceful' | 'unconfirmed'

export interface OpenCodeV2ExitInfo {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
}

export interface OpenCodeV2PluginProblem {
  readonly id: string
  readonly status: 'absent' | 'failed'
}

/** A failed start. `message` never carries the password or a plugin's error text. */
export interface OpenCodeV2StartError {
  readonly kind: OpenCodeV2StartErrorKind
  readonly message: string
  /** Exit code of a child that died before it was ready. */
  readonly exitCode?: number | null
  /** Set for `plugin-gate`. */
  readonly plugins?: readonly OpenCodeV2PluginProblem[]
  /** What happened to the child on the way out of the failed start. */
  readonly cleanup?: OpenCodeV2ExitOutcome
}

export interface OpenCodeV2ShutdownOptions {
  /** Sessions this run owns. Each is interrupted, with reason `user`, before stdin closes. */
  readonly ownedSessionIds?: readonly string[]
}

export interface OpenCodeV2ShutdownResult {
  readonly interrupts: {
    /** Got `{interrupted: true}` and then left the active list. */
    readonly stopped: readonly string[]
    /** Never got `{interrupted: true}` and are not active: idle, or not admitted yet. Not a confirmed stop. */
    readonly notRunning: readonly string[]
    /** Still active at the bound, or the state could not be read. */
    readonly unconfirmed: readonly string[]
  }
  readonly exit: {readonly outcome: OpenCodeV2ExitOutcome} & OpenCodeV2ExitInfo
}

export interface OpenCodeV2ServerHandle {
  /** Always `http://127.0.0.1:<port>` on the port passed to the child. */
  readonly url: string
  readonly pid: number
  /** The location every gate request targeted. */
  readonly directory: string
  /** `fetch` against the server with Authorization and `x-opencode-directory` set. `path` is relative to `url`. */
  readonly fetch: (path: string, init?: RequestInit) => Promise<Response>
  /** For a proxy that injects the credential per request. A function, so serialising the handle cannot leak it. */
  readonly authorizationHeader: () => string
  /** Resolves on the process exit event. Never rejects. */
  readonly exited: Promise<OpenCodeV2ExitInfo>
  /**
   * Marks a session as owned by this run. Owned sessions are interrupted before stdin closes on every shutdown
   * path, including the caller's abort signal, which cannot carry ids of its own. Register a session as soon as it
   * exists.
   */
  readonly registerOwnedSession: (sessionId: string) => void
  /**
   * Interrupts owned sessions (registered ones plus `ownedSessionIds`), closes stdin and confirms the exit.
   * Idempotent and shared with the abort path: later calls return the first result, and ids that arrive after
   * the first call or after an abort are not interrupted.
   */
  readonly shutdown: (options?: OpenCodeV2ShutdownOptions) => Promise<OpenCodeV2ShutdownResult>
  /**
   * Closes stdin and waits up to `boundMs` for the server to exit, so it flushes its open turn. Sends no signal and
   * interrupts nothing: for a caller about to kill the server's namespace anyway. Never rejects.
   */
  readonly endStdin: (boundMs: number) => Promise<void>
}

export interface OpenCodeV2Deps {
  /** Signal the child's process group. Default: `process.kill(-pid, signal)`. */
  readonly killGroup: (pid: number, signal: NodeJS.Signals) => void
  /**
   * Runs the made CLI guard once as the identity the server will run as (`identity`: the spawn's uid and gid; absent: the
   * caller's own). Default: `probeOpencodeCliShim`. A guard that cannot run, as on a `noexec` mount, is left off the `PATH`.
   */
  readonly probeCliShim: (
    shimFile: string,
    identity?: {readonly uid: number; readonly gid: number},
  ) => Result<null, string>
}

/**
 * Launch the server as an unprivileged sandbox user from a non-root caller (`isolate-agent`).
 *
 * Node's own `uid`/`gid` spawn options need root, which the Action does not have. This mode wraps the server in
 * `sudo -n --preserve-env=<names> -- setpriv <drop> -- env <identity> <binary>`: `setpriv` has to run as root to clear
 * the supplementary groups, then drops. Secret values (the server password, the config content) reach the child only
 * through the preserved-name list and never appear in argv. sudo-rs ignores `-E`, hence the explicit list.
 *
 * Everything non-secret that names the user's own places (`HOME`, `XDG_*`, `PATH`, ...) is set with `env` after the
 * drop, because `sudo` resets those. The caller resolves the XDG paths from the *runner's* environment, so a restored
 * database and cached plugins stay where cache restore and save expect them.
 */
export interface OpenCodeV2SandboxLaunch {
  /** Absolute paths, resolved by the preflight. */
  readonly sudoPath: string
  readonly setprivPath: string
  readonly envPath: string
  readonly account: {readonly name: string; readonly uid: number; readonly gid: number; readonly home: string}
  /** Fixed `PATH` for the child. */
  readonly path: string
  /** The read-only filesystem view to enter before the drop. Without it the launch runs in the host's mount namespace. */
  readonly view?: OpenCodeV2SandboxView
  readonly tmpdir: string
  readonly xdg: {
    readonly data: string
    readonly config: string
    readonly cache: string
    readonly state: string
  }
  /** Further non-secret variables, e.g. `GH_CONFIG_DIR` pointing into the sandbox. Set after the drop. */
  readonly extraEnv?: Readonly<Record<string, string>>
}

/**
 * The launch chain into a read-only view, in a private mount namespace: `unshare` makes the namespace, the builder bundle
 * (the Action's own Node, as root) builds and verifies the view, then `pivot_root` enters it and the old root is unmounted
 * before the drop. Every path is an absolute argument of one of two fixed scripts, never part of shell text.
 */
export interface OpenCodeV2SandboxView {
  readonly unsharePath: string
  readonly shPath: string
  readonly pivotRootPath: string
  readonly umountPath: string
  /** The Node that runs the builder: the Action's own (`process.execPath`). */
  readonly nodePath: string
  /** `dist/sandbox-view.js` of the published install. */
  readonly builderPath: string
  readonly policy: SandboxViewPolicy
  /**
   * The gate that holds the chain at its first step until the runner has captured the launch's namespace id. The directory
   * is created by the runner for this launch alone and is writable only by it and by root.
   */
  readonly gate: {
    readonly dir: string
    readonly readlinkPath: string
    readonly sleepPath: string
    /** Ticks of 0.1 s the gate waits for the go-ahead before it exits without running anything. */
    readonly ticks: number
  }
}

/** One launcher-owned `git config` entry for the server child (see `StartOpenCodeV2ServerOptions.gitConfig`). */
export interface OpenCodeV2GitConfigEntry {
  readonly key: string
  readonly value: string
}

export interface StartOpenCodeV2ServerOptions {
  /** The verified stock binary. */
  readonly binaryPath: string
  /** Child working directory, and the location the readiness and plugin gates ask about. */
  readonly directory: string
  /** Plugin ids that must be listed `active`. Empty skips the plugin gate. */
  readonly expectedPluginIds: readonly string[]
  /**
   * Becomes `OPENCODE_CONFIG_CONTENT`. When absent the child gets none, whatever the parent environment holds. With a late
   * `tracingHost` this is the content for a start that does not trace; the decision may replace it.
   */
  readonly config?: Readonly<Record<string, unknown>>
  /**
   * Who launches this server, and what it says about tracing: the Action (off, or on with the relay's port and the run's
   * identity) or the workspace. Required, with no default, so a new launcher cannot start a server without saying which it
   * is. It becomes the plugin's launcher variable (`OPENCODE_FROBOT_TRACING`); any value of that variable in `env` is
   * removed first, so a job environment can never set what the plugin reads.
   *
   * A plain host is used as it is. A resolver is called once per start, with no await between it and the spawn, and what it
   * returns (the host and, if it changes, the config content) is what the child receives: so a fact
   * that can change while the start is being prepared (the Action's relay exiting) is read at the last possible moment, and
   * the launcher document and the config can never disagree.
   */
  readonly tracingHost: OpenCodeV2TracingSetting
  /** Source environment, scrubbed through `filterAgentEnv`. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv
  /** Default: the server binds a free loopback port and reports it. */
  readonly port?: number
  /**
   * Run the child as this uid and gid (POSIX). The workspace service is root and the server must not be. Both or
   * neither: when the spawn cannot take the identity it fails (`spawn-failed`), never falling back to the caller's.
   */
  readonly uid?: number
  readonly gid?: number
  /** Launch through sudo and setpriv as a sandbox user. Mutually exclusive with `uid`/`gid`. */
  readonly sandbox?: OpenCodeV2SandboxLaunch
  /**
   * Where the guard for the agent's `opencode` command is made (see `cli-shim.ts`, fro-bot/agent#2369): a fresh directory
   * under this one, put first on the child's `PATH` and removed when the server exits. Default `os.tmpdir()`. Not used with
   * `sandbox`, whose lifecycle makes its own (the sandbox's `PATH` is fixed before the launch and its view must grant the
   * directory), and not made on Windows, where the shim, a POSIX `sh` script, cannot run.
   */
  readonly cliShimParentDirectory?: string
  /**
   * Git configuration the launcher sets for the child, and for the shell and tools it spawns, through the environment:
   * `GIT_CONFIG_COUNT` and one `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` pair per entry, in order. Nothing is written to
   * disk and no repository config is touched. The environment filter drops every inherited `GIT_CONFIG_*`, so these entries are
   * the only ones: a job cannot add to or override them. Absent or empty: the child gets no `GIT_CONFIG_*` at all.
   */
  readonly gitConfig?: readonly OpenCodeV2GitConfigEntry[]
  readonly timeouts?: Partial<OpenCodeV2Timeouts>
  /**
   * The caller's deadline, honoured for the server's whole life. Aborting during startup fails the start. Aborting
   * afterwards runs the handle's `shutdown`. The signal governs the child only: shutdown's own requests use a bound
   * of their own, so an aborted signal never disables the owned-session interrupts.
   */
  readonly signal?: AbortSignal
  /**
   * Called with the generated password before the child is spawned, so the host can mask it
   * (`core.setSecret` in the Action). A throw fails the start, closed.
   */
  readonly maskSecret?: (value: string) => void
  readonly deps?: Partial<OpenCodeV2Deps>
  /**
   * Called synchronously with the pid of the spawned launcher, the moment it exists. A sandbox launch's privileged part
   * outlives that process's own signals, so whoever tears the launch down needs the pid to find its mount namespace.
   */
  readonly onSpawn?: (pid: number) => void
  /**
   * TEST HOOK: receives the server's stderr as it arrives, unscrubbed (a test's credentials are fake). Production never passes
   * it, and without it stderr is discarded. Not for any caller that holds a real credential.
   */
  readonly onStderr?: (chunk: string) => void
}

const LOOPBACK = '127.0.0.1'
const BASIC_USERNAME = 'opencode'
const REDACTED = '[REDACTED]'
const MAX_STDOUT_LINE_BYTES = 64 * 1024
/** The only address accepted from a server told to choose its port: the loopback host and a port, nothing else. */
const CHOSEN_PORT_URL = /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/

function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // A negative pid addresses the group. The child is spawned detached, so the group is the server plus
    // everything its tools started, and a forced stop leaves no stragglers.
    process.kill(process.platform === 'win32' ? pid : -pid, signal)
  } catch {
    // Already gone.
  }
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65_535
}

/**
 * Whether the listening line's address may be used. With a port from the caller it must be exactly that one. Otherwise the
 * port is the server's choice and only the rest is fixed.
 */
function isAcceptedUrl(url: string, requestedPort: number | undefined): boolean {
  if (requestedPort !== undefined) return url === `http://${LOOPBACK}:${requestedPort}`
  const port = CHOSEN_PORT_URL.exec(url)?.[1]
  return port !== undefined && isValidPort(Number(port))
}

/** Resolves true if `promise` settles before `ms`, false otherwise. Clears its timer either way. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const timedOut = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    return await Promise.race([promise.then(() => true as const), timedOut])
  } finally {
    clearTimeout(timer)
  }
}

interface ChildState {
  readonly process: ChildProcess
  readonly exited: Promise<OpenCodeV2ExitInfo>
  /** Set by the exit event; null while running. */
  exit: OpenCodeV2ExitInfo | null
}

function trackChild(child: ChildProcess): ChildState {
  const state: ChildState = {
    process: child,
    exit: null,
    exited: new Promise(resolve => {
      child.once('exit', (code, signal) => {
        state.exit = {code, signal}
        resolve({code, signal})
      })
    }),
  }
  return state
}

/**
 * Closes stdin, then escalates to SIGKILL on the process group, and reports what was observed. Used by
 * shutdown and by every failed-start path, so no failure leaves a server behind.
 */
async function terminateChild(
  state: ChildState,
  timeouts: OpenCodeV2Timeouts,
  deps: OpenCodeV2Deps,
  logger: Logger,
): Promise<{readonly outcome: OpenCodeV2ExitOutcome} & OpenCodeV2ExitInfo> {
  if (state.exit !== null) return {outcome: 'already-exited', ...state.exit}
  const pid = state.process.pid
  try {
    state.process.stdin?.end()
  } catch {
    // The pipe is already closed; the exit wait below decides what happens next.
  }
  if (await settlesWithin(state.exited, timeouts.exitTimeoutMs)) {
    const exit = await state.exited
    return {outcome: 'graceful', ...exit}
  }
  logger.warning('OpenCode V2 server did not exit after stdin closed; killing its process group', {
    pid,
    exitTimeoutMs: timeouts.exitTimeoutMs,
  })
  if (pid !== undefined) deps.killGroup(pid, 'SIGKILL')
  if (await settlesWithin(state.exited, timeouts.killConfirmTimeoutMs)) {
    const exit = await state.exited
    return {outcome: 'forced', ...exit}
  }
  logger.error('OpenCode V2 server exit could not be confirmed after SIGKILL', {pid})
  return {outcome: 'unconfirmed', code: null, signal: null}
}

type RequestOutcome =
  {readonly kind: 'response'; readonly status: number; readonly body: unknown} | {readonly kind: 'unreachable'}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

interface PluginEntry {
  readonly id: string | undefined
  readonly status: 'active' | 'failed' | 'unknown'
}

/** `GET /api/plugin` is `{location, data: Plugin.Info[]}`; `Plugin.Info.state` is `active` or `failed` (schema/src/plugin.ts:45-46). */
function parsePluginList(body: unknown): readonly PluginEntry[] | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null
  return body.data.map((entry: unknown): PluginEntry => {
    if (!isRecord(entry)) return {id: undefined, status: 'unknown'}
    const status = isRecord(entry.state) ? entry.state.status : undefined
    return {
      id: typeof entry.id === 'string' ? entry.id : undefined,
      status: status === 'active' || status === 'failed' ? status : 'unknown',
    }
  })
}

/** `GET /api/session/active` is `{data: Record<SessionID, {type}>}` (protocol/src/groups/session.ts:220). */
function parseActiveSessions(body: unknown): ReadonlySet<string> | null {
  if (!isRecord(body) || !isRecord(body.data)) return null
  return new Set(Object.keys(body.data))
}

function isInterrupted(body: unknown): boolean {
  return isRecord(body) && body.interrupted === true
}

/** Which expected ids are not active. Matching is by id, never by presence of any entry (P13). */
function classifyExpectedPlugins(
  expected: readonly string[],
  entries: readonly PluginEntry[],
): readonly OpenCodeV2PluginProblem[] {
  const problems: OpenCodeV2PluginProblem[] = []
  for (const id of expected) {
    const matching = entries.filter(entry => entry.id === id)
    if (matching.some(entry => entry.status === 'failed')) problems.push({id, status: 'failed'})
    else if (!matching.some(entry => entry.status === 'active')) problems.push({id, status: 'absent'})
  }
  return problems
}

function pluginGateError(problems: readonly OpenCodeV2PluginProblem[]): OpenCodeV2StartError {
  // Ids and statuses only. A failed plugin's `state.error` holds absolute paths and a stack trace (P13).
  const named = problems.map(problem => `${problem.id} (${problem.status})`).join(', ')
  return startError('plugin-gate', `Required OpenCode plugin(s) not active: ${named}`, {plugins: problems})
}

function startError(
  kind: OpenCodeV2StartErrorKind,
  message: string,
  extra: Partial<OpenCodeV2StartError> = {},
): OpenCodeV2StartError {
  return {kind, message, ...extra}
}

const SANDBOX_ENV_NAME = /^[A-Z_]\w*$/i

/**
 * The first step inside the new mount namespace, before anything is built. It writes the id of its own mount namespace to
 * `$g/ns`, then waits for `$g/go` to hold that same id, which the runner writes only after it has read and validated the
 * id. It gives up after `$n` ticks of 0.1 s with exit 71 having run nothing; exit 70 when it cannot record the id, 72 when
 * it cannot wait. Arguments: readlink, sleep, gate directory, ticks, then the rest of the chain. What the root steps print
 * to stderr is appended to `$g/err`, which the runner reads when the launch fails: this file never holds the agent's output.
 */
const VIEW_GATE_SCRIPT =
  'r=$1; s=$2; g=$3; n=$4; shift 4; ' +
  `id=$("$r" /proc/self/ns/mnt 2>>"$g/${GATE_ERR_FILE}") || exit 70; echo "$id" > "$g/${GATE_NS_FILE}" || exit 70; i=0; ` +
  `while :; do { read -r v < "$g/${GATE_GO_FILE}"; } 2>/dev/null && [ "$v" = "$id" ] && break; ` +
  `i=$((i+1)); [ "$i" -gt "$n" ] && { echo "gate: no go-ahead within its bound" >> "$g/${GATE_ERR_FILE}"; exit 71; }; ` +
  '"$s" 0.1 || exit 72; done; exec "$@"'

/** Runs the builder (stderr to the gate's error file), then (only if it exited 0) replaces the shell with the rest. */
const VIEW_BUILD_SCRIPT = `"$1" "$2" "$3" 2>>"$4/${GATE_ERR_FILE}" && shift 4 && exec "$@"`
/**
 * Moves the old root onto put-old, makes the new root `/`, unmounts the old root lazily, then execs the rest. The error
 * file is opened first, because the gate directory is not reachable once the root has moved, and closed before the exec so
 * the server does not inherit it.
 */
const VIEW_ENTER_SCRIPT = `exec 3>>"$6/${GATE_ERR_FILE}" && "$1" "$2" "$3" 2>&3 && cd / && "$4" -l "$5" 2>&3 && exec 3>&- && shift 6 && exec "$@"`

/**
 * Pure: the argv and environment of a sandboxed launch. Exported for tests that pin the exact command.
 * `baseEnv` is the already-filtered child environment, secrets included. `workingDirectory` is set after entering a
 * view, where the spawn's own working directory is lost.
 */
export function buildSandboxLaunch(
  sandbox: OpenCodeV2SandboxLaunch,
  binaryPath: string,
  serveArgs: readonly string[],
  baseEnv: NodeJS.ProcessEnv,
  workingDirectory = '/',
): {readonly command: string; readonly args: readonly string[]; readonly env: NodeJS.ProcessEnv} {
  const identityEnv: Record<string, string> = {
    HOME: sandbox.account.home,
    USER: sandbox.account.name,
    LOGNAME: sandbox.account.name,
    TMPDIR: sandbox.tmpdir,
    PATH: sandbox.path,
    XDG_DATA_HOME: sandbox.xdg.data,
    XDG_CONFIG_HOME: sandbox.xdg.config,
    XDG_CACHE_HOME: sandbox.xdg.cache,
    XDG_STATE_HOME: sandbox.xdg.state,
    ...sandbox.extraEnv,
  }
  const identityNames = new Set(Object.keys(identityEnv))
  // Everything else the filter let through, by name only. A name that is not a plain identifier is dropped rather
  // than interpolated into the sudo option.
  const preserved = Object.entries(baseEnv)
    .filter(([name, value]) => value !== undefined && SANDBOX_ENV_NAME.test(name) && !identityNames.has(name))
    .map(([name]) => name)
  const env: NodeJS.ProcessEnv = {}
  for (const name of preserved) env[name] = baseEnv[name]
  const {view} = sandbox
  const dropAndRun = [
    sandbox.setprivPath,
    ...buildSetprivDropArgs(sandbox.account),
    '--',
    sandbox.envPath,
    ...(view === undefined ? [] : ['-C', workingDirectory]),
    ...Object.entries(identityEnv).map(([name, value]) => `${name}=${value}`),
    binaryPath,
    ...serveArgs,
  ]
  const chain = view === undefined ? dropAndRun : buildSandboxViewChain(view, dropAndRun)
  return {
    command: sandbox.sudoPath,
    args: ['-n', ...(preserved.length === 0 ? [] : [`--preserve-env=${preserved.join(',')}`]), '--', ...chain],
    env,
  }
}

/**
 * The part of a view launch after `sudo --`: `unshare` makes the private mount namespace, a gate script holds the chain
 * until the runner has captured the namespace id, a second fixed script runs the builder and only then a third fixed script enters the new root, unmounts the old one and runs `command`. `command` is the
 * argv to run inside the view. Exported so the preflight probe runs the same chain as the real launch.
 */
export function buildSandboxViewChain(view: OpenCodeV2SandboxView, command: readonly string[]): readonly string[] {
  return [
    view.unsharePath,
    '--mount',
    '--propagation',
    'private',
    '--',
    view.shPath,
    '-c',
    VIEW_GATE_SCRIPT,
    'sh',
    view.gate.readlinkPath,
    view.gate.sleepPath,
    view.gate.dir,
    String(view.gate.ticks),
    view.shPath,
    '-c',
    VIEW_BUILD_SCRIPT,
    'sh',
    view.nodePath,
    view.builderPath,
    JSON.stringify(view.policy),
    view.gate.dir,
    view.shPath,
    '-c',
    VIEW_ENTER_SCRIPT,
    'sh',
    view.pivotRootPath,
    view.policy.newRoot,
    `${view.policy.newRoot}${view.policy.putOld}`,
    view.umountPath,
    view.policy.putOld,
    view.gate.dir,
    ...command,
  ]
}

/**
 * What the root steps of a view launch wrote to stderr, as one message fragment: the failed stage (read from the whole file,
 * so a long report cannot lose it to the cut), the bounded tail and, after a failed verification, the bounded mount
 * lines the report carries. Empty without a view or without output.
 */
export function rootChainFailure(view: OpenCodeV2SandboxView | undefined): string {
  if (view === undefined) return ''
  try {
    const text = readFileSync(`${view.gate.dir}/${GATE_ERR_FILE}`, 'utf8')
    const tail = rootChainTail(text)
    const {stage} = rootChainReport(text)
    if (tail === '' && stage === null) return ''
    const mounts = rootChainMounts(text)
    return `${stage === null ? '' : `the view could not be built (stage ${stage}); `}${tail}${mounts === '' ? '' : ` [${mounts}]`}`
  } catch {
    return ''
  }
}

export async function startOpenCodeV2Server(
  options: StartOpenCodeV2ServerOptions,
  logger: Logger,
): Promise<Result<OpenCodeV2ServerHandle, OpenCodeV2StartError>> {
  const timeouts: OpenCodeV2Timeouts = {...DEFAULT_OPENCODE_V2_TIMEOUTS, ...options.timeouts}
  const deps: OpenCodeV2Deps = {killGroup: killProcessGroup, probeCliShim: probeOpencodeCliShim, ...options.deps}
  const {signal} = options

  if (options.port !== undefined && !isValidPort(options.port)) {
    return err(startError('invalid-options', 'The OpenCode V2 server port is out of range'))
  }
  // A uid without a gid would keep the caller's group, which is half a privilege drop.
  if ((options.uid === undefined) !== (options.gid === undefined)) {
    return err(startError('invalid-options', 'The OpenCode V2 server uid and gid must be given together'))
  }
  if (options.sandbox !== undefined && options.uid !== undefined) {
    return err(startError('invalid-options', 'The OpenCode V2 server sandbox launch excludes uid and gid'))
  }

  // Per spawn, never reused and never logged. 256 random bits.
  const password = randomBytes(32).toString('base64url')
  const authorization = `Basic ${Buffer.from(`${BASIC_USERNAME}:${password}`).toString('base64')}`
  const scrub = (text: string): string => text.split(password).join(REDACTED)

  try {
    options.maskSecret?.(password)
  } catch (error) {
    return err(
      startError(
        'secret-registration-failed',
        `Could not register the server password for masking: ${scrub(toErrorMessage(error))}`,
      ),
    )
  }

  // The one place a late tracing decision is taken: there is no await between this read and the child starting, so nothing
  // can change in between. Everything it settles is applied below, from this one value.
  const tracing: OpenCodeV2TracingDecision =
    typeof options.tracingHost === 'function' ? options.tracingHost() : {host: options.tracingHost}
  const childConfig = tracing.config ?? options.config

  // Scrubbed first, then the spawn-owned values on top. The password is added after the filter on purpose:
  // `filterAgentEnv` drops anything ending in `_PASSWORD`, so it can only reach the child through here.
  const childEnv: NodeJS.ProcessEnv = {...filterAgentEnv(options.env ?? process.env)}
  delete childEnv.OPENCODE_CONFIG_CONTENT
  if (childConfig !== undefined) childEnv.OPENCODE_CONFIG_CONTENT = JSON.stringify(childConfig)
  childEnv.OPENCODE_PASSWORD = password
  // The launcher's declaration, never the job's: `filterAgentEnv` admits the name by its `OPENCODE_` prefix, so an inherited
  // value would reach the plugin. Assigned for every host, which replaces it.
  childEnv[FRO_BOT_TRACING_LAUNCHER_ENV] = buildTracingLauncherValue(tracing.host)
  // Project config can re-allow what the CI config denies (P4/P6); it is never read.
  childEnv.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
  // A self-update would replace the digest-verified binary mid-run.
  childEnv.OPENCODE_DISABLE_AUTOUPDATE = '1'
  // After the filter, which drops every `GIT_CONFIG_*` the job set: only the launcher's own entries reach git.
  const gitConfig = options.gitConfig ?? []
  if (gitConfig.length > 0) {
    childEnv.GIT_CONFIG_COUNT = String(gitConfig.length)
    for (const [index, entry] of gitConfig.entries()) {
      childEnv[`GIT_CONFIG_KEY_${index}`] = entry.key
      childEnv[`GIT_CONFIG_VALUE_${index}`] = entry.value
    }
  }

  // The agent's shell inherits this PATH. A directory first on it holds an `opencode` that refuses every use of the CLI that
  // would start or look for a server (#2369): the CLI's own autostart would run a second server on this state. The sandbox
  // launch fixes its PATH in the lifecycle, so it brings its own directory; Windows cannot run the shim.
  let cliShim: OpencodeCliShim | undefined
  if (options.sandbox === undefined && process.platform !== 'win32') {
    const made = createOpencodeCliShim({
      binaryPath: options.binaryPath,
      parentDirectory: options.cliShimParentDirectory ?? os.tmpdir(),
    })
    if (!made.success) {
      // No server without the guard: it would be one the agent's CLI can start a rival to.
      const failure = startError('spawn-failed', made.error)
      logger.warning('OpenCode V2 server start failed', {kind: failure.kind})
      return err(failure)
    }
    // The guard must run as whoever runs the server: a `noexec` RUNNER_TEMP, or a directory that identity cannot enter, would
    // put an entry on the PATH that only fails. That is no better than no guard, and it must not fail the run: warn once and
    // leave the PATH as it was.
    const probed = deps.probeCliShim(
      path.join(made.data.directory, OPENCODE_CLI_SHIM_FILE),
      options.uid === undefined || options.gid === undefined ? undefined : {uid: options.uid, gid: options.gid},
    )
    if (probed.success) {
      cliShim = made.data
      childEnv.PATH = prependPathDirectory(cliShim.directory, childEnv.PATH)
    } else {
      made.data.remove()
      logger.warning('The OpenCode CLI guard cannot run here, so the agent PATH is left without it', {
        reason: probed.error,
      })
    }
  }

  const serveArgs = ['serve', '--stdio', '--hostname', LOOPBACK, '--port', String(options.port ?? 0)]
  const launch =
    options.sandbox === undefined
      ? {command: options.binaryPath, args: serveArgs, env: childEnv}
      : buildSandboxLaunch(options.sandbox, options.binaryPath, serveArgs, childEnv, options.directory)

  let child: ChildProcess
  try {
    child = spawn(launch.command, launch.args, {
      cwd: options.directory,
      env: launch.env,
      // A held pipe: with 'ignore' the server exits after about 150 ms (P15). stderr is discarded because the server may
      // echo config content, which can hold provider credentials; only a test that passes `onStderr` may read it.
      stdio: ['pipe', 'pipe', options.onStderr === undefined ? 'ignore' : 'pipe'],
      detached: process.platform !== 'win32',
      ...(options.uid === undefined ? {} : {uid: options.uid}),
      ...(options.gid === undefined ? {} : {gid: options.gid}),
    })
  } catch (error) {
    // Node throws synchronously for a uid or gid the process may not take (EPERM). The password is in the env
    // that was passed, so only the code is reported.
    const code = (error as NodeJS.ErrnoException).code
    const failure = startError(
      'spawn-failed',
      `Failed to spawn the OpenCode V2 binary${code === undefined ? '' : ` (${code})`}`,
    )
    cliShim?.remove()
    logger.warning('OpenCode V2 server start failed', {kind: failure.kind})
    return err(failure)
  }
  const state = trackChild(child)
  // However the server ends (shutdown, a failed start, a crash, a kill) its guard goes with it.
  state.exited.then(
    () => cliShim?.remove(),
    () => undefined,
  )
  // The server closing its end of the pipe at exit raises EPIPE on a late write; there is nothing to do about it.
  child.stdin?.on('error', () => undefined)
  // Opt-in only (`stdio` above): a pipe nobody reads would fill and block the server, so it is read as long as it lives.
  const {onStderr} = options
  if (onStderr !== undefined) {
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      try {
        onStderr(chunk)
      } catch {
        // A throwing hook must not stop the drain.
      }
    })
    child.stderr?.on('error', () => undefined)
  }

  const spawnFailure = new Promise<OpenCodeV2StartError>(resolve => {
    child.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      resolve(
        startError('spawn-failed', `Failed to spawn the OpenCode V2 binary${code === undefined ? '' : ` (${code})`}`),
      )
    })
  })

  if (child.pid === undefined) {
    // A child that never spawned has no pid and no exit event to wait for.
    const failure = await spawnFailure
    // A child that never spawned never exits, so nothing above removes the guard.
    cliShim?.remove()
    logger.warning('OpenCode V2 server start failed', {kind: failure.kind})
    return err(failure)
  }
  const pid = child.pid
  try {
    options.onSpawn?.(pid)
  } catch (error) {
    logger.warning('The spawn observer threw', {error: scrub(toErrorMessage(error))})
  }

  const fail = async (error: OpenCodeV2StartError): Promise<Result<OpenCodeV2ServerHandle, OpenCodeV2StartError>> => {
    const cleanup = (await terminateChild(state, timeouts, deps, logger)).outcome
    logger.warning('OpenCode V2 server start failed', {kind: error.kind, cleanup, exitCode: error.exitCode})
    return err({...error, cleanup})
  }

  const aborted = (): OpenCodeV2StartError =>
    startError('aborted', 'OpenCode V2 server start was cancelled by the caller')

  // --- The listening line ---------------------------------------------------------------------------------
  // Every request carries the password, so where they go comes from one source: the child's stdout. That is a socket this
  // process made for this spawn, whose other end only the launched process tree holds. With a port of the server's choosing,
  // two different addresses before the start completes mean the line cannot be trusted, and the start fails.
  let reportedUrl: string | undefined
  let conflictingReport = false
  let ready = false
  const listening = new Promise<void>(resolve => {
    let buffered = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      // Once nothing more is read from it, this still drains stdout, so a full pipe never blocks the server.
      if (ready || (options.port !== undefined && reportedUrl !== undefined)) return
      buffered += chunk.toString('utf8')
      let newline = buffered.indexOf('\n')
      while (newline >= 0) {
        const line = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        const parsed = parseJson(line)
        if (isRecord(parsed) && typeof parsed.url === 'string') {
          if (reportedUrl === undefined) reportedUrl = parsed.url
          else if (options.port === undefined && parsed.url !== reportedUrl) conflictingReport = true
        }
        newline = buffered.indexOf('\n')
      }
      if (buffered.length > MAX_STDOUT_LINE_BYTES) buffered = ''
      // Resolved after the whole chunk, so a second address written with the first is already known.
      if (reportedUrl !== undefined) resolve()
    })
  })
  const conflictError = (): OpenCodeV2StartError =>
    startError('url-mismatch', 'The OpenCode V2 server reported two different addresses')

  let onAbort: (() => void) | undefined
  const abortPromise = new Promise<'aborted'>(resolve => {
    if (signal === undefined) return
    if (signal.aborted) {
      resolve('aborted')
      return
    }
    onAbort = () => resolve('aborted')
    signal.addEventListener('abort', onAbort, {once: true})
  })

  // A timer that is always cleared, so a successful start leaves nothing pending.
  let listenTimer: NodeJS.Timeout | undefined
  const listenTimeout = new Promise<'timeout'>(resolve => {
    listenTimer = setTimeout(() => resolve('timeout'), timeouts.listenTimeoutMs)
  })
  try {
    const first = await Promise.race([
      listening.then(() => ({tag: 'url' as const})),
      state.exited.then(exit => ({tag: 'exit' as const, exit})),
      spawnFailure.then(error => ({tag: 'spawn-error' as const, error})),
      abortPromise.then(() => ({tag: 'abort' as const})),
      listenTimeout.then(() => ({tag: 'timeout' as const})),
    ])
    if (first.tag === 'spawn-error') return await fail(first.error)
    if (first.tag === 'abort') return await fail(aborted())
    if (first.tag === 'exit') {
      // What the root steps of a view launch wrote to stderr before the drop, from the gate's error file (never the server's).
      const chain = rootChainFailure(options.sandbox?.view)
      const detail = chain === '' ? '' : `; root steps before the server: ${chain}`
      return await fail(
        startError(
          'exited-early',
          `The OpenCode V2 server exited before it was listening (code ${first.exit.code})${detail}`,
          {exitCode: first.exit.code},
        ),
      )
    }
    if (first.tag === 'timeout') {
      return await fail(
        startError(
          'listen-timeout',
          `The OpenCode V2 server printed no listening line within ${timeouts.listenTimeoutMs}ms`,
        ),
      )
    }
  } finally {
    clearTimeout(listenTimer)
    if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
  }

  // The child bound what it was told to. Anything else means the readiness requests below would reach a different server
  // than the one this process spawned.
  if (conflictingReport) return fail(conflictError())
  const baseUrl = reportedUrl
  if (baseUrl === undefined || !isAcceptedUrl(baseUrl, options.port)) {
    const expected = `http://${LOOPBACK}:${options.port ?? '<port>'}`
    return fail(
      startError('url-mismatch', `The OpenCode V2 server reported an unexpected address; expected ${expected}`),
    )
  }
  logger.info('OpenCode V2 server is listening', {url: baseUrl, pid})

  // --- Requests ---------------------------------------------------------------------------------------------
  const locationHeader = encodeURIComponent(options.directory)

  const send = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const headers = new Headers(init.headers)
    headers.set('authorization', authorization)
    headers.set('x-opencode-directory', locationHeader)
    return fetch(`${baseUrl}${path}`, {...init, headers})
  }

  /** One request bounded by `requestTimeoutMs` and by `governing`, when given. */
  const boundedRequest = async (
    path: string,
    init: RequestInit,
    governing: AbortSignal | undefined,
  ): Promise<RequestOutcome> => {
    const timeout = AbortSignal.timeout(timeouts.requestTimeoutMs)
    try {
      const response = await send(path, {
        ...init,
        signal: governing === undefined ? timeout : AbortSignal.any([governing, timeout]),
      })
      const body = parseJson(await response.text())
      return {kind: 'response', status: response.status, body}
    } catch {
      // Refused, reset, timed out or aborted. The caller reads `signal.aborted` and the exit state to tell which.
      return {kind: 'unreachable'}
    }
  }

  /** Startup requests: governed by the caller's signal. */
  const request = async (path: string, init: RequestInit = {}): Promise<RequestOutcome> =>
    boundedRequest(path, init, signal)

  type PollDecision<T> =
    | {readonly kind: 'done'; readonly value: T}
    | {readonly kind: 'fail'; readonly error: OpenCodeV2StartError}
    | {readonly kind: 'retry'; readonly note: string}

  /** Retries `attempt` until it decides, the child dies, the caller aborts or `timeoutMs` passes. */
  const poll = async <T>(
    timeoutMs: number,
    attempt: () => Promise<PollDecision<T>>,
    onTimeout: (lastNote: string) => OpenCodeV2StartError,
  ): Promise<{readonly ok: true; readonly value: T} | {readonly ok: false; readonly error: OpenCodeV2StartError}> => {
    const deadline = Date.now() + timeoutMs
    let lastNote: string
    for (;;) {
      if (signal?.aborted === true) return {ok: false, error: aborted()}
      if (conflictingReport) return {ok: false, error: conflictError()}
      if (state.exit !== null) {
        return {
          ok: false,
          error: startError('exited-early', `The OpenCode V2 server exited during startup (code ${state.exit.code})`, {
            exitCode: state.exit.code,
          }),
        }
      }
      const decision = await attempt()
      if (decision.kind === 'done') return {ok: true, value: decision.value}
      if (decision.kind === 'fail') return {ok: false, error: decision.error}
      lastNote = decision.note
      if (Date.now() >= deadline) return {ok: false, error: onTimeout(lastNote)}
      await sleep(timeouts.pollIntervalMs)
    }
  }

  const unauthorized = (): OpenCodeV2StartError =>
    startError(
      'auth-failed',
      'The OpenCode V2 server rejected the credentials generated for this spawn (HTTP 401); it may not be the server that was just spawned',
    )

  // --- Gate 1: /api/info (the server is up and accepts our credentials) --------------------------------------
  const info = await poll<true>(
    timeouts.infoTimeoutMs,
    async () => {
      const outcome = await request('/api/info')
      if (outcome.kind === 'unreachable') return {kind: 'retry', note: 'unreachable'}
      if (outcome.status === 401) return {kind: 'fail', error: unauthorized()}
      return outcome.status === 200 ? {kind: 'done', value: true} : {kind: 'retry', note: `HTTP ${outcome.status}`}
    },
    note =>
      startError(
        'not-ready',
        `The OpenCode V2 server did not answer /api/info within ${timeouts.infoTimeoutMs}ms (${note})`,
      ),
  )
  if (!info.ok) return fail(info.error)

  // --- Gate 2: /api/agent (plugin activation finished). /api/info answers 200 before this (P10). -------------
  const agents = await poll<true>(
    timeouts.agentReadyTimeoutMs,
    async () => {
      const outcome = await request('/api/agent')
      if (outcome.kind === 'unreachable') return {kind: 'retry', note: 'unreachable'}
      if (outcome.status === 401) return {kind: 'fail', error: unauthorized()}
      return outcome.status === 200 ? {kind: 'done', value: true} : {kind: 'retry', note: `HTTP ${outcome.status}`}
    },
    note =>
      startError(
        'not-ready',
        `OpenCode V2 plugins did not finish activating within ${timeouts.agentReadyTimeoutMs}ms (/api/agent: ${note})`,
      ),
  )
  if (!agents.ok) return fail(agents.error)

  // --- Gate 3: expected plugins are listed active ----------------------------------------------------------
  if (options.expectedPluginIds.length > 0) {
    let lastProblems: readonly OpenCodeV2PluginProblem[] = options.expectedPluginIds.map(id => ({id, status: 'absent'}))
    const gate = await poll<true>(
      timeouts.pluginGateTimeoutMs,
      async () => {
        const outcome = await request('/api/plugin')
        if (outcome.kind === 'unreachable') return {kind: 'retry', note: 'unreachable'}
        if (outcome.status === 401) return {kind: 'fail', error: unauthorized()}
        const entries = outcome.status === 200 ? parsePluginList(outcome.body) : null
        if (entries === null) return {kind: 'retry', note: `HTTP ${outcome.status}`}
        const problems = classifyExpectedPlugins(options.expectedPluginIds, entries)
        lastProblems = problems
        if (problems.length === 0) return {kind: 'done', value: true}
        // A listed failure is final for that plugin: waiting does not turn it active.
        if (problems.some(problem => problem.status === 'failed'))
          return {kind: 'fail', error: pluginGateError(problems)}
        return {kind: 'retry', note: 'expected plugins not active yet'}
      },
      () => pluginGateError(lastProblems),
    )
    if (!gate.ok) return fail(gate.error)
  }

  // --- Shutdown -----------------------------------------------------------------------------------------------
  // Teardown requests never use the caller's signal: after a cancellation it is already aborted, and cleanup
  // is exactly when the server must still be reachable. Each is bounded by `requestTimeoutMs` and by the
  // interrupt-settle bound, a signal created when the interrupt round starts.
  const readActiveSessions = async (cleanup: AbortSignal): Promise<ReadonlySet<string> | null> => {
    const outcome = await boundedRequest('/api/session/active', {}, cleanup)
    return outcome.kind === 'response' && outcome.status === 200 ? parseActiveSessions(outcome.body) : null
  }

  const interruptOwnedSessions = async (ids: readonly string[]): Promise<OpenCodeV2ShutdownResult['interrupts']> => {
    if (ids.length === 0) return {stopped: [], notRunning: [], unconfirmed: []}
    const deadline = Date.now() + timeouts.interruptSettleTimeoutMs
    const cleanup = AbortSignal.timeout(timeouts.interruptSettleTimeoutMs)
    const remaining = new Set(ids)
    const interrupted = new Set<string>()
    const stopped: string[] = []
    const notRunning: string[] = []

    // POST /api/session/:id/interrupt carries reason `user`, which releases the execution claim (P11).
    const interrupt = async (id: string): Promise<void> => {
      const outcome = await boundedRequest(
        `/api/session/${encodeURIComponent(id)}/interrupt`,
        {method: 'POST'},
        cleanup,
      )
      if (outcome.kind === 'response' && outcome.status === 200 && isInterrupted(outcome.body)) interrupted.add(id)
    }

    await Promise.all(ids.map(interrupt))
    for (;;) {
      const active = await readActiveSessions(cleanup)
      if (active !== null) {
        for (const id of [...remaining]) {
          if (active.has(id)) continue
          remaining.delete(id)
          if (interrupted.has(id)) stopped.push(id)
          else notRunning.push(id)
        }
        if (remaining.size === 0) break
      }
      if (Date.now() >= deadline) break
      // Still active: a reply of `interrupted:false` may only mean the turn was not admitted yet (P1), so ask again.
      if (active !== null) await Promise.all([...remaining].map(interrupt))
      await sleep(timeouts.pollIntervalMs)
    }
    return {stopped, notRunning, unconfirmed: [...remaining]}
  }

  const runShutdown = async (ownedSessionIds: readonly string[]): Promise<OpenCodeV2ShutdownResult> => {
    // A dead server cannot be asked anything. Any claim it left is the pre-spawn clear's job.
    const interrupts =
      state.exit === null
        ? await interruptOwnedSessions(ownedSessionIds)
        : {stopped: [], notRunning: [], unconfirmed: [...ownedSessionIds]}
    const exit = await terminateChild(state, timeouts, deps, logger)
    logger.info('OpenCode V2 server shut down', {
      outcome: exit.outcome,
      exitCode: exit.code,
      owned: ownedSessionIds.length,
      stopped: interrupts.stopped.length,
      notRunning: interrupts.notRunning.length,
      unconfirmed: interrupts.unconfirmed.length,
    })
    return {interrupts, exit}
  }

  // A cancellation that landed between the last gate and here has nothing to shut down yet: fail the start.
  if (signal?.aborted === true) return fail(aborted())
  if (conflictingReport) return fail(conflictError())
  // The address is fixed from here and later output is only drained: a stray line with a `url` must not end a working run.
  ready = true

  const ownedSessionIds = new Set<string>()
  let shutdownResult: Promise<OpenCodeV2ShutdownResult> | undefined
  const shutdown = async (shutdownOptions?: OpenCodeV2ShutdownOptions): Promise<OpenCodeV2ShutdownResult> => {
    shutdownResult ??= runShutdown([...new Set([...ownedSessionIds, ...(shutdownOptions?.ownedSessionIds ?? [])])])
    return shutdownResult
  }

  // The caller's signal keeps governing the child for its whole life: an abort runs the same shared shutdown.
  if (signal !== undefined) {
    const onLifetimeAbort = (): void => {
      logger.info('OpenCode V2 server stopping: the caller aborted', {pid})
      shutdown().catch((error: unknown) => {
        logger.error('OpenCode V2 server shutdown after abort failed', {error: scrub(toErrorMessage(error))})
      })
    }
    signal.addEventListener('abort', onLifetimeAbort, {once: true})
    state.exited.then(
      () => signal.removeEventListener('abort', onLifetimeAbort),
      () => undefined,
    )
  }

  return ok({
    url: baseUrl,
    pid,
    directory: options.directory,
    fetch: send,
    authorizationHeader: () => authorization,
    exited: state.exited,
    registerOwnedSession: sessionId => {
      ownedSessionIds.add(sessionId)
    },
    shutdown,
    endStdin: async boundMs => {
      try {
        state.process.stdin?.end()
      } catch {
        // The pipe is already closed; the wait below decides.
      }
      await settlesWithin(state.exited, boundMs)
    },
  })
}

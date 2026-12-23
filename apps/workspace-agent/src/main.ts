/**
 * workspace-agent entry point.
 *
 * Starts the Hono HTTP server on 0.0.0.0:9100.
 * Starts the bearer-token proxy on 0.0.0.0:9200 (sandbox-net reachable).
 * Runs no OpenCode server by itself: the gateway starts and stops one per run through :9100, each bound to its own
 * loopback port and reachable only through the :9200 proxy.
 * Handles SIGTERM gracefully with a 25s drain window.
 *
 * The module top level is a thin entrypoint guard — all startup work lives in
 * the exported `startWorkspaceAgent(deps)` function so the startup wiring is
 * assertable without binding real ports.
 */

import type {AddressInfo} from 'node:net'
import type {ServerType} from '@hono/node-server'
import type {OpencodeProxyHandle, OpencodeProxyV2Options} from './opencode-proxy-v2.js'
import type {OpencodeRunsV2, OpencodeRunsV2Options} from './opencode-server-v2.js'
import type {ReconcileRecoveryJournalsOnStartupDeps} from './recover.js'
import type {ProxyListeningRef, ServerDeps} from './server.js'
import type {JournalReconciliationLogger, ReconcileUpdateJournalsOnStartupDeps} from './update.js'

import process from 'node:process'
import {fileURLToPath} from 'node:url'

import {serve} from '@hono/node-server'

import {asyncCleanupAllAskpassDirs} from './clone.js'
import {readReadyTimeoutMs, readSecret, readUpdateNetworkConfig} from './config.js'
import {readImageOpencodeVersion} from './opencode-generation.js'
import {createOpencodeProxyV2} from './opencode-proxy-v2.js'
import {createOpencodeRunsV2} from './opencode-server-v2.js'
import {reconcileRecoveryJournalsOnStartup} from './recover.js'
import {createApp} from './server.js'
import {reconcileUpdateJournalsOnStartup} from './update.js'

const PORT = 9100
const HOST = '0.0.0.0'
const DRAIN_MS = 25_000
const PROXY_PORT = 9200
const WORKSPACE_REPOS_ROOT = '/workspace/repos'

/**
 * How long to wait for the :9100 listen() bind to settle (listening or 'error') before treating
 * startup as stalled and exiting. A loopback/wildcard TCP bind involves no upstream I/O — it
 * either succeeds or fails (e.g. EADDRINUSE) within a single event-loop tick under normal
 * conditions. 10s is pure margin for a slow tick under cold-start GC pressure, not a realistic
 * wait, and stays comfortably under the :9100 healthcheck's first probe (10s interval — see
 * deploy/compose.yaml) so a stalled bind is caught and the container restarted well within one
 * healthcheck cycle instead of silently hanging forever.
 */
export const SERVER_LISTEN_TIMEOUT_MS = 10_000

/**
 * Hard ceiling on the startup update-journal reconciliation pass (main.ts →
 * `reconcileUpdateJournalsOnStartup`, update.ts), before startup CONTINUES regardless. Every
 * journal's own git calls are already individually bounded (confirmed-termination `runGit`, see
 * that function's own doc comment) — this is a defense-in-depth ceiling for a pathological
 * journal count, not the primary bound. Reconciliation failing to finish in time is logged and
 * non-fatal: any journal left unresolved simply means the next `/update` for that repository
 * refuses `needs-recovery` (the same safe fallback an individually-malformed or in-flight journal
 * already produces) — recovery itself is Unit 5.
 */
export const JOURNAL_RECONCILE_TIMEOUT_MS = 20_000

// ── Injectable dependency types ───────────────────────────────────────────────

/** Serve function signature matching @hono/node-server's `serve`. */
export type ServeFn = (
  options: {
    readonly fetch: (req: Request) => Response | Promise<Response>
    readonly port: number
    readonly hostname: string
  },
  listeningListener?: (info: AddressInfo) => void,
) => ServerType

/** Factory for the OpenCode proxy: bearer and run id in, that run's server and Basic credential out. */
export type CreateOpencodeProxyFn = (options: OpencodeProxyV2Options) => OpencodeProxyHandle

/** Factory for the holder of the per-run OpenCode servers. */
export type CreateOpencodeRunsFn = (options: OpencodeRunsV2Options) => OpencodeRunsV2

/** Secret reader function. */
export type ReadSecretFn = (name: string) => string

/** Startup update-journal reconciliation function. Simplified signature matching `reconcileUpdateJournalsOnStartup`. */
export type ReconcileUpdateJournalsFn = (deps: ReconcileUpdateJournalsOnStartupDeps) => Promise<void>

/** Startup recovery-journal reconciliation function. Simplified signature matching `reconcileRecoveryJournalsOnStartup`. */
export type ReconcileRecoveryJournalsFn = (deps: ReconcileRecoveryJournalsOnStartupDeps) => Promise<void>

/** Hono app factory function. Simplified signature matching `createApp`. */
export type CreateAppFn = (deps: ServerDeps) => ReturnType<typeof createApp>

/**
 * Process-exit function. Typed as `never`-returning (matches `process.exit`) so callers can
 * assume control flow does not continue past a call — TypeScript narrows accordingly.
 */
export type ExitFn = (code: number) => never

/**
 * Injectable dependencies for `startWorkspaceAgent`.
 * All have real defaults so production wiring is unchanged.
 */
export interface WorkspaceAgentDeps {
  /**
   * Environment variable source. Defaults to `process.env`.
   * Injected for testing so env reads are isolated.
   */
  readonly env?: NodeJS.ProcessEnv
  /**
   * Hono node-server `serve` function. Defaults to the real `@hono/node-server` serve.
   * Injected for testing to avoid binding real ports.
   */
  readonly serveFn?: ServeFn
  /**
   * Per-run OpenCode holder. Defaults to the real `createOpencodeRunsV2`.
   * Injected for testing to avoid spawning real processes.
   */
  readonly createOpencodeRunsFn?: CreateOpencodeRunsFn
  /**
   * OpenCode proxy factory. Defaults to the real `createOpencodeProxyV2`.
   * Injected for testing to avoid binding real ports.
   */
  readonly createOpencodeProxyFn?: CreateOpencodeProxyFn
  /**
   * Secret reader. Defaults to the real `readSecret` from config.ts.
   * Injected for testing to avoid reading real secrets.
   */
  readonly readSecretFn?: ReadSecretFn
  /**
   * Process-exit function. Defaults to the real `process.exit`.
   * Injected for testing so a bind failure/timeout doesn't kill the test runner.
   */
  readonly exitFn?: ExitFn
  /**
   * Startup update-journal reconciliation. Defaults to the real `reconcileUpdateJournalsOnStartup`
   * (update.ts). Injected for testing to avoid real git subprocesses / a real journals directory.
   */
  readonly reconcileUpdateJournalsFn?: ReconcileUpdateJournalsFn
  /**
   * Startup recovery-journal reconciliation. Defaults to the real `reconcileRecoveryJournalsOnStartup`
   * (recover.ts). Injected for testing to avoid real git subprocesses / a real journals directory.
   */
  readonly reconcileRecoveryJournalsFn?: ReconcileRecoveryJournalsFn
  /**
   * Hono app factory. Defaults to the real `createApp` (server.ts). Injected for testing so a
   * test can capture exactly the `ServerDeps` startup built — in particular `updateNetworkConfig`,
   * derived once from env — without needing to drive a real HTTP request through the bound app.
   */
  readonly createAppFn?: CreateAppFn
}

/**
 * Start the workspace-agent: Hono server, bearer proxy, then accept OpenCode starts.
 *
 * All startup work that was previously at module top-level lives here so the
 * startup wiring is assertable via injected deps.
 *
 * **Startup order (no OpenCode is ever spawned before the control ports are bound):**
 * 1. Read env (readReadyTimeoutMs, readSecret) — BEFORE any server bind
 * 2. serve() — Hono HTTP server on :9100, AWAITED until actually listening, a bind 'error', or
 *    SERVER_LISTEN_TIMEOUT_MS elapses (whichever comes first) — the latter two exit(1)
 * 3. createOpencodeProxy() + proxy.listen() on :9200 — AWAITED until the bind attempt settles.
 *    A failed bind is FATAL (exitFn(1), same as the :9100 failure below): once OpenCode runs
 *    unprivileged (uid 10001) a control port nobody holds is a port it can take, including the
 *    gateway's bearer token headed for :9200.
 * 4. opencodeRuns.open() — boot checks (fire-and-forget), ONLY once both control ports above are
 *    already bound. A start is refused until it is done, so an OpenCode process (the unprivileged
 *    agent uid) never exists while it could win a race to bind 9100 or 9200 first
 * 5. Wire SIGTERM/SIGINT shutdown handlers
 */
/**
 * Races one reconciliation pass (`work`) against `JOURNAL_RECONCILE_TIMEOUT_MS`, exactly like the
 * inline `Promise.race` this replaces: a slow/hanging pass never blocks startup past the ceiling,
 * a fast pass cancels its own timer (C5a — no spurious "did not finish" log long after startup
 * moved on), and a bug in an INJECTED `work` throwing is caught and logged rather than failing
 * startup (the real reconciliation functions never throw — they catch internally).
 *
 * Used for BOTH recovery and update reconciliation with two SEPARATE calls (two separate
 * deadlines), never one shared deadline across both — see `startWorkspaceAgent`'s own doc comment
 * for why.
 */
async function runBoundedJournalReconciliation(
  work: () => Promise<void>,
  label: 'recovery' | 'update',
  logger: JournalReconciliationLogger,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    work(),
    new Promise<void>(resolve => {
      timer = setTimeout(() => {
        logger.error(
          `workspace-agent: startup ${label}-journal reconciliation did not finish within the deadline — continuing startup regardless`,
          {timeoutMs: JOURNAL_RECONCILE_TIMEOUT_MS},
        )
        resolve()
      }, JOURNAL_RECONCILE_TIMEOUT_MS)
    }),
  ])
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      logger.error(`workspace-agent: startup ${label}-journal reconciliation threw unexpectedly — continuing startup`, {
        message,
      })
    })
    .finally(() => {
      clearTimeout(timer)
    })
}

export async function startWorkspaceAgent(deps: WorkspaceAgentDeps = {}): Promise<void> {
  const {
    env = process.env,
    serveFn = serve,
    createOpencodeRunsFn = createOpencodeRunsV2,
    createOpencodeProxyFn = createOpencodeProxyV2,
    readSecretFn = readSecret,
    exitFn = code => process.exit(code),
    reconcileUpdateJournalsFn = reconcileUpdateJournalsOnStartup,
    reconcileRecoveryJournalsFn = reconcileRecoveryJournalsOnStartup,
    createAppFn = createApp,
  } = deps

  // The run holder writes all status transitions here; /healthz and /readyz read it.
  const opencodeStatus = {status: 'starting' as 'starting' | 'ready' | 'down' | 'degraded'}

  // /readyz requires BOTH opencodeStatus === 'ready' AND proxyListening.listening === true.
  const proxyListeningRef: ProxyListeningRef = {listening: false}

  // Hoisted above every use (including startup journal reconciliation, below, which runs before
  // the :9100 bind) so there is exactly one logger object for the whole process, not one built
  // here and a second one later for OpenCode/the proxy.
  const opencodeLogger: JournalReconciliationLogger = {
    info: (msg: string, meta?: Record<string, unknown>) => console.warn(msg, meta ?? ''),
    warn: (msg: string, meta?: Record<string, unknown>) => console.warn(msg, meta ?? ''),
    error: (msg: string, meta?: Record<string, unknown>) => console.error(msg, meta ?? ''),
  }

  // Read env before any server bind: fail-fast if WORKSPACE_OPENCODE_READY_TIMEOUT_MS is malformed.
  const opencodeReadyTimeoutMs = readReadyTimeoutMs(env)

  // The OpenCode version the image carries, reported on /healthz and /readyz: the gateway admits a run only when it
  // is a V2 version. An image that does not bake a V2 version is fatal: the service spawns stock V2 servers.
  const image = readImageOpencodeVersion(env)
  if (!image.success) {
    console.error('workspace-agent: cannot start — invalid OpenCode image version', {message: image.error})
    return exitFn(1)
  }
  const opencodeVersion = image.data.version

  // Read the control-API bearer once, before any server bind, and reuse it for both the Hono
  // app's auth middleware (every route but /healthz and /readyz) and the 9200 OpenCode proxy
  // below — never read WORKSPACE_OPENCODE_TOKEN a second time.
  let token: string
  try {
    token = readSecretFn('WORKSPACE_OPENCODE_TOKEN')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('workspace-agent: cannot start — missing WORKSPACE_OPENCODE_TOKEN', {message})
    return exitFn(1)
  }

  // Reconcile outstanding journals BEFORE the server binds :9100 and starts accepting requests —
  // the plan's reconciliation table applied once at boot, per repository, under that repository's
  // own mutex. RECOVERY reconciliation runs FIRST, then UPDATE: a repository has at most one
  // journal at a time (update.ts's/recover.ts's journal kind is mutually exclusive per repo), so
  // the two passes never contend for the same journal — but an interrupted recovery (a repository
  // possibly mid-quarantine, with the ORIGINAL checkout renamed away and the fresh one not yet
  // installed) is a strictly more dangerous state to leave unresolved than an interrupted update
  // (which only ever touches refs/HEAD in an already-existing checkout), so it gets first claim on
  // the reconciliation time budget. Each pass gets its OWN separate `JOURNAL_RECONCILE_TIMEOUT_MS`
  // deadline (via `runBoundedJournalReconciliation`), not one shared deadline split between them —
  // a shared deadline would let a slow recovery pass silently starve update reconciliation of any
  // time at all, with no signal that it happened. Two independent ceilings cost, at most, twice the
  // wall-clock time in the worst case (both stalled) — an explicit, bounded, and clearly-logged
  // trade proportional to production's actual startup pattern (few or zero interrupted journals)
  // rather than the one this replaces. Bounded and non-fatal either way: an unfinished or
  // unreconcilable journal is logged and left in place, never blocks startup, and never exits the
  // process — the affected repository's next /update or /recover simply refuses needs-recovery or
  // journal-in-progress, the same safe fallback a per-request reconciliation would produce anyway.
  await runBoundedJournalReconciliation(
    async () => reconcileRecoveryJournalsFn({reposRoot: WORKSPACE_REPOS_ROOT, logger: opencodeLogger}),
    'recovery',
    opencodeLogger,
  )
  await runBoundedJournalReconciliation(
    async () => reconcileUpdateJournalsFn({reposRoot: WORKSPACE_REPOS_ROOT, logger: opencodeLogger}),
    'update',
    opencodeLogger,
  )

  // Egress-proxy / CA-bundle configuration for the /update network half, read ONCE here from the
  // same env vars clone.ts already trusts for proxy (config.ts's `readUpdateNetworkConfig`'s own
  // doc comment has the full rationale) — never read again per-request.
  const updateNetworkConfig = readUpdateNetworkConfig(env)

  // One holder for the whole process: the control API starts and stops servers through it, the proxy asks it where a
  // run's requests go. It spawns nothing until a start.
  const opencodeRuns = createOpencodeRunsFn({
    rootDir: WORKSPACE_REPOS_ROOT,
    logger: opencodeLogger,
    statusRef: opencodeStatus,
    readyTimeoutMs: opencodeReadyTimeoutMs,
  })

  const app = createAppFn({
    opencodeStatus,
    proxyListening: proxyListeningRef,
    auth: {kind: 'bearer', token},
    updateNetworkConfig,
    logger: opencodeLogger,
    opencodeRuns,
    opencodeVersion,
  })

  // Bind :9100 and WAIT for the first of three outcomes before doing anything else that could
  // race an unprivileged process for a port:
  //   1. the listening callback fires — bind succeeded, proceed
  //   2. the underlying server emits 'error' (e.g. EADDRINUSE) — log and exit(1)
  //   3. SERVER_LISTEN_TIMEOUT_MS elapses with neither — log and exit(1)
  // Before this reorder, an unhandled bind error crashed the process and the container
  // restarted. Startup is now sequenced BEFORE OpenCode is spawned, so without an explicit
  // 'error'/timeout path a failed bind would just hang the `await` forever — the process stays
  // alive, never listens, never spawns OpenCode, and compose's healthcheck never passes but also
  // never fails loudly. Racing all three outcomes restores the fail-fast/restart behavior.
  const server = await new Promise<ServerType>((resolve, reject) => {
    let settled = false
    let boundServer: ServerType | undefined
    let timer: ReturnType<typeof setTimeout>

    function finish(outcome: {ok: true; server: ServerType} | {ok: false; error: Error}): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      boundServer?.removeListener('error', onError)
      if (outcome.ok) {
        resolve(outcome.server)
      } else {
        reject(outcome.error)
      }
    }

    function onError(error: unknown): void {
      finish({ok: false, error: error instanceof Error ? error : new Error(String(error))})
    }

    timer = setTimeout(() => {
      finish({
        ok: false,
        error: new Error(`workspace-agent: :9100 did not start listening within ${SERVER_LISTEN_TIMEOUT_MS}ms`),
      })
    }, SERVER_LISTEN_TIMEOUT_MS)

    // Attach the 'error' listener immediately after serveFn returns the underlying server — the
    // OS bind attempt (@hono/node-server's serve() calls net.Server#listen internally) resolves
    // asynchronously via libuv, always after this synchronous call returns, so the listener is in
    // place before a bind failure can fire.
    boundServer = serveFn({fetch: app.fetch, port: PORT, hostname: HOST}, info => {
      console.warn(`workspace-agent listening on ${info.address}:${info.port}`)
      finish({ok: true, server: boundServer as ServerType})
    })
    boundServer.on('error', onError)
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error('workspace-agent: failed to bind :9100', {message})
    return exitFn(1)
  })

  let proxy: OpencodeProxyHandle | undefined
  // Hoisted above the proxy 'close'/'error' handlers (which read it) and the shutdown() closure
  // (which sets it) — it gates whether an unexpected runtime port loss is fatal or an expected
  // part of our own graceful shutdown.
  let shuttingDown = false

  try {
    // Reuses the `token` read once, above, before any server bind — see that comment.
    proxy = createOpencodeProxyFn({
      token,
      logger: opencodeLogger,
      resolveRun: runId => opencodeRuns.target(runId),
    })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('workspace-agent: cannot start proxy', {message})
    // The token is already read above; this only covers createOpencodeProxyFn itself throwing.
    return exitFn(1)
  }

  // Once :9200 has bound successfully, a 'close' or 'error' on the proxy server means the OS has
  // released (or is about to release) the port. If that happens while OpenCode (uid 10001) is
  // already running, the port is free for the unprivileged process to bind and intercept the
  // gateway's bearer token headed for the real proxy — that's the same control-port-takeover risk
  // the startup ordering above exists to prevent, just at runtime instead of at boot. Treat it as
  // fatal: log and exitFn(1) so the container restarts and re-binds :9200 before OpenCode is
  // spawned again. `proxyBindSucceeded` and `shuttingDown` gate this so it fires only for an
  // unexpected runtime loss of the port — not for the initial failed-bind path below (already
  // fatal via its own exitFn(1)) and not for the deliberate close in our own graceful-shutdown
  // path (proxy.close() in cleanupProxy further down).
  let proxyBindSucceeded = false
  proxy.server.on('close', () => {
    proxyListeningRef.listening = false
    if (proxyBindSucceeded && !shuttingDown) {
      console.error('workspace-agent: proxy server closed unexpectedly after startup — exiting to avoid ceding :9200')
      exitFn(1)
    }
  })
  proxy.server.on('error', () => {
    proxyListeningRef.listening = false
    if (proxyBindSucceeded && !shuttingDown) {
      console.error('workspace-agent: proxy server errored unexpectedly after startup — exiting to avoid ceding :9200')
      exitFn(1)
    }
  })

  // AWAIT the :9200 bind attempt to SETTLE (success or failure) before any start is accepted. A
  // failed bind is FATAL, the same as the :9100 failure above — log and exitFn(1) WITHOUT ever
  // opening the run holder. This predates the uid split: it used to leave the process in
  // a "degraded mode" (clone API on :9100 still serving) because a stuck bind was only an
  // availability problem. Now that OpenCode runs unprivileged (uid 10001), an unbound :9200 is a
  // free port the agent can bind itself and receive the gateway's bearer token on — degraded mode
  // would hand the agent the control channel it must never hold.
  await proxy
    .listen(PROXY_PORT, HOST)
    .then(() => {
      proxyListeningRef.listening = true
      proxyBindSucceeded = true
    })
    .catch((error: unknown) => {
      proxyListeningRef.listening = false
      const message = error instanceof Error ? error.message : String(error)
      console.error('workspace-agent: proxy failed to bind :9200 — refusing to spawn OpenCode', {message})
      return exitFn(1)
    })

  // Fire-and-forget: opens the run holder, which writes status transitions to opencodeStatus. Only now — AFTER :9100
  // is confirmed listening and the :9200 bind has settled — so an unprivileged OpenCode process (uid 10001) can never
  // win a race to bind either control port first.
  opencodeRuns.open().catch((error: unknown) => {
    // Unexpected (boot reports a broken config or blob through the status).
    opencodeStatus.status = 'down'
    const message = error instanceof Error ? error.message : String(error)
    console.error('workspace-agent: opencode boot failed unexpectedly', {message})
  })

  function shutdown(signal: string): void {
    if (shuttingDown === true) return
    shuttingDown = true

    console.warn(`workspace-agent: ${signal} received, draining (${DRAIN_MS}ms)`)

    const drainTimer = setTimeout(() => {
      console.error('workspace-agent: drain timeout, forcing exit')
      process.exit(1)
    }, DRAIN_MS)

    // Each server is a detached child in its own process group, so it does not inherit SIGTERM from the parent. This
    // interrupts, stops and reaps every one, so the service waits for it (inside the drain window) before it closes
    // the proxy and exits.
    const opencodeStopped = opencodeRuns.close().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      console.error('workspace-agent: stopping the OpenCode servers failed', {message})
    })

    const cleanupProxy = async (): Promise<void> => {
      if (proxy !== undefined) {
        return proxy.close().catch(() => {
          // Best-effort
        })
      }
      return Promise.resolve()
    }

    asyncCleanupAllAskpassDirs()
      .catch(() => {
        // Best-effort
      })
      .finally(async () => opencodeStopped)
      .finally(() => {
        cleanupProxy()
          .catch(() => {
            // Best-effort
          })
          .finally(() => {
            server.close(err => {
              clearTimeout(drainTimer)
              if (err !== undefined && err !== null) {
                console.error('workspace-agent: shutdown error', err)
                process.exit(1)
              }
              console.warn('workspace-agent: shutdown clean')
              process.exit(0)
            })
          })
      })
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

// ── Entrypoint guard ──────────────────────────────────────────────────────────
// Mirror the repo's fileURLToPath(import.meta.url) === process.argv[1] pattern
// (see deploy/scripts/validate-auth.mjs). When this module is the direct Node
// entrypoint, start the agent with real production dependencies. When imported
// as a library (tests, other modules), do nothing — no ports are bound.
if (fileURLToPath(import.meta.url) === process.argv[1]) {
  startWorkspaceAgent().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    console.error('workspace-agent: startup failed', {message})
    process.exit(1)
  })
}

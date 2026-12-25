import type {CoordinationConfig, ObjectStoreAdapter} from '@fro-bot/runtime'
import type {Client, GatewayIntentBits, Message} from 'discord.js'
import type {Context} from 'hono'
import type {RepoBinding} from './bindings/types.js'
import type {GatewayConfig} from './config.js'
import type {GatewayLogger} from './discord/client.js'
import type {SinkThread} from './discord/streaming.js'
import type {CancelRunDeps} from './execute/cancel.js'
import type {RunTask} from './execute/run.js'
import type {DispatchWorkflow} from './github/dispatch.js'
import type {AnnounceServerConfig, AnnounceServerDeps} from './http/server.js'
import type {CoordinationLogger} from './runtime-effect.js'
import type {CloseableServer} from './shutdown.js'
import type {OperatorAllowlist} from './web/auth/allowlist.js'
import type {DurableSessionStore, SessionRevokedContext} from './web/auth/session.js'
import type {OperatorIngressPolicy} from './web/ingress/policy.js'
import type {IngressRejection, ResolvedClientAddress} from './web/ingress/resolve-client.js'
import type {PushDispatcher} from './web/operator-push/dispatcher.js'
import type {PushHealthStatus} from './web/operator-push/push-health.js'
import type {OperatorPushSubscriptionStore} from './web/operator-push/subscription-store.js'
import type {VapidPublicKeyInfo} from './web/operator-push/vapid.js'
import type {OperatorServerConfig, OperatorServerDeps} from './web/server.js'
import type {WorkspaceClientOptions} from './workspace-api/client.js'
import {Buffer} from 'node:buffer'
import {
  createS3Adapter,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LOCK_TTL_SECONDS,
  DEFAULT_PENDING_STALE_THRESHOLD_MS,
  DEFAULT_STALE_THRESHOLD_MS,
  err,
  redactSensitiveFields,
  toErrorMessage,
} from '@fro-bot/runtime'
import {Effect} from 'effect'
import {composeQuestionHooks, createDiscordQuestionOnRegistered} from './approvals/discord-question-transport.js'
import {createQuestionRegistry} from './approvals/question-registry.js'
import {createApprovalRegistry} from './approvals/registry.js'
import {createRequestGate} from './approvals/request-gate.js'
import {createBindingsStore} from './bindings/store.js'
import {parseApprovalCustomId} from './discord/approvals.js'
import {createCancelNoticeDispatcher} from './discord/cancel-notice.js'
import {createDiscordClient, withLogContext} from './discord/client.js'
import {handleBackupDeleteConfirmOrCancelClick} from './discord/commands/checkout-backup.js'
import {dispatchCommand, getCommandRegistry, registerSlashCommands} from './discord/commands/index.js'
import {handleRecoverConfirmOrCancelClick} from './discord/commands/recover-checkout.js'
import {editInteractionAsync} from './discord/io.js'
import {handleMention, userIsAuthorized} from './discord/mentions.js'
import {handleQuestionInteraction} from './discord/question-interactions.js'
import {parseQuestionCustomId} from './discord/questions.js'
import {handleRecoverEntryButtonClick, parseRecoverEntryCustomId} from './discord/recover-checkout-button.js'
import {abortRegistry} from './execute/abort-registry.js'
import {createInFlightCancels} from './execute/cancel.js'
import {totalRecoveryBudgetMs} from './execute/checkout-recovery.js'
import {createConcurrencyRegistry} from './execute/concurrency.js'
import {isRunQuarantined, listLiveRuns} from './execute/live-run-registry.js'
import {createChannelQueue, DEFAULT_MAX_QUEUE_DEPTH} from './execute/queue.js'
import {recoverStaleRuns} from './execute/recovery.js'
import {createRepoQuiescenceChecker} from './execute/repo-quiescence.js'
import {createRunIndex} from './execute/run-index.js'
import {getInFlightRuns} from './execute/run.js'
import {createStrandedRunPass, createStrandedRunSweep, isRunOwnedByThisProcess} from './execute/stranded-run-sweep.js'
import {getWaitReason, onWaitReasonChange} from './execute/wait-reason-registry.js'
import {createWorkspaceCalls} from './execute/workspace-calls.js'
import {createAppClient} from './github/app-client.js'
import {createWorkflowDispatcher} from './github/dispatch.js'
import {createRateLimiter} from './http/rate-limit.js'
import {createDenylistCache} from './redaction/denylist.js'
import {createAppClientMetadataReader} from './redaction/reader-app-client.js'
import {projectRunStatusWithKey} from './redaction/surface-gate.js'
import {forceReleaseStaleLockEffect} from './runtime-effect.js'
import {DEFAULT_DRAIN_MS, installShutdownHandlers, isShuttingDown, SHUTDOWN_STOP_RUNS_AFTER_MS} from './shutdown.js'
import {emitAudit} from './web/audit.js'
import {buildGitHubOAuthDeps} from './web/auth/github.js'
import {createSessionPersistence, deriveSessionRecordKey} from './web/auth/session-persistence.js'
import {createDurableSessionStore, DURABLE_SESSION_TTL_MS} from './web/auth/session.js'
import {extractRawIngressInput} from './web/ingress/hono-context.js'
import {resolveClient} from './web/ingress/resolve-client.js'
import {createDedupeCache} from './web/operator-push/dedupe-cache.js'
import {createPushDispatcher} from './web/operator-push/dispatcher.js'
import {observePushAdapterHealth} from './web/operator-push/push-health-adapter.js'
import {createPushHealthTracker} from './web/operator-push/push-health.js'
import {createPushSender} from './web/operator-push/push-sender.js'
import {createOperatorPushSubscriptionStore} from './web/operator-push/subscription-store.js'
import {shouldNotify} from './web/operator-push/trigger-policy.js'
import {createWebApprovalOnRegistered} from './web/operator/web-approval.js'
import {createWebQuestionOnRegistered} from './web/operator/web-question.js'
import {createRunObservationManager} from './web/sse/manager.js'
import {createWorkspaceClient} from './workspace-api/client.js'
import {ensureWorkspaceClone} from './workspace-api/ensure-clone.js'

/** One hourly tick scavenges the session map and sweeps stored records: retention is the TTL plus this interval. */
const SESSION_MAINTENANCE_INTERVAL_MS = 60 * 60_000

/** The one clock for the session store, its persistence and the operator server's guard and routes. */
const operatorWebClock = (): number => Date.now()

// ---------------------------------------------------------------------------
// Pure helper — builds the coordination config from the shared S3 adapter and
// gateway config. Extracted to avoid repeating the 5-field literal at every
// call site (self-test, mention handler, stale-run recovery).
// ---------------------------------------------------------------------------

function makeCoordinationConfig(s3Adapter: ObjectStoreAdapter, config: GatewayConfig): CoordinationConfig {
  return {
    storeAdapter: s3Adapter,
    storeConfig: config.objectStore,
    lockTtlSeconds: DEFAULT_LOCK_TTL_SECONDS,
    heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
    staleThresholdMs: DEFAULT_STALE_THRESHOLD_MS,
    pendingStaleThresholdMs: DEFAULT_PENDING_STALE_THRESHOLD_MS,
  }
}

// ---------------------------------------------------------------------------
// Minimal structured logger — pino can replace this in a later unit.
// warn and error use the lint-permitted console channels directly.
// debug and info use console.log with scoped eslint-disable because they are
// informational, not warnings — routing them through console.warn would
// poison log-aggregator severity classification.
// ---------------------------------------------------------------------------

export function makeLogger(level: 'debug' | 'info' | 'warn' | 'error'): GatewayLogger {
  const levels = {debug: 0, info: 1, warn: 2, error: 3} as const
  const minLevel = levels[level]

  return {
    debug: (ctx, msg) => {
      // eslint-disable-next-line no-console
      if (minLevel <= levels.debug) console.log(JSON.stringify({level: 'debug', ...redactSensitiveFields(ctx), msg}))
    },
    info: (ctx, msg) => {
      // eslint-disable-next-line no-console
      if (minLevel <= levels.info) console.log(JSON.stringify({level: 'info', ...redactSensitiveFields(ctx), msg}))
    },
    warn: (ctx, msg) => {
      if (minLevel <= levels.warn) console.warn(JSON.stringify({level: 'warn', ...redactSensitiveFields(ctx), msg}))
    },
    error: (ctx, msg) => {
      if (minLevel <= levels.error) console.error(JSON.stringify({level: 'error', ...redactSensitiveFields(ctx), msg}))
    },
  }
}

// ---------------------------------------------------------------------------
// Composition helper — exported for unit testing only.
// Keeps the wiring between GatewayConfig.privilegedIntents and
// createDiscordClient() explicit and independently verifiable.
// ---------------------------------------------------------------------------

export function makeDiscordClientFromConfig(
  config: {privilegedIntents: readonly GatewayIntentBits[]},
  logger: GatewayLogger,
): ReturnType<typeof createDiscordClient> {
  return createDiscordClient({intents: config.privilegedIntents, logger})
}

// ---------------------------------------------------------------------------
// Operator server inputs helper — exported so the offline diagnostic can share
// the same deps-construction path as production.
// ---------------------------------------------------------------------------

/** Program-scoped instances passed into buildOperatorServerInputs. */
export interface BuildOperatorServerInputs {
  readonly logger: OperatorServerDeps['logger']
  readonly isShuttingDown: () => boolean
  readonly denylistCache: NonNullable<OperatorServerDeps['denylistCache']>
  readonly bindingsStore: {
    readonly getBindingByRepo: NonNullable<OperatorServerDeps['getBindingByRepo']>
    readonly listBindings?: () => Promise<
      {readonly success: true; readonly data: RepoBinding[]} | {readonly success: false; readonly error: Error}
    >
  }
  /**
   * Run-observation manager for the run-stream route.
   * Optional — omit (or pass undefined) to simulate a missing dep in tests,
   * which causes GET /operator/runs/:runId/stream to be absent from app.routes.
   */
  readonly runObservationManager?: NonNullable<OperatorServerDeps['runObservationManager']> | undefined
  /**
   * Run index for runId → {repo, surface} resolution.
   * Required in production. Optional here so the offline diagnostic can pass
   * undefined to simulate a missing dep and verify GET /operator/runs is absent.
   */
  readonly runIndex?: NonNullable<OperatorServerDeps['runIndex']> | undefined
  /**
   * Approval registry for the approval routes.
   * Optional — omit (or pass undefined) to simulate a missing dep in tests,
   * which causes the approval routes to be absent from app.routes.
   */
  readonly approvalRegistry?: NonNullable<OperatorServerDeps['approvalRegistry']>
  /**
   * Question registry for the question routes.
   * Optional — omit (or pass undefined) to simulate a missing dep in tests,
   * which causes the question routes to be absent from app.routes.
   */
  readonly questionRegistry?: NonNullable<OperatorServerDeps['questionRegistry']>
  /**
   * Cancel-run engine dependencies for the cancel route's `cancelRun` orchestrator call.
   * Optional — omit (or pass undefined) to simulate a missing dep in tests,
   * which causes POST /operator/runs/:runId/cancel to be absent from app.routes.
   */
  readonly cancelRunDeps?: NonNullable<OperatorServerDeps['cancelRunDeps']>
  /**
   * Engine dependencies for the launch route's launchWork call.
   * Required for POST /operator/runs to be registered — the route gate checks
   * deps.launchWorkDeps !== undefined. Pass runEngineDeps from the program scope.
   * Optional only for the offline diagnostic which may pass undefined to simulate
   * a missing dep and verify the launch route is absent.
   */
  readonly launchWorkDeps?: NonNullable<OperatorServerDeps['launchWorkDeps']>
  /** Existing transport-neutral workflow dispatcher shared with Discord dispatch. */
  readonly dispatchWorkflow: DispatchWorkflow
  /**
   * Operator push subscription deps — threaded through only when push is
   * enabled AND the object store passed its startup CAS self-test. When
   * absent, the /operator/push/* routes are not registered (fail-closed).
   */
  readonly operatorPush?: {
    readonly store: NonNullable<OperatorServerDeps['operatorPushStore']>
    readonly vapidPublicKeyInfo: VapidPublicKeyInfo
  }
  /**
   * Passive push-health reader, supplied whenever push is configured — including
   * when the startup self-test failed and `operatorPush` is therefore absent.
   * Surfaces on the authenticated session response only.
   */
  readonly operatorPushHealth?: () => PushHealthStatus
  /**
   * Durable session store, already built and loaded by the caller. The helper stays synchronous: the load
   * happens before this call so no request can reach an unloaded store.
   */
  readonly sessionStore: DurableSessionStore
  readonly operatorWebConfig: {
    readonly bindHost: string
    readonly bindPort: number
    readonly publicOrigin: string
    readonly oauthClientId: string
    readonly oauthClientSecret: string
    readonly oauthAllowedReturnPaths: readonly string[]
    readonly oauthStateTtlMs: number
    readonly oauthMaxOutstandingAttemptsPerKey: number
    readonly csrfSecret: string
    readonly allowlist: OperatorAllowlist
    /**
     * Trust-aware client-address resolution policy. Threaded through to the
     * OAuth source-key extractor built below and mirrored onto
     * OperatorServerConfig.ingressPolicy so the OAuth routes, the health
     * route, and the logout route all resolve client identity through the
     * same resolver and the same policy value.
     */
    readonly ingressPolicy: OperatorIngressPolicy
  }
}

/**
 * Build the OperatorServerDeps and OperatorServerConfig objects from
 * program-scoped instances.
 *
 * Constructs operator-local pieces (rate limiter, OAuth deps, resolveClientAddress) internally. The caller passes already-constructed program-scoped
 * instances (denylistCache, bindingsStore, runObservationManager, runIndex,
 * approvalRegistry) in.
 *
 * Production's deps.startOperatorServer(...) call passes the helper's output
 * unchanged — behavior-identical to the previous inline construction.
 *
 * Exported for the offline route-registration diagnostic which calls this helper
 * with realistic-but-offline stubs to assert the route inventory without binding
 * a port.
 */
export function buildOperatorServerInputs(inputs: BuildOperatorServerInputs): {
  readonly deps: OperatorServerDeps
  readonly config: OperatorServerConfig
} {
  const {
    logger,
    isShuttingDown: isShuttingDownFn,
    denylistCache,
    bindingsStore,
    runObservationManager,
    runIndex,
    approvalRegistry,
    questionRegistry,
    cancelRunDeps,
    launchWorkDeps,
    dispatchWorkflow,
    operatorPush,
    operatorPushHealth,
    sessionStore,
    operatorWebConfig,
  } = inputs

  // Build the client-address resolver for OAuth attempt counting (accountingKey)
  // and callback binding (canonical, stored as boundAddress). Resolves through the trusted-proxy-aware ingress
  // policy: the TCP socket address is used directly for an untrusted peer,
  // or the first untrusted address in a trusted proxy's X-Forwarded-For
  // chain. A resolution failure (missing/invalid socket, missing/malformed
  // forwarded chain) is propagated as an IngressRejection — never silently
  // collapsed to a fallback key every failing request would share.
  const resolveClientAddress = (c: Context): Effect.Effect<ResolvedClientAddress, IngressRejection> =>
    resolveClient(extractRawIngressInput(c), operatorWebConfig.ingressPolicy)

  // Build the shared rate limiter for the operator surface.
  // Passed to both buildGitHubOAuthDeps and OperatorServerDeps so OAuth routes
  // participate in the same per-socket budget as the health route.
  const operatorRateLimiter = createRateLimiter({limit: 20, windowMs: 60_000})

  // The durable session store is built and loaded by the caller; the helper only threads it through.
  const sessionDeps = {
    logger,
    auditLogger: logger,
    clock: operatorWebClock,
  }

  // Build production GitHub OAuth deps with real CSPRNG, fetch, and clock.
  // Pass the session store so successful callbacks mint a fresh session.
  // Pass the allowlist so non-allowlisted users are denied before session creation.
  const githubOAuthDeps = buildGitHubOAuthDeps(
    logger,
    logger,
    resolveClientAddress,
    operatorRateLimiter,
    sessionStore,
    sessionDeps,
    operatorWebConfig.allowlist,
  )

  const deps: OperatorServerDeps = {
    logger,
    isShuttingDown: isShuttingDownFn,
    rateLimiter: operatorRateLimiter,
    githubOAuth: githubOAuthDeps,
    sessionStore,
    sessionDeps,
    allowlist: operatorWebConfig.allowlist,
    csrfSecret: operatorWebConfig.csrfSecret,
    auditLogger: logger,
    // Wire the existing program-scoped instances so the run-stream route
    // can reach them without creating second copies.
    denylistCache,
    bindingsLookup: bindingsStore,
    // listBindings is a distinct dep from bindingsLookup: server.ts gates the
    // GET /operator/repos mount on listBindings, so omitting it leaves that
    // route unmounted. bindingsLookup only covers the run-stream route.
    listBindings: bindingsStore.listBindings === undefined ? undefined : bindingsStore.listBindings.bind(bindingsStore),
    // getBindingByRepo: server.ts gates POST /operator/runs on this dep being present.
    // Bound to the store so the method's `this` context is preserved.
    getBindingByRepo: bindingsStore.getBindingByRepo.bind(bindingsStore),
    // launchWorkDeps: server.ts gates POST /operator/runs on this dep being present.
    // Shared with the Discord mention path so both use the same run-state instances.
    launchWorkDeps,
    dispatchWorkflow,
    runObservationManager,
    runIndex,
    approvalRegistry,
    questionRegistry,
    cancelRunDeps,
    // operatorPushStore/operatorPushVapidKeyInfo: server.ts gates the
    // /operator/push/* routes on both being present. Threaded only when the
    // caller passed operatorPush (push enabled + self-test passed upstream).
    operatorPushStore: operatorPush?.store,
    operatorPushVapidKeyInfo: operatorPush?.vapidPublicKeyInfo,
    operatorPushHealth,
  }

  const config: OperatorServerConfig = {
    bindHost: operatorWebConfig.bindHost,
    bindPort: operatorWebConfig.bindPort,
    publicOrigin: operatorWebConfig.publicOrigin,
    ingressPolicy: operatorWebConfig.ingressPolicy,
    githubOAuth: {
      clientId: operatorWebConfig.oauthClientId,
      clientSecret: operatorWebConfig.oauthClientSecret,
      publicOrigin: operatorWebConfig.publicOrigin,
      callbackPath: '/operator/auth/github/callback',
      allowedReturnPaths: operatorWebConfig.oauthAllowedReturnPaths,
      stateTtlMs: operatorWebConfig.oauthStateTtlMs,
      maxOutstandingAttemptsPerKey: operatorWebConfig.oauthMaxOutstandingAttemptsPerKey,
    },
  }

  return {deps, config}
}

/**
 * One session maintenance tick: scavenge the map, then sweep stored records. Skips a store that is not
 * ready, and never rejects.
 */
export async function runSessionMaintenance(sessionStore: DurableSessionStore, logger: GatewayLogger): Promise<void> {
  if (sessionStore.isReady() === false) {
    return
  }
  try {
    sessionStore.scavenge()
    await sessionStore.sweep()
  } catch (error) {
    logger.warn(
      {errorClass: error instanceof Error ? error.name : 'unknown'},
      'operator sessions: maintenance tick failed',
    )
  }
}

// ---------------------------------------------------------------------------
// Injectable deps interface — exported so tests can supply spies.
// ---------------------------------------------------------------------------

export interface GatewayProgramDeps {
  readonly makeClient: (config: GatewayConfig, logger: GatewayLogger) => Client
  readonly setupReadinessFlag: (client: Client, logger: GatewayLogger) => void
  readonly login: (client: Client, token: string) => Promise<void>
  /**
   * Factory for the announce HTTP server.
   * Receives the assembled deps + config so callers can inject fakes in tests.
   * Returns a CloseableServer handle that will be passed to installShutdownHandlers.
   */
  readonly startAnnounceServer: (deps: AnnounceServerDeps, config: AnnounceServerConfig) => CloseableServer
  /**
   * Factory for the operator web HTTP server.
   * Receives the assembled deps + config so callers can inject fakes in tests.
   * Returns a CloseableServer handle that will be passed to installShutdownHandlers.
   * Only called when config.operatorWeb is present.
   * Optional — when absent, the operator server is not started even if config.operatorWeb is set.
   */
  readonly startOperatorServer?: (deps: OperatorServerDeps, config: OperatorServerConfig) => CloseableServer
  /**
   * Provider semantics self-test — validates that the S3-compatible store honors
   * IfNoneMatch/IfMatch conditional write semantics required for safe coordination.
   * Injected so tests can stub it without touching the real S3 adapter.
   */
  readonly runProviderSelfTest: (config: CoordinationConfig, logger: CoordinationLogger) => Promise<void>
}

// ---------------------------------------------------------------------------
// Extracted program factory — exported for unit testing only.
// Accepts injectable deps so tests can assert call ordering without touching
// the network or requiring a real Discord token.
// ---------------------------------------------------------------------------

export function makeGatewayProgram(deps: GatewayProgramDeps, config: GatewayConfig): Effect.Effect<void, Error> {
  return Effect.gen(function* () {
    // b. Create logger
    const logger = makeLogger(config.logLevel)

    // c. Create Discord client
    const client = deps.makeClient(config, logger)

    // c2. Set up readiness flag — clears stale flag, registers clientReady listener.
    //     Must run BEFORE client.login() so the event cannot be missed.
    yield* Effect.sync(() => deps.setupReadinessFlag(client, logger))

    // d. Build command registry with runtime deps
    const addProjectLogger = {
      debug: (msg: string, meta?: Record<string, unknown>) => logger.debug(meta ?? {}, msg),
      info: (msg: string, meta?: Record<string, unknown>) => logger.info(meta ?? {}, msg),
      warn: (msg: string, meta?: Record<string, unknown>) => logger.warn(meta ?? {}, msg),
      error: (msg: string, meta?: Record<string, unknown>) => logger.error(meta ?? {}, msg),
    }

    // Adapt GatewayLogger to the runtime Logger interface (uses 'warning' not 'warn')
    const runtimeLogger = {
      debug: (msg: string, ctx?: Record<string, unknown>) => logger.debug(ctx ?? {}, msg),
      info: (msg: string, ctx?: Record<string, unknown>) => logger.info(ctx ?? {}, msg),
      warning: (msg: string, ctx?: Record<string, unknown>) => logger.warn(ctx ?? {}, msg),
      error: (msg: string, ctx?: Record<string, unknown>) => logger.error(ctx ?? {}, msg),
    }

    const s3Adapter = createS3Adapter(config.objectStore, runtimeLogger)

    // Provider semantics self-test — fail-fast before serving so a provider that doesn't honor
    // IfNoneMatch/IfMatch conditional writes can't silently corrupt the coordination lock.
    const selfTestCoordConfig = makeCoordinationConfig(s3Adapter, config)
    yield* Effect.tryPromise({
      try: async () => deps.runProviderSelfTest(selfTestCoordConfig, runtimeLogger),
      catch: error => (error instanceof Error ? error : new Error(String(error))),
    })

    const concurrencyRegistry = createConcurrencyRegistry(config.maxConcurrentRuns)
    const channelQueue = createChannelQueue<RunTask>(DEFAULT_MAX_QUEUE_DEPTH)
    const bindingsStore = createBindingsStore({
      adapter: s3Adapter,
      storeConfig: config.objectStore,
      identity: config.identity,
    })
    // Server-owned run index: authoritative runId → {repo, surface} resolution.
    // Populated at run creation; used by privileged routes (future SSE/launch) to
    // authorize a run by id without trusting client-supplied owner/repo.
    const runIndex = createRunIndex({
      bindingsStore,
      coordinationConfig: makeCoordinationConfig(s3Adapter, config),
      identity: config.identity,
      logger,
    })
    const appClient = createAppClient({
      appId: config.githubAppId,
      privateKey: config.githubAppPrivateKey,
      installUrl: config.gatewayGitHubAppInstallUrl,
      logger: addProjectLogger,
    })
    const dispatchWorkflow = createWorkflowDispatcher({appClient, logger})
    const workspaceClientOptions: WorkspaceClientOptions = {
      baseUrl: config.workspaceAgentUrl,
      token: config.workspaceOpencodeToken,
    }
    const workspaceClient = createWorkspaceClient(workspaceClientOptions)

    // The workspace calls that need an installation token (`update`, `recover`), with every mint bounded
    // (execute/workspace-calls.ts).
    const workspaceCalls = createWorkspaceCalls({appClient, workspaceClient, logger})

    // One workspace quiescence checker shared by acquisition, maintenance, recovery and operator release: stop the
    // recorded run's server, `unknown` when that cannot be confirmed, `busy` for a run this process still owns.
    const checkRepoQuiescence = createRepoQuiescenceChecker({
      stopServer: workspaceClient.stopOpencode,
      isRunOwned: isRunOwnedByThisProcess,
      logger,
    })

    // Program-scoped request gate: one settlement lifecycle for both request families. The
    // approval and question registries share it, so run teardown, shutdown drain, and the
    // terminal notification each run subscribes to span approvals and questions alike.
    const requestGate = createRequestGate({logger})
    // Program-scoped approval registry — shared between the button handler and shutdown drain.
    const approvalRegistry = createApprovalRegistry({logger, gate: requestGate})
    // Program-scoped question registry — agent questions awaiting an operator's answer.
    const questionRegistry = createQuestionRegistry({logger, gate: requestGate})

    // Run-observation manager: projects run states and fans them to SSE subscribers.
    // It is fed by the run lifecycle hook and holds a latest-status cache per active run.
    // No HTTP route consumes it yet, so nothing subscribes.
    const DENYLIST_TTL_MS = 5 * 60_000 // 5-minute TTL — also used as the background refresh cadence
    const denylistCache = createDenylistCache({
      reader: createAppClientMetadataReader(appClient),
      ttlMs: DENYLIST_TTL_MS,
      graceMs: 30 * 60_000, // 30-minute grace window
      now: () => Date.now(),
      logger,
    })
    const runObservationManager = createRunObservationManager({
      // The manager retains the resolved repository key for refresh-time denylist checks.
      projectBase: async runState =>
        projectRunStatusWithKey(runState, {
          nowMs: Date.now(),
          staleThresholdMs: DEFAULT_STALE_THRESHOLD_MS,
          bindingsLookup: bindingsStore,
          isRepoDenied: denylistCache.isRepoDenied,
        }),
      waiting: {
        hasPendingApproval: scopeId => approvalRegistry.hasPendingForScope(scopeId),
        hasPendingQuestion: scopeId => questionRegistry.hasPendingForScope(scopeId),
      },
      // Why a draining run has not finished (the completion gate's latest declined code), mapped to the wire by the manager.
      readWaitReason: getWaitReason,
      isRepoDenied: denylistCache.isRepoDenied,
      logger,
      setInterval: (cb, ms) => setInterval(cb, ms),
      clearInterval: id => clearInterval(id),
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: id => clearTimeout(id),
      now: () => Date.now(),
    })

    // Shared cancellation engine deps, built once for both transports: the Discord `/fro-bot cancel` command and the
    // operator web cancel route (only constructed when operator web is enabled) receive this same object, so
    // cancellation does not depend on the operator endpoint. The notice sink is the Discord dispatcher either way.
    const cancelRunDeps: CancelRunDeps = {
      coordinationConfig: makeCoordinationConfig(s3Adapter, config),
      identity: config.identity,
      runIndex,
      queue: channelQueue,
      abortRegistry,
      isRunQuarantined,
      approvalRegistry,
      // One in-flight map for the process, so a web and a Discord cancel of the same run share one operation.
      inFlightCancels: createInFlightCancels(),
      postCancelNotice: createCancelNoticeDispatcher(client, logger),
      runObserver: runObservationManager,
    }

    const commandDeps = {
      bindingsStore,
      appClient,
      workspaceClient,
      installUrl: config.gatewayGitHubAppInstallUrl,
      logger: addProjectLogger,
      isShuttingDown,
      queue: channelQueue,
      triggerRoleId: config.triggerRoleId,
      binderAllowlist: config.binderAllowlist,
      gatewayLogger: logger,
      // force-release-lock deps: pre-built coordination config + Effect-wrapped primitive
      // (injected so tests can mock without real S3 calls)
      coordinationConfig: makeCoordinationConfig(s3Adapter, config),
      identity: config.identity,
      checkRepoQuiescence,
      forceReleaseStaleLock: forceReleaseStaleLockEffect,
      dispatchWorkflow,
      denylistCache,
      cancelRunDeps,
      runIndex,
      listLiveRuns,
    }

    if (config.binderAllowlist.size === 0) {
      logger.warn(
        {},
        'GATEWAY_BINDER_ALLOWLIST is empty or unset: /fro-bot add-project is disabled and refuses every user',
      )
    }

    const registry = getCommandRegistry(commandDeps)

    // A request opening or leaving the gate changes what a run is waiting on. The gate spans both
    // request families, so two subscriptions cover approvals and questions on every surface.
    const unsubscribeWaitingRefresh = [
      requestGate.onOpen(event => {
        runObservationManager.refreshScope(event.scopeId)
        // A replacement that moved the request out of another scope emits no terminal event for it.
        if (event.displacedScopeId !== undefined) runObservationManager.refreshScope(event.displacedScopeId)
      }),
      requestGate.onTerminal(event => {
        runObservationManager.refreshScope(event.scopeId)
      }),
      // The gate declining a draining run for a different reason changes its status without any lifecycle event.
      onWaitReasonChange(runId => {
        runObservationManager.refreshRun(runId)
      }),
    ]

    // Prime the denylist cache once at startup so isRepoDenied reads primed state
    // rather than deny-all. A prime failure is logged but must not crash startup —
    // the cache stays fail-closed (deny-all) until a later refresh succeeds.
    yield* Effect.tryPromise({
      try: async () => {
        try {
          await denylistCache.getDenylistState()
        } catch (primeError: unknown) {
          logger.warn(
            {err: String(primeError)},
            'denylist: startup prime failed — cache stays deny-all until next refresh',
          )
        }
      },
      catch: error => (error instanceof Error ? error : new Error(String(error))),
    })

    // Background refresh: keep the denylist warm on the same cadence as the TTL.
    // Errors are logged by the cache internally; the interval catch is a final safety net.
    const denylistRefreshInterval = setInterval(() => {
      denylistCache.getDenylistState().catch((error: unknown) => {
        logger.warn({err: String(error)}, 'denylist: background refresh failed')
      })
    }, DENYLIST_TTL_MS)

    // e. Register slash commands
    yield* Effect.tryPromise({
      try: async () =>
        registerSlashCommands(config.discordToken, config.discordApplicationId, config.discordGuildId, registry),
      catch: error => (error instanceof Error ? error : new Error(String(error))),
    })

    // f. Wire client events
    client.on('interactionCreate', (interaction): void => {
      // ── Button interactions: recover-checkout / checkout-backup flows ─────────────────
      if (interaction.isButton()) {
        if (parseRecoverEntryCustomId(interaction.customId) !== null) {
          // eslint-disable-next-line no-void
          void handleRecoverEntryButtonClick(interaction, commandDeps).catch((error: unknown) => {
            logger.error({err: String(error)}, 'button: unexpected error handling recover-entry interaction')
          })
          return
        }
        if (
          interaction.customId.startsWith('fb-recover-confirm:') ||
          interaction.customId.startsWith('fb-recover-cancel:')
        ) {
          // eslint-disable-next-line no-void
          void handleRecoverConfirmOrCancelClick(interaction, commandDeps).catch((error: unknown) => {
            logger.error({err: String(error)}, 'button: unexpected error handling recover-confirm interaction')
          })
          return
        }
        if (
          interaction.customId.startsWith('fb-backup-delete-confirm:') ||
          interaction.customId.startsWith('fb-backup-delete-cancel:')
        ) {
          // eslint-disable-next-line no-void
          void handleBackupDeleteConfirmOrCancelClick(interaction, commandDeps).catch((error: unknown) => {
            logger.error({err: String(error)}, 'button: unexpected error handling backup-delete interaction')
          })
          return
        }
      }

      // ── Agent-question interactions: option / skip / text buttons, select menu, answer modal ──
      if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
        const questionParsed = parseQuestionCustomId(interaction.customId)
        if (questionParsed !== null) {
          // eslint-disable-next-line no-void
          void handleQuestionInteraction(interaction, questionParsed, {
            questionRegistry,
            isAuthorized: async (guild, userId, authLogger) =>
              userIsAuthorized(guild, userId, config.triggerRoleId, authLogger),
            logger: withLogContext(logger, {interaction: 'question'}),
          }).catch((error: unknown) => {
            logger.error({err: String(error)}, 'interaction: unexpected error handling question interaction')
          })
          return
        }
      }

      // ── Button interactions: approval flow ────────────────────────
      if (interaction.isButton()) {
        const parsed = parseApprovalCustomId(interaction.customId)
        if (parsed === null) return // not our button — ignore

        // eslint-disable-next-line no-void
        void (async () => {
          const buttonLog = withLogContext(logger, {interaction: 'approval-button'})
          try {
            // Defer FIRST — acks the interaction within Discord's 3 s window before
            // any REST calls (guild.members.fetch inside userIsAuthorized can be slow).
            // All subsequent responses must use editReply (not reply) since the
            // interaction is now deferred.
            await interaction.deferReply({ephemeral: true})

            // Auth: reuse the same authorization gate as the mention path.
            const guild = interaction.guild
            if (guild === null) {
              await editInteractionAsync(interaction, {content: 'Not authorized to approve.'}, buttonLog)
              return
            }
            const authorized = await userIsAuthorized(guild, interaction.user.id, config.triggerRoleId, buttonLog)
            if (authorized === false) {
              await editInteractionAsync(interaction, {content: 'Not authorized to approve.'}, buttonLog)
              return
            }

            const decision = parsed.action === 'approve' ? ('once' as const) : ('reject' as const)
            const outcome = await approvalRegistry.handleDecision({
              requestID: parsed.requestID,
              approvalScopeId: interaction.channelId,
              decision,
              actor: {kind: 'discord-user', userId: interaction.user.id},
            })

            const ackContent =
              outcome === 'ok'
                ? decision === 'once'
                  ? 'Approved.'
                  : 'Denied.'
                : outcome === 'channel-mismatch'
                  ? 'This approval belongs to another channel.'
                  : outcome === 'not-found'
                    ? 'This approval is no longer pending.'
                    : outcome === 'already-claimed'
                      ? 'Already decided.'
                      : outcome === 'reject-only'
                        ? 'This request is too long to show in full, so it can only be rejected.'
                        : 'Failed to record decision, try again.'

            await editInteractionAsync(interaction, {content: ackContent}, buttonLog)
          } catch (error: unknown) {
            logger.error({err: String(error)}, 'button: unexpected error handling approval interaction')
            // editInteraction catches internally and returns a Result — never throws.
            await editInteractionAsync(interaction, {content: 'Failed to record decision, try again.'}, buttonLog)
          }
        })()
        return
      }

      if (!interaction.isChatInputCommand()) return
      // isChatInputCommand() narrows to ChatInputCommandInteraction — cast is safe.
      const cmd = interaction
      Effect.runPromise(dispatchCommand(cmd, registry)).catch((error: unknown) => {
        logger.error({err: error, commandName: cmd.commandName}, 'command dispatch failed')
      })
    })

    // ---------------------------------------------------------------------------
    // Engine deps for launchWork — shared between Discord mentions and the web
    // operator launch route so both paths use the same run-state/coordination
    // instances and cannot diverge.
    //
    // botUserId is read lazily via a getter: client.user is set after login, but
    // the operator server starts before login. On the web path botUserId is
    // destructured by executeWorkOnHeldSlot but never consumed — the web path
    // always supplies a promptBuilder that does not use it. On the Discord path
    // the messageCreate handler spreads these deps and overrides botUserId with
    // the concrete client.user.id value.
    // ---------------------------------------------------------------------------
    // Operator push dispatcher — set later (inside the operator-web block) only
    // when config.operatorPush is present and the object store passes its
    // startup CAS self-test. Read via a lazy getter on runEngineDeps below so
    // the single runEngineDeps object (constructed before that block runs) picks
    // up the dispatcher once it exists, while staying undefined (fully inert)
    // for the rest of program startup and for any deployment with push disabled.
    let operatorPushDispatcher: PushDispatcher | undefined

    // Aborted during shutdown, so runs still working stop their servers while there is time to say so.
    const runShutdown = new AbortController()

    const runEngineDeps: import('./execute/run.js').RunMentionDeps = {
      coordinationConfig: makeCoordinationConfig(s3Adapter, config),
      identity: config.identity,
      checkRepoQuiescence,
      concurrency: concurrencyRegistry,
      queue: channelQueue,
      attachUrl: config.workspaceOpencodeUrl,
      attachToken: config.workspaceOpencodeToken,
      runTimeoutMs: config.runTimeoutMs,
      runInactivityTimeoutMs: config.runInactivityTimeoutMs,
      // Lazy getter: client.user is non-null after login. Web-launched runs
      // always supply a promptBuilder so botUserId is never read on that path.
      get botUserId() {
        return client.user?.id ?? ''
      },
      persona: config.persona,
      logger,
      approvalRegistry,
      questionRegistry,
      requestGate,
      // Every run's registered questions are announced on the run's SSE stream (open and settle
      // frames), whichever surface launched it: web operators may answer any run's question.
      createQuestionOnRegistered: ({runId, repo, surface, replySink}) =>
        composeQuestionHooks(
          [
            createWebQuestionOnRegistered({
              observeQuestion: (observedRunId, data) => runObservationManager.observeQuestion(observedRunId, data),
              logger,
            })({questionRegistry, runId, repo}),
            // Discord-launched runs also post the prompt into their thread. Web-launched runs have no
            // Discord thread, so they get no Discord post.
            surface === 'discord'
              ? createDiscordQuestionOnRegistered({
                  questionRegistry,
                  operatorOrigin: config.operatorWeb?.publicOrigin,
                  logger,
                })({replySink, runId})
              : undefined,
          ],
          logger,
        ),
      // A Discord-launched run's approvals are announced on its SSE stream too (open and settle frames), so the
      // dashboard sees what a web run's would. Web-launched runs announce through their own transport instead.
      createApprovalOnRegistered: ({approvalRegistry: registry, runId, repo}) =>
        createWebApprovalOnRegistered({
          observeApproval: (observedRunId, data) => runObservationManager.observeApproval(observedRunId, data),
          logger,
        })({approvalRegistry: registry, runId, repo}),
      approvalMode: config.approvalMode,
      statusMode: config.statusMode,
      // Workspace readiness gate — uses the same :9100 base as the clone endpoint.
      // Placed inside run so it is called after the concurrency gate, not before.
      readyz: async () => workspaceClient.readyz(),
      startOpencode: workspaceClient.startOpencode,
      stopOpencode: workspaceClient.stopOpencode,
      shutdownSignal: runShutdown.signal,
      // Ensure workspace checkout exists. Called after the concurrency gate so
      // same-channel mention storms do not each mint GitHub App tokens before
      // the busy/cap rejection fires. Adapts GatewayLogger (context-first) to
      // the EnsureCloneDeps logger (message-first) inline.
      ensureClone: async (owner: string, repo: string) =>
        ensureWorkspaceClone({
          owner,
          repo,
          appClient,
          workspaceClient,
          logger: {
            info: (msg, meta) => logger.info(meta ?? {}, msg),
            warn: (msg, meta) => logger.warn(meta ?? {}, msg),
            error: (msg, meta) => logger.error(meta ?? {}, msg),
          },
        }),
      // Prepare the checkout via /update under the repo lock (see run.ts). A permanent
      // installation failure maps to 401 (no retry); any other token-mint failure, including a mint
      // that does not answer within its bound, is retryable (execute/update-workspace.ts).
      update: workspaceCalls.update,
      // Automatic recovery of a dirty checkout (see execute/checkout-recovery.ts), run under the same
      // repo lock. Preview mints no token; recover mints one (execute/recovery-workspace.ts).
      previewRecovery: workspaceCalls.previewRecovery,
      recover: workspaceCalls.recover,
      listBackups: async (owner: string, repo: string) => workspaceClient.listBackups(owner, repo),
      recoveryBudgetMs: totalRecoveryBudgetMs(workspaceClientOptions),
      // Shutdown gate: suppress handoff to next queued task once SIGTERM fires.
      // The in-memory queue is lossy by design; dropping pending tasks on graceful
      // shutdown matches that contract and is consistent with the messageCreate
      // guard above that refuses new mentions once isShuttingDown() returns true.
      isShuttingDown,
      // Server-owned run index: populated at run creation for privileged route authz.
      runIndex,
      // Feeds the run-observation manager at each lifecycle transition.
      runObserver: runObservationManager,
      // Lazy getter: operatorPushDispatcher is assigned later, inside the
      // operator-web startup block, only when push is enabled. Undefined here
      // (and for every read before that block runs) keeps push fully inert.
      get operatorPushDispatcher() {
        return operatorPushDispatcher
      },
    }

    // Track in-flight mention run promises so SIGTERM can await them before tearing down.
    const inFlightRuns = new Set<Promise<void>>()

    client.on('messageCreate', (message: Message) => {
      if (message.author.bot) return
      if (client.user === null) return
      if (!message.mentions.has(client.user.id)) return
      // Stop accepting new mentions once shutdown has been requested.
      if (isShuttingDown()) return

      // Reuse the program-scoped engine deps; override botUserId with the
      // concrete value now that client.user is guaranteed non-null.
      const mentionDeps = {
        bindingsStore,
        triggerRoleId: config.triggerRoleId,
        run: {
          ...runEngineDeps,
          botUserId: client.user.id,
        },
        logger,
      }

      const runPromise: Promise<void> = Effect.runPromise(handleMention(message, client.user.id, mentionDeps)).catch(
        (error: unknown) => {
          logger.error({err: error}, 'mention handler failed')
        },
      )
      inFlightRuns.add(runPromise)
      runPromise
        .finally(() => {
          inFlightRuns.delete(runPromise)
        })
        .catch(() => {
          // Errors are already handled in runPromise; finally() cannot throw here.
        })
    })

    // g. Start announce HTTP server (before shutdown handlers so the handle is available).
    //    Announce endpoint is opt-in: only started when both GATEWAY_WEBHOOK_SECRET and
    //    GATEWAY_PRESENCE_CHANNEL_ID are configured. When absent, serverHandle is undefined
    //    and installShutdownHandlers skips server close (server param is already optional).
    let serverHandle: CloseableServer | undefined
    if (config.announce === undefined) {
      logger.info({}, 'announce endpoint disabled — no announce secrets configured')
    } else {
      serverHandle = deps.startAnnounceServer(
        {
          client,
          logger,
          isShuttingDown,
        },
        {
          webhookSecret: config.announce.webhookSecret,
          presenceChannelId: config.announce.presenceChannelId,
          httpPort: config.announce.httpPort,
        },
      )
      logger.info({}, 'announce endpoint enabled — HTTP server started')
    }

    // g2. Start operator web HTTP server (before shutdown handlers so the handle is available).
    //     Operator web endpoint is opt-in: only started when all required operator config
    //     vars are set. Partial config fails closed at loadGatewayConfig() time.
    //     When absent, operatorServerHandle is undefined and shutdown skips it.
    let operatorServerHandle: CloseableServer | undefined
    let sessionMaintenanceInterval: ReturnType<typeof setInterval> | undefined
    // Created after startup recovery; the shutdown drain stops it if it exists.
    let strandedRunSweep: ReturnType<typeof createStrandedRunSweep> | undefined
    if (config.operatorWeb === undefined || deps.startOperatorServer === undefined) {
      logger.info({}, 'operator web endpoint disabled — no operator web config set')
    } else {
      // Operator push — opt-in via config.operatorPush (presence means enabled).
      // Before threading push deps into the operator server, prove the configured
      // object store has real compare-and-swap semantics by running the
      // subscription store's startup self-test. A self-test failure does NOT
      // crash gateway startup — it only disables the push surface (the rest of
      // the operator server still starts) so a misconfigured/incompatible object
      // store can never silently corrupt subscription ownership transfers.
      // Passive push-health tracker, created before the startup gate so a
      // self-test failure or throw is reportable. Monotonic clock: staleness
      // must not follow wall-clock steps.
      const pushHealth = createPushHealthTracker({clock: () => performance.now()})
      let operatorPush:
        | {
            readonly store: OperatorPushSubscriptionStore
            readonly vapidPublicKeyInfo: VapidPublicKeyInfo
          }
        | undefined
      if (config.operatorPush === undefined) {
        emitAudit({kind: 'push.disabled', correlationId: 'startup', reason: 'config_absent'}, logger)
      } else {
        const pushStore = createOperatorPushSubscriptionStore({
          adapter: observePushAdapterHealth(s3Adapter, pushHealth),
          logger,
          // Ticket taken where a record's CAS processing ends exhausted; reported against that ticket.
          captureCasExhaustion: pushHealth.captureWriteFailure,
        })
        // Taken before the self-test so the self-test's own observations (e.g. a denied cleanup delete) supersede it.
        const startupTicket = pushHealth.nextSequence()
        // Effect.tryPromise (not Effect.promise) so a throwing adapter — not
        // just a Result-typed failure — is caught here and degrades to
        // "push disabled" rather than becoming an unrecoverable defect that
        // crashes the whole gateway (Discord + operator web + announce)
        // at startup.
        const selfTest = yield* Effect.tryPromise({
          try: async () => pushStore.selfTestCas(),
          catch: error => (error instanceof Error ? error : new Error(String(error))),
        }).pipe(Effect.catchAll(error => Effect.succeed(err(error))))
        if (selfTest.success === true) {
          pushHealth.recordStartup('ok', startupTicket)
          operatorPush = {store: pushStore, vapidPublicKeyInfo: config.operatorPush.vapidPublicKeyInfo}

          // Construct the push sender + broadcast dispatcher now that the store
          // has passed its CAS self-test. Assigning the module-scoped
          // operatorPushDispatcher makes runEngineDeps.operatorPushDispatcher
          // (a lazy getter) start returning a live dispatcher for every run
          // launched from here on — Discord mentions and the web launch route
          // alike, since both share runEngineDeps.
          const pushSender = createPushSender({logger})
          operatorPushDispatcher = createPushDispatcher({
            store: pushStore,
            sender: pushSender,
            dedupeCache: createDedupeCache({windowMs: config.operatorPush.dedupeWindowMs, clock: () => Date.now()}),
            triggerPolicy: {shouldNotify},
            vapidConfig: {
              subject: config.operatorPush.current.subject,
              publicKey: config.operatorPush.current.publicKey,
              privateKey: config.operatorPush.current.privateKey,
              keyVersion: config.operatorPush.current.keyVersion,
              ...(config.operatorPush.previous === undefined
                ? {}
                : {previousKeyVersion: config.operatorPush.previous.keyVersion}),
            },
            logger,
            auditLogger: logger,
            pushHealth,
          })
        } else {
          pushHealth.recordStartup('failed', startupTicket)
          logger.warn({err: selfTest.error.message}, 'operator push disabled — object store failed CAS self-test')
          emitAudit({kind: 'push.disabled', correlationId: 'startup', reason: 'self_test_failed'}, logger)
        }
      }

      // Durable operator sessions. The store sits on the shared adapter (keys are raw, not prefixed) and
      // signs records with a key derived from the CSRF secret. The revoke hook is defined only when push is
      // enabled (operatorPush is present iff its self-test passed above), and the same hook replays at
      // load for revokes whose deactivation failed.
      //
      // Deactivation is keyed by the operator's GitHub user id, not the session — logging out of ONE
      // browser session deactivates that operator's push subscriptions across ALL their devices. This is
      // intentional for a shared operator console: subscriptions are identity-scoped, not session-scoped,
      // and re-subscribing from a still-active session restores push. Fail-soft: the hook never throws.
      const pushStoreForRevoke = operatorPush?.store
      const sessionStore = createDurableSessionStore({
        persistence: createSessionPersistence({
          adapter: s3Adapter,
          logger,
          clock: operatorWebClock,
          macKey: deriveSessionRecordKey(Buffer.from(config.operatorWeb.csrfSecret, 'base64url')),
          absoluteTtlMs: DURABLE_SESSION_TTL_MS,
        }),
        clock: operatorWebClock,
        logger,
        auditLogger: logger,
        allowlist: config.operatorWeb.allowlist,
        ...(pushStoreForRevoke === undefined
          ? {}
          : {
              onSessionRevoked: (githubUserId: number, context?: SessionRevokedContext) => {
                pushStoreForRevoke
                  .deactivateForOperator({
                    operatorId: String(githubUserId),
                    ...(context === undefined ? {} : {updatedBefore: context.replayFenceMs}),
                  })
                  .then(result => {
                    if (result.success === true && result.data.skipped > 0) {
                      logger.warn(
                        {skipped: result.data.skipped},
                        'operator push: session-revoke deactivation left some subscriptions active (CAS exhausted)',
                      )
                    } else if (result.success === false) {
                      logger.warn({err: result.error.message}, 'operator push: session-revoke deactivation failed')
                    }
                    // Emit one coarse audit event per revoke when a real
                    // deactivation happened — not one per record.
                    if (result.success === true && result.data.updated > 0) {
                      emitAudit(
                        {
                          kind: 'push.subscription.deactivated',
                          correlationId: `push-session-revoke:${githubUserId}`,
                          githubUserId,
                          reason: 'session_revoked',
                        },
                        logger,
                      )
                    }
                  })
                  .catch(() => {
                    // Fail-soft: a throw here (e.g. logger itself throwing)
                    // must never surface as an unhandled rejection.
                  })
              },
            }),
      })

      // Load every stored session BEFORE the server is built, so no request can reach an unloaded store.
      // A failed self-test or load never aborts startup: the store stays not ready, login returns 503, and
      // only a restart recovers — there is no retry timer. load() itself logs and audits a returned
      // failure; this catch covers a throw.
      yield* Effect.tryPromise({
        try: async () => sessionStore.load(),
        catch: error => (error instanceof Error ? error : new Error(String(error))),
      }).pipe(
        Effect.catchAll(error =>
          Effect.sync(() => {
            logger.error(
              {errorClass: error.name},
              'session restore threw; the session store is not ready until restart',
            )
            emitAudit(
              {
                kind: 'auth.session.restore',
                correlationId: 'session-restore',
                outcome: 'failed',
                phase: 'load',
                errorClass: 'threw',
              },
              logger,
            )
          }),
        ),
      )

      // One unref'd hourly tick: scavenge the map, then sweep stored records past retention. A not-ready
      // store is left alone, and a failing tick is logged and never fatal.
      sessionMaintenanceInterval = setInterval(() => {
        runSessionMaintenance(sessionStore, logger).catch(() => {
          // runSessionMaintenance handles its own errors; this keeps the timer from ever raising.
        })
      }, SESSION_MAINTENANCE_INTERVAL_MS)
      sessionMaintenanceInterval.unref()

      // Build the operator server deps and config via the shared helper.
      // The helper constructs operator-local pieces (rate limiter, session store,
      // OAuth deps, resolveClientAddress) and wires the program-scoped instances.
      // Using the helper here ensures production and the offline diagnostic share
      // the same wiring path — a future edit that drops a dep from the helper
      // will be caught by the diagnostic before it reaches production.
      const operatorInputs = buildOperatorServerInputs({
        logger,
        isShuttingDown,
        denylistCache,
        bindingsStore,
        runObservationManager,
        runIndex,
        approvalRegistry,
        questionRegistry,
        cancelRunDeps,
        launchWorkDeps: runEngineDeps,
        dispatchWorkflow,
        operatorPush,
        operatorPushHealth: pushHealth.getStatus,
        sessionStore,
        operatorWebConfig: config.operatorWeb,
      })

      operatorServerHandle = deps.startOperatorServer(operatorInputs.deps, operatorInputs.config)
      logger.info(
        {bindHost: config.operatorWeb.bindHost, bindPort: config.operatorWeb.bindPort},
        'operator web endpoint enabled — HTTP server started',
      )
    }

    // h. Install shutdown handlers — drain pending approvals fail-closed then await in-flight runs.
    //    Build a composite server handle that closes both the announce and operator servers
    //    (if present) so installShutdownHandlers only needs to call close() once.
    const compositeServerHandle: CloseableServer | undefined =
      serverHandle === undefined && operatorServerHandle === undefined
        ? undefined
        : {
            close(cb?: (err?: Error) => void): void {
              const handles = [serverHandle, operatorServerHandle].filter((h): h is CloseableServer => h !== undefined)
              if (handles.length === 0) {
                cb?.()
                return
              }
              let remaining = handles.length
              let firstError: Error | undefined
              for (const h of handles) {
                h.close(err => {
                  if (err !== undefined && err !== null && firstError === undefined) {
                    firstError = err
                  }
                  remaining -= 1
                  if (remaining === 0) {
                    cb?.(firstError)
                  }
                })
              }
            },
          }

    installShutdownHandlers(client, logger, undefined, compositeServerHandle, async () => {
      // Stop the denylist background refresh — no new refreshes after shutdown starts.
      clearInterval(denylistRefreshInterval)
      if (sessionMaintenanceInterval !== undefined) {
        clearInterval(sessionMaintenanceInterval)
      }
      strandedRunSweep?.stop()

      // Stop refreshing status from gate events, then shut down the run-observation manager —
      // closes all SSE subscriptions and clears timers.
      for (const unsubscribe of unsubscribeWaitingRefresh) unsubscribe()
      runObservationManager.shutdown()

      // Dispose pending approvals and questions before draining runs — ensures pending
      // permissions and agent questions fail-close so in-flight runs don't hang waiting for a
      // button or an answer that will never come. Shutdown has no per-run coordinator to ask, so
      // it uses the gate's explicit cross-family dispose; each registry's own disposeAll tears
      // down only its family.
      //
      // NOTE: this is best-effort early fail-close, NOT a hard barrier. A run still draining SSE
      // could register a late approval or question after this clears the map; that late entry is
      // fail-closed only by the run's own coordinator.dispose() / questionCoordinator.dispose()
      // in its finally block, the authoritative backstop for entries registered after this drain.
      await requestGate.disposeAllAcrossFamilies('gateway shutdown')

      // Drain in-flight runs with a bounded timeout so a hung S3/network call
      // (e.g. in acquireLock/ensureClone/readyz) cannot stall shutdown forever.
      // The recovery sweep (recoverStaleRuns) is the backstop for any run that
      // does not complete before the deadline.
      const drainDeadline = new Promise<void>(resolve => {
        setTimeout(() => {
          const discordCount = inFlightRuns.size
          const runCount = getInFlightRuns().size
          if (discordCount + runCount > 0) {
            // A mention run is in both sets, so the two counts are reported apart.
            logger.warn({discordCount, runCount}, 'shutdown drain timed out with runs still in flight')
          }
          resolve()
        }, DEFAULT_DRAIN_MS)
      })

      // Drain the Discord mention handlers (this program-scoped set) and every started run, queued hand-offs included
      // (run.ts's module-scoped in-flight set).
      // Both sets are drained concurrently; the deadline races both. A run that has not finished by
      // SHUTDOWN_STOP_RUNS_AFTER_MS is aborted: it stops its server, says so and releases its lock.
      const stopRuns = setTimeout(() => runShutdown.abort(), SHUTDOWN_STOP_RUNS_AFTER_MS)
      await Promise.race([Promise.all([...inFlightRuns, ...getInFlightRuns()]), drainDeadline])
      clearTimeout(stopRuns)
    })

    // i. Login
    yield* Effect.tryPromise({
      try: async () => deps.login(client, config.discordToken),
      catch: error => (error instanceof Error ? error : new Error(String(error))),
    })

    // j. Stale-run recovery — transition any runs left EXECUTING by a prior crash.
    //    Called after login so the Discord client is available for best-effort thread notes.
    //    Errors are logged internally; the startup sequence continues regardless.
    const recoverDeps = {
      coordinationConfig: makeCoordinationConfig(s3Adapter, config),
      identity: config.identity,
      bindingsStore,
      checkRepoQuiescence,
      resolveThread: async (threadId: string): Promise<SinkThread | null> => {
        try {
          const channel = await client.channels.fetch(threadId)
          if (channel === null) return null
          if (!('send' in channel)) return null
          return channel
        } catch {
          return null
        }
      },
      logger,
    }
    yield* Effect.tryPromise({
      try: async () => recoverStaleRuns(recoverDeps),
      catch: error => (error instanceof Error ? error : new Error(String(error))),
    })

    // j2. Periodic stranded-run sweep — repairs an EXECUTING record whose terminal write failed (or whose run died)
    //     without waiting for the next boot. Owned runs (in the abort registry, or an in-flight maintenance run) are
    //     skipped; locks are never touched. Started after startup recovery, so its first tick is one interval later.
    strandedRunSweep = createStrandedRunSweep({
      pass: createStrandedRunPass({
        recoverDeps,
        isOwned: isRunOwnedByThisProcess,
        // A swept run has no run-core to tell the observation manager it ended, so its SSE subscribers would wait
        // out their max duration; the swept state is the terminal frame.
        observeTerminal: state => {
          runObservationManager.observe(state).catch((error: unknown) => {
            logger.warn({err: toErrorMessage(error)}, 'stranded-run sweep: runObserver.observe failed')
          })
        },
      }),
      logger,
    })
    strandedRunSweep.start()

    // k. Log startup
    logger.info({applicationId: config.discordApplicationId}, 'gateway started')
  })
}

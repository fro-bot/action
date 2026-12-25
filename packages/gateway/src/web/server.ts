/**
 * Hono HTTP server for the operator web surface.
 *
 * createOperatorServer builds a Hono app, wires the operator routes, and
 * returns the @hono/node-server handle so the caller (program.ts) can close
 * it during graceful shutdown.
 *
 * Current posture:
 *   - Listener binds to the configured gateway-net host/port only.
 *     Never 0.0.0.0, loopback, or sandbox-net for production config.
 *   - TLS is terminated by the infra reverse proxy at GATEWAY_OPERATOR_PUBLIC_ORIGIN.
 *     The operator listener receives plain HTTP over gateway-net.
 *   - Client address and forwarded-host/proto trust are both decided by the configured
 *     OperatorIngressPolicy (config.ingressPolicy): only a configured trusted-proxy peer
 *     may supply X-Forwarded-For/-Host/-Proto at all, and a trusted peer's X-Forwarded-Host/-Proto
 *     must match publicOrigin exactly. Requests failing either check are rejected 400.
 *   - Unauthenticated rate limiting (socket- or trusted-proxy-resolved-key) and body-size
 *     limits are applied. The health route uses an independent rate-limit budget from the
 *     OAuth/logout routes so health polling cannot starve sign-in.
 *   - All responses pass through safe-response helpers (coarse, no-oracle).
 *   - GitHub OAuth start and callback routes are registered as public (unauthenticated).
 *     The callback route must remain compatible with future Fetch Metadata middleware
 *     because GitHub redirects cross-site after authorization.
 *
 * Mirror of packages/gateway/src/http/server.ts for the serve()/handle pattern.
 */

import type {ServerType} from '@hono/node-server'
import type {Context, Env} from 'hono'
import type {QuestionRegistry} from '../approvals/question-registry.js'
import type {ApprovalRegistry} from '../approvals/registry.js'
import type {RepoBinding} from '../bindings/types.js'
import type {CancelRunDeps} from '../execute/cancel.js'
import type {RunIndex} from '../execute/run-index.js'
import type {RunMentionDeps} from '../execute/run.js'
import type {DispatchWorkflow} from '../github/dispatch.js'
import type {RateLimiter} from '../http/rate-limit.js'
import type {DenylistCache} from '../redaction/denylist.js'
import type {BindingsLookup} from '../redaction/surface-gate.js'
import type {AuditLogger} from './audit.js'
import type {OperatorAllowlist} from './auth/allowlist.js'
import type {GitHubOAuthConfig, GitHubOAuthDeps} from './auth/github.js'
import type {DurableSessionStore, SessionDeps} from './auth/session.js'
import type {OperatorIngressPolicy} from './ingress/policy.js'
import type {PushHealthStatus} from './operator-push/push-health.js'
import type {OperatorPushSubscriptionStore} from './operator-push/subscription-store.js'
import type {VapidPublicKeyInfo} from './operator-push/vapid.js'
import type {IdempotencyGuard} from './operator/idempotency.js'
import type {RunObservationManager} from './sse/manager.js'
import {serve} from '@hono/node-server'
import {Effect} from 'effect'
import {Hono} from 'hono'
import {bodyLimit} from 'hono/body-limit'
import {createRateLimiter} from '../http/rate-limit.js'
import {OPERATOR_CONTRACT_VERSION} from '../operator-contract/index.js'
import {buildCsrfRoute} from './auth/csrf-route.js'
import {applyBrowserGuard} from './auth/csrf.js'
import {buildGitHubOAuthRoutes} from './auth/github.js'
import {buildSessionInfoRoute} from './auth/session-info-route.js'
import {buildLogoutRoutes} from './auth/session.js'
import {canonicalAddressToString, parseCanonicalAddress} from './ingress/canonical-address.js'
import {extractRawIngressInput, respondForIngressRejection} from './ingress/hono-context.js'
import {resolveClient} from './ingress/resolve-client.js'
import {matchesTrustedProxyAddress} from './ingress/trusted-proxy-address.js'
import {buildSubscriptionRoutes} from './operator-push/subscription-route.js'
import {buildVapidPublicKeyRoute} from './operator-push/vapid-public-key-route.js'
import {assertAllPrivilegedRoutesWrapped, registerPublicRoute, setOperatorRouteGuard} from './operator-route.js'
import {buildCancelRoute} from './operator/cancel-route.js'
import {buildDecisionRoute} from './operator/decision-route.js'
import {buildDispatchRoute} from './operator/dispatch-route.js'
import {createIdempotencyGuard} from './operator/idempotency.js'
import {buildLaunchRoute} from './operator/launch-route.js'
import {buildPendingApprovalsRoute} from './operator/pending-approvals-route.js'
import {buildPendingQuestionsRoute} from './operator/pending-questions-route.js'
import {buildQuestionDecisionRoute} from './operator/question-decision-route.js'
import {buildReposRoute} from './operator/repos-route.js'
import {buildRunsRoute} from './operator/runs-route.js'
import {
  badRequestResponse,
  notFoundResponse,
  payloadTooLargeResponse,
  rateLimitedResponse,
  unavailableResponse,
} from './safe-response.js'
import {buildRunStreamRoute} from './sse/run-stream-route.js'

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Maximum body size for unauthenticated operator requests.
 * 64 KB is generous for any pre-auth request (OAuth start, session check).
 * Route-specific limits for authenticated routes are added per-route.
 */
export const OPERATOR_MAX_BODY_BYTES = 64 * 1024

/**
 * Default unauthenticated burst limit: 20 requests per minute per socket.
 * Matches the abuse-control table (Tier: Unauthenticated burst).
 */
const DEFAULT_UNAUTH_LIMIT = 20
const DEFAULT_UNAUTH_WINDOW_MS = 60_000

/**
 * Default health-route burst limit: independent of the OAuth/logout budget
 * (see healthRateLimiter). Generous relative to the unauthenticated default
 * so ordinary infra health polling (e.g. several LB nodes at a few requests
 * per minute each) never gets throttled, while still bounding abuse.
 */
const DEFAULT_HEALTH_LIMIT = 60
const DEFAULT_HEALTH_WINDOW_MS = 60_000

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface OperatorLogger {
  readonly debug: (ctx: Record<string, unknown>, msg: string) => void
  readonly info: (ctx: Record<string, unknown>, msg: string) => void
  readonly warn: (ctx: Record<string, unknown>, msg: string) => void
  readonly error: (ctx: Record<string, unknown>, msg: string) => void
}

export interface OperatorServerDeps {
  readonly logger: OperatorLogger
  /**
   * Returns true when the gateway is draining (SIGTERM/SIGINT received).
   * Injected so the route can return 503 without importing shutdown.ts directly.
   * Defaults to () => false if omitted (useful in tests that don't care about drain).
   */
  readonly isShuttingDown?: () => boolean
  /**
   * Optional injectable rate limiter for unauthenticated accounting-keyed limits.
   * Shared by the OAuth start/callback routes and the logout route — NOT by
   * the health route, which uses its own independent instance (see
   * healthRateLimiter below) so health polling cannot starve sign-in.
   * Uses the shared RateLimiter from http/rate-limit.ts with operator defaults
   * (20 req/min) when absent.
   */
  readonly rateLimiter?: RateLimiter
  /**
   * Optional injectable rate limiter for the unauthenticated health route.
   * Deliberately a SEPARATE instance from `rateLimiter` — not merely a
   * prefixed key into the shared limiter, because http/rate-limit.ts bounds
   * the number of distinct keys per instance; sharing one map lets a burst of
   * distinct health-probe keys crowd out OAuth/logout key capacity (and vice
   * versa). Defaults to a fresh instance with its own request/map capacity
   * when absent.
   */
  readonly healthRateLimiter?: RateLimiter
  /** Injectable clock for testability. */
  readonly clock?: () => number
  /**
   * Optional GitHub OAuth dependencies for the auth routes.
   * When present, the GitHub OAuth start and callback routes are registered.
   * When absent, the auth routes are not registered (opt-in).
   */
  readonly githubOAuth?: GitHubOAuthDeps
  /**
   * Optional durable session store. Built and loaded by program.ts before the server starts: the browser
   * guard and every route read sessions from its in-memory map, and the OAuth callback and logout write
   * through it. When present (alongside sessionDeps), POST /operator/auth/logout is registered.
   */
  readonly sessionStore?: DurableSessionStore
  /**
   * Session deps (logger, auditLogger, clock) for the logout route.
   * Required when sessionStore is present; ignored otherwise.
   */
  readonly sessionDeps?: SessionDeps
  /**
   * Optional operator allowlist for the browser guard.
   * When present (alongside csrfSecret and auditLogger), the browser guard is applied
   * to authenticated operator routes and the CSRF endpoint is registered.
   */
  readonly allowlist?: OperatorAllowlist
  /**
   * CSRF token signing key (HMAC-SHA256), base64url-encoded with no padding/newlines.
   * Required when allowlist is present; ignored otherwise.
   * Must decode to at least 32 bytes (256 bits) of CSPRNG entropy.
   */
  readonly csrfSecret?: string
  /**
   * Audit logger for security events.
   * Required when allowlist is present; ignored otherwise.
   */
  readonly auditLogger?: AuditLogger
  /**
   * Denylist cache for the run-stream route's pre-subscribe redaction check.
   * Consumed by the run-stream route to verify a repo is not denied before
   * opening the SSE stream. Optional — omit in tests that don't exercise streaming.
   */
  readonly denylistCache?: DenylistCache
  /**
   * Bindings lookup for the run-stream route's repo-key resolution.
   * Used to resolve a run's entity_ref to its binding deny keys before
   * the pre-subscribe redaction check. Optional — omit in tests that don't exercise streaming.
   */
  readonly bindingsLookup?: BindingsLookup
  /**
   * Run-observation manager for the run-stream route's SSE subscription.
   * Provides subscribe/unsubscribe for per-connection streaming; the route
   * calls subscribe() after all gates pass and unsubscribe() on every exit path.
   * Optional — omit in tests that don't exercise streaming.
   */
  readonly runObservationManager?: RunObservationManager
  /**
   * Server-owned run index for runId → {repo, surface} resolution.
   * Required by the run-stream route to resolve a runId to its repo without
   * trusting any client-supplied value. Run-index registration is owned by
   * launchWork (via launchWorkDeps.runIndex). Optional — omit in tests
   * that don't exercise the run-stream route.
   */
  readonly runIndex?: Pick<RunIndex, 'lookup' | 'register' | 'listRunsForRepo'> & Partial<Pick<RunIndex, 'readRun'>>
  /**
   * Binding store list function for the repos route.
   * When present (alongside the browser guard and denylistCache), GET /operator/repos
   * is registered. When absent, the repos route is not registered (opt-in).
   */
  readonly listBindings?: () => Promise<
    {readonly success: true; readonly data: RepoBinding[]} | {readonly success: false; readonly error: Error}
  >
  /**
   * Binding lookup for the launch route's server-owned repo resolution.
   * When present (alongside launchWorkDeps and the browser guard), POST /operator/runs
   * is registered. When absent, the launch route is not registered (opt-in).
   */
  readonly getBindingByRepo?: (
    owner: string,
    repo: string,
  ) => Promise<
    {readonly success: true; readonly data: RepoBinding | null} | {readonly success: false; readonly error: Error}
  >
  /**
   * Engine dependencies for the launch route's launchWork call.
   * Required when getBindingByRepo is present; ignored otherwise.
   */
  readonly launchWorkDeps?: RunMentionDeps
  /**
   * Transport-neutral workflow dispatcher for POST /operator/dispatch.
   * Required alongside getBindingByRepo for the dispatch route; omitted in
   * tests or deployments that intentionally do not expose that route.
   */
  readonly dispatchWorkflow?: DispatchWorkflow
  /** Per-operator idempotency guard for workflow dispatch retries. */
  readonly dispatchIdempotencyGuard?: IdempotencyGuard
  /**
   * Per-operator idempotency guard for the launch route.
   * When absent and the launch route is registered, a fresh in-memory guard is created.
   */
  readonly idempotencyGuard?: IdempotencyGuard
  /**
   * Approval registry for the decision and pending-approvals routes.
   * When present (alongside the browser guard, runIndex, denylistCache, bindingsLookup,
   * and auditLogger), the following routes are registered:
   *   - POST /operator/runs/:runId/approvals/:requestId/decision (write-gated)
   *   - GET  /operator/runs/:runId/approvals (read-gated, enumeration)
   * When absent, neither route is registered (opt-in). GET /operator/runs also
   * requires it (waiting overlay), as well as questionRegistry.
   */
  readonly approvalRegistry?: Pick<ApprovalRegistry, 'handleDecision' | 'describePendingForRun' | 'hasPendingForScope'>
  /**
   * Question registry for the question routes. When present (alongside the browser guard,
   * sessionStore, runIndex, denylistCache, bindingsLookup, allowlist, and auditLogger), the
   * following routes are registered:
   *   - POST /operator/runs/:runId/questions/:requestId/decision (write-gated; answer or skip)
   *   - GET  /operator/runs/:runId/questions (read-gated, enumeration)
   * When absent, neither route is registered (opt-in). GET /operator/runs also
   * requires it (waiting overlay), as well as approvalRegistry.
   */
  readonly questionRegistry?: Pick<
    QuestionRegistry,
    'decide' | 'describePendingForRun' | 'isClaimed' | 'hasPendingForScope'
  >
  /**
   * Cancel-run engine dependencies (queue, abort registry, approvals, Discord
   * client, coordination config/identity) for the cancel route's `cancelRun`
   * orchestrator call.
   *
   * When present (alongside the browser guard, sessionStore, denylistCache,
   * bindingsLookup, runIndex, approvalRegistry, and auditLogger), the following
   * route is registered:
   *   - POST /operator/runs/:runId/cancel (write-gated)
   * When absent, the route is not registered (opt-in).
   */
  readonly cancelRunDeps?: CancelRunDeps
  /**
   * Durable operator push subscription store.
   * When present (alongside operatorPushVapidKeyInfo, sessionStore, and the
   * browser guard), the /operator/push/* routes are registered. When absent,
   * those routes are not registered (opt-in, fail-closed).
   */
  readonly operatorPushStore?: Pick<
    OperatorPushSubscriptionStore,
    'subscribe' | 'unsubscribe' | 'listMetadataForOperator'
  >
  /**
   * Client-safe VAPID material (public key + key version only).
   * Required when operatorPushStore is present; ignored otherwise.
   */
  readonly operatorPushVapidKeyInfo?: VapidPublicKeyInfo
  /**
   * Passive push-health reader for the authenticated GET /operator/session
   * response. Supplied whenever push is configured (even if startup left it
   * disabled), so a failed startup self-test surfaces as `degraded`. When
   * absent, the session response carries no `push` field.
   */
  readonly operatorPushHealth?: () => PushHealthStatus
}

export interface OperatorServerConfig {
  /**
   * Bind host for the operator listener on gateway-net.
   * Must NOT be 0.0.0.0, 127.0.0.1, or a sandbox-net address.
   * Validated by loadGatewayConfig() before this is called.
   */
  readonly bindHost: string
  /** Bind port for the operator listener. */
  readonly bindPort: number
  /**
   * Public HTTPS origin exposed by the infra reverse proxy.
   * Used to validate X-Forwarded-Host/X-Forwarded-Proto headers.
   * Example: 'https://operator.example.com'
   */
  readonly publicOrigin: string
  /**
   * Trust-aware client-address resolution policy. The single source of truth
   * for which peer addresses may be trusted to supply X-Forwarded-For /
   * X-Forwarded-Host / X-Forwarded-Proto — used by the forwarded-header
   * origin-trust middleware, the health route, and (via the caller wiring
   * githubOAuth deps and sessionDeps.resolveClientAddress with the same policy) the
   * OAuth and logout routes.
   */
  readonly ingressPolicy: OperatorIngressPolicy
  /**
   * Optional GitHub OAuth configuration for the auth routes.
   * When present (alongside deps.githubOAuth), the GitHub OAuth start and
   * callback routes are registered. When absent, the auth routes are not
   * registered (opt-in).
   */
  readonly githubOAuth?: GitHubOAuthConfig
}

// ---------------------------------------------------------------------------
// Origin validation helper
// ---------------------------------------------------------------------------

/**
 * Parse the host from a public origin URL.
 * Throws a programming error if the origin is not a valid https:// URL —
 * this is a startup/configuration error, not a recoverable runtime condition.
 * The caller (buildOperatorApp) must pass a validated publicOrigin from config.
 */
function parsePublicOriginHost(publicOrigin: string): string {
  let url: URL
  try {
    url = new URL(publicOrigin)
  } catch {
    throw new Error(
      `buildOperatorApp: publicOrigin is not a valid URL: "${publicOrigin}". ` +
        'This is a programming error — publicOrigin must be validated by loadGatewayConfig() before reaching here.',
    )
  }
  if (url.protocol !== 'https:') {
    throw new Error(
      `buildOperatorApp: publicOrigin must use https://, got: "${publicOrigin}". ` +
        'This is a programming error — publicOrigin must be validated by loadGatewayConfig() before reaching here.',
    )
  }
  return url.host
}

/**
 * True when `socketAddress` matches a peer configured as trusted by `policy`.
 * A 'direct' policy trusts no peer. Mirrors the (module-private) trust check
 * inside web/ingress/resolve-client.ts — duplicated here, rather than
 * exported from the ingress module, because this file needs the trust
 * decision independently of (and before) a full resolveClient() call: the
 * forwarded-header origin-trust middleware below must decide whether ANY
 * X-Forwarded-Host/-Proto is even admissible before a route-level resolver
 * runs.
 */
function isTrustedPeer(socketAddress: string | undefined, policy: OperatorIngressPolicy): boolean {
  if (policy.kind === 'direct') return false
  if (socketAddress === undefined) return false
  const canonical = parseCanonicalAddress(socketAddress)
  if (canonical === undefined) return false
  return policy.peers.some(peer => matchesTrustedProxyAddress(canonical, peer))
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Build the Hono application for the operator server.
 *
 * Exported separately from createOperatorServer so the route inventory can be
 * inspected in tests without binding a port. This is the authoritative place
 * where operator HTTP routes are registered — any new route added here is
 * immediately visible to the ingress-pin test.
 *
 * Registers GET /operator/health unconditionally. Privileged routes are registered
 * conditionally when their deps are present:
 *   - GitHub OAuth (start + callback): when deps.githubOAuth + config.githubOAuth are set
 *   - POST /operator/auth/logout: when sessionStore + sessionDeps + browser guard deps are set
 *     (durable-first: 200 only after the revoke is stored, 503 and a still-valid session otherwise)
 *   - GET /operator/session/csrf: when browser guard deps are set
 *   - GET /operator/session: when browser guard deps are set
 *   - GET /operator/repos: when browser guard + sessionStore + denylistCache + listBindings are set
 *   - GET /operator/runs: when browser guard + sessionStore + denylistCache + listBindings + runIndex are set
 *   - POST /operator/runs: when browser guard + sessionStore + denylistCache + getBindingByRepo + launchWorkDeps are set
 *   - POST /operator/dispatch: when browser guard + sessionStore + denylistCache + getBindingByRepo + dispatchWorkflow are set
 *   - GET /operator/runs/:runId/stream: when browser guard + sessionStore + denylistCache + bindingsLookup + runObservationManager + runIndex are set
 *   - POST /operator/runs/:runId/approvals/:requestId/decision: when browser guard + sessionStore + denylistCache + bindingsLookup + runIndex + approvalRegistry are set
 *   - GET /operator/runs/:runId/approvals: when browser guard + sessionStore + denylistCache + bindingsLookup + runIndex + approvalRegistry are set
 */
export function buildOperatorApp(deps: OperatorServerDeps, config: OperatorServerConfig): Hono {
  const checkShuttingDown = deps.isShuttingDown ?? (() => false)
  // Use the shared RateLimiter from http/rate-limit.ts with operator defaults.
  // Keyed on the derived abuse-accounting key of the resolved client
  // (ResolvedClientAddress.accountingKey: IPv6 /64, IPv4 /32) — see the health
  // route below and the OAuth/logout routes. Post-auth routes key on user id.
  const rateLimiter =
    deps.rateLimiter ??
    createRateLimiter({limit: DEFAULT_UNAUTH_LIMIT, windowMs: DEFAULT_UNAUTH_WINDOW_MS, clock: deps.clock})
  // Independent instance (own map, own capacity) so health polling can never
  // compete with the OAuth/logout budget — the outage this fixes was exactly
  // that competition. A higher default limit tolerates frequent infra health
  // polling (e.g. multiple LB nodes) without touching the sign-in budget.
  const healthLimiter =
    deps.healthRateLimiter ??
    createRateLimiter({limit: DEFAULT_HEALTH_LIMIT, windowMs: DEFAULT_HEALTH_WINDOW_MS, clock: deps.clock})
  const publicOriginHost = parsePublicOriginHost(config.publicOrigin)

  const app = new Hono()

  // A Context with an open Variables map — used to stash the middleware's
  // headerless-health-probe verdict for the route to read, without widening
  // the app's Variables generic. Mirrors the OpenContext idiom in
  // operator-route.ts (c.set/c.get on an untyped Hono app).
  type OpenContext = Context<Env & {Variables: Record<string, unknown>}>

  // Context-variable key set by the forwarded-header middleware and read by
  // the /operator/health route. This is the ONLY source of truth for whether
  // a request is the narrow headerless-probe exception — the route must never
  // re-derive this predicate, or the two definitions can drift apart (see the
  // middleware comment below).
  const HEADERLESS_HEALTH_PROBE_KEY = '__isHeaderlessHealthProbe'

  // ── Global middleware ──────────────────────────────────────────────────────

  // 0. Default Cache-Control for the operator surface (health excluded). Registered first so it wraps
  //    everything below: early rejections, thrown errors and the not-found catch-all pass back through it.
  //    A response that already sets Cache-Control (the SSE stream included) is left as it is.
  app.use('*', async (c, next) => {
    await next()
    const {path} = c.req
    const isOperatorPath = path === '/operator' || path.startsWith('/operator/')
    if (isOperatorPath === true && path !== '/operator/health' && c.res.headers.has('cache-control') === false) {
      c.header('Cache-Control', 'no-store, private')
    }
  })

  // 1. Drain gate — refuse new requests during graceful shutdown.
  //    Must run before body-limit so draining returns 503 without reading the body.
  app.use('*', async (c, next) => {
    if (checkShuttingDown() === true) {
      deps.logger.warn({}, 'operator request rejected (shutting down)')
      return unavailableResponse(c)
    }
    return next()
  })

  // 2. Body size limit — enforced during streaming before any handler allocates
  //    memory. Closes the pre-auth memory DoS vector.
  app.use(
    '*',
    bodyLimit({
      maxSize: OPERATOR_MAX_BODY_BYTES,
      onError: c => payloadTooLargeResponse(c),
    }),
  )

  // 3. Unauthenticated accounting-keyed rate limit — applied per-route (not middleware)
  //    to avoid Hono's middleware context type mismatch with getConnInfo.
  //    The rate-limit check is called from each route handler.
  //    Keyed on the resolved client's accounting key (via resolveClient): X-Forwarded-For
  //    is honoured only from configured trusted peers, and trust/binding decisions
  //    stay on the exact `.canonical` address.

  // 4. Forwarded-header origin trust — decided by the ingress policy, not by
  //    whether the forwarded values happen to match the public origin. A
  //    caller matching the public hostname is not proof of proxy provenance —
  //    only the peer (socket) address is:
  //      - Untrusted peer: any supplied X-Forwarded-Host/-Proto is rejected
  //        outright (X-Forwarded-For is ignored entirely — handled at the
  //        route level by resolveClient). Headerless direct requests pass.
  //      - Trusted peer: a single valid X-Forwarded-Host/-Proto pair matching
  //        the configured public origin and https is required. Narrow
  //        exception: a headerless /operator/health probe (no XFF, no XFH, no
  //        XFP) from a trusted peer is treated as the proxy's own liveness
  //        check, not a forwarded client request — the health route applies
  //        its own narrow budget for it. Any forwarding metadata present
  //        still routes through ordinary validation below.
  app.use('*', async (c: OpenContext, next) => {
    const forwardedHost = c.req.header('x-forwarded-host')
    const forwardedProto = c.req.header('x-forwarded-proto')
    const hasHost = forwardedHost !== undefined && forwardedHost !== ''
    const hasProto = forwardedProto !== undefined && forwardedProto !== ''
    const hasForwardedFor = (c.req.header('x-forwarded-for') ?? '') !== ''

    const {socketAddress} = extractRawIngressInput(c)
    const trusted = isTrustedPeer(socketAddress, config.ingressPolicy)

    if (trusted === false) {
      if (hasHost === true || hasProto === true) {
        // Log a fixed/coarse warning — do not include caller-supplied header values
        // to avoid leaking attacker-controlled data into logs.
        deps.logger.warn({}, 'operator request rejected (forwarded headers from untrusted peer)')
        return badRequestResponse(c)
      }
      return next()
    }

    const isHeaderlessHealthProbe =
      c.req.path === '/operator/health' && hasHost === false && hasProto === false && hasForwardedFor === false
    if (isHeaderlessHealthProbe === true) {
      // Stash the verdict for the health route to read verbatim — see
      // HEADERLESS_HEALTH_PROBE_KEY above. The route must not re-derive this
      // predicate from its own header reads, or the two checks can drift.
      c.set(HEADERLESS_HEALTH_PROBE_KEY, true)
      return next()
    }

    if (hasHost === false && hasProto === false) {
      deps.logger.warn({}, 'operator request rejected (trusted peer missing forwarded headers)')
      return badRequestResponse(c)
    }
    if (hasHost !== hasProto) {
      deps.logger.warn({}, 'operator request rejected (partial forwarded headers)')
      return badRequestResponse(c)
    }
    if ((forwardedHost ?? '') !== publicOriginHost) {
      deps.logger.warn({}, 'operator request rejected (forwarded host mismatch)')
      return badRequestResponse(c)
    }
    if ((forwardedProto ?? '').toLowerCase() !== 'https') {
      deps.logger.warn({}, 'operator request rejected (forwarded proto mismatch)')
      return badRequestResponse(c)
    }
    return next()
  })

  // ── Routes ─────────────────────────────────────────────────────────────────
  //
  // RATE-LIMIT ENFORCEMENT CONTRACT — every route registered here MUST call
  // rateLimiter.allow(key) before performing any work. This is not optional.
  //
  // Why per-route (not middleware): Hono's middleware context type does not
  // expose getConnInfo, so the accounting-keyed rate limit must be called from
  // within each route handler where the full context is available.
  //
  // For unauthenticated routes: key via resolveClient(), which trusts the
  // socket peer by default and only honours a forwarded chain when the
  // socket is a configured trusted proxy. An unresolvable socket rejects the
  // request rather than falling back to a shared key.
  //
  // For authenticated routes: key on the authenticated identity (user ID /
  // session ID) so that a single authenticated user cannot exhaust the
  // unauthenticated burst budget.
  //
  // Exception: authenticated long-lived streaming routes (e.g. the run-stream route)
  // use the per-operator stream-slot cap (gate 7, keyed on numeric githubUserId) for
  // backpressure instead of the accounting-keyed rateLimiter — stronger keying for that case.
  //
  // Failure to call rateLimiter.allow() in a new route is a security defect.
  // The ingress-pin test (http/ingress-pin.test.ts) will catch any new route
  // added without updating the pinned inventory — use that as the review gate.

  /**
   * GET /operator/health
   *
   * Unauthenticated health check for the operator listener.
   * Returns 200 {ok:true, contractVersion} when the listener is running and not
   * draining. contractVersion is emit-only (never read/negotiated over the wire).
   * (Drain gate above returns 503 before this handler is reached.)
   *
   * Registered as a public route via registerPublicRoute — explicitly unauthenticated.
   * Rate limit is applied here (not in middleware) to avoid Hono's middleware
   * context type mismatch with getConnInfo. This matches the announce server pattern.
   * Uses its own independent rate limiter (healthLimiter, not the shared OAuth/logout
   * rateLimiter) so health polling cannot starve sign-in — see OperatorServerDeps.healthRateLimiter.
   * Resolved through the same trusted-proxy-aware resolver as the OAuth and logout
   * routes, with one narrow exception: a headerless direct probe from a trusted-proxy
   * peer (no X-Forwarded-For at all) is treated as the proxy's own liveness check and
   * keyed on its own address, rather than rejected for a missing forwarded chain. Any
   * forwarding metadata that IS supplied is validated the ordinary way.
   */
  registerPublicRoute(app, 'GET', '/operator/health', c => {
    const raw = extractRawIngressInput(c)
    const resolved = Effect.runSync(Effect.either(resolveClient(raw, config.ingressPolicy)))

    let limiterKey: string
    if (resolved._tag === 'Right') {
      limiterKey = resolved.right.accountingKey
    } else if (
      resolved.left.kind === 'missing-forwarded-for' &&
      (c as OpenContext).get(HEADERLESS_HEALTH_PROBE_KEY) === true
    ) {
      // Narrow, health-only exception: a headerless probe from a trusted-proxy
      // peer is not a forwarded client request. Key on the peer's own EXACT
      // canonical address (deliberately not the derived /64 accounting key: the
      // peer is a configured proxy, so this key space is bounded by operator
      // configuration, and the unprefixed exact string cannot collide with any
      // prefixed client accounting key) under the health-only budget — this must never become a generic
      // missing-XFF fallback for any other route. The verdict comes verbatim
      // from the middleware (HEADERLESS_HEALTH_PROBE_KEY) — never re-derived
      // here — so a request with valid forwarded host/proto but no
      // X-Forwarded-For (a genuinely incomplete forwarded-client request, not
      // the proxy's own liveness check) cannot slip into this branch.
      const socketCanonical = raw.socketAddress === undefined ? undefined : parseCanonicalAddress(raw.socketAddress)
      if (socketCanonical === undefined) {
        deps.logger.warn({reason: 'socket-invalid'}, 'operator health rejected: ingress resolution failed')
        return unavailableResponse(c)
      }
      limiterKey = canonicalAddressToString(socketCanonical)
    } else {
      deps.logger.warn({reason: resolved.left.kind}, 'operator health rejected: ingress resolution failed')
      return respondForIngressRejection(c, resolved.left)
    }

    if (healthLimiter.allow(limiterKey) === false) {
      deps.logger.warn({}, 'operator request rate limited (unauthenticated)')
      return rateLimitedResponse(c)
    }
    return c.json({ok: true, contractVersion: OPERATOR_CONTRACT_VERSION})
  })

  // ── GitHub OAuth routes ────────────────────────────────────────────────────
  //
  // Registered only when both deps.githubOAuth and config.githubOAuth are present.
  // Both must be provided together — partial config is a programming error.
  //
  // Routes registered:
  //   GET /operator/auth/github/start    — public, unauthenticated
  //   GET /operator/auth/github/callback — public OAuth redirect callback
  if (deps.githubOAuth !== undefined && config.githubOAuth !== undefined) {
    // Thread the shared rate limiter into the OAuth deps so both OAuth routes
    // participate in the same per-accounting-key budget as the logout route.
    const oauthDepsWithRateLimiter = {...deps.githubOAuth, rateLimiter}
    buildGitHubOAuthRoutes(app, oauthDepsWithRateLimiter, config.githubOAuth)
  } else if (deps.githubOAuth !== undefined || config.githubOAuth !== undefined) {
    // Partial config: one is set but not the other. This is a programming error.
    throw new Error(
      'buildOperatorApp: deps.githubOAuth and config.githubOAuth must both be present or both absent. ' +
        'Partial GitHub OAuth config is a programming error.',
    )
  }

  // ── Browser guard deps (shared by logout and CSRF endpoint) ───────────────
  //
  // Built when allowlist, csrfSecret, auditLogger, and sessionStore are all present.
  // Used to protect both the logout route and the CSRF endpoint.
  //
  // Partial deps (some but not all of allowlist/csrfSecret/auditLogger/sessionStore)
  // is a programming error — fail closed with a clear error instead of silently
  // disabling the guard. The guard is all-or-nothing.
  const browserGuardPieces = [deps.allowlist, deps.csrfSecret, deps.auditLogger, deps.sessionStore]
  const browserGuardPresentCount = browserGuardPieces.filter(v => v !== undefined).length
  if (browserGuardPresentCount > 0 && browserGuardPresentCount < 4) {
    const missing: string[] = []
    if (deps.allowlist === undefined) missing.push('allowlist')
    if (deps.csrfSecret === undefined) missing.push('csrfSecret')
    if (deps.auditLogger === undefined) missing.push('auditLogger')
    if (deps.sessionStore === undefined) missing.push('sessionStore')
    throw new Error(
      `buildOperatorApp: partial browser guard deps — all four of allowlist, csrfSecret, auditLogger, and sessionStore must be provided together to enable the browser guard, or none to disable it. Missing: ${missing.join(', ')}. This is a programming error — partial browser guard wiring silently disables security enforcement.`,
    )
  }
  const browserGuardDeps =
    deps.allowlist !== undefined &&
    deps.csrfSecret !== undefined &&
    deps.auditLogger !== undefined &&
    deps.sessionStore !== undefined
      ? {
          logger: deps.logger,
          auditLogger: deps.auditLogger,
          sessionStore: deps.sessionStore,
          allowlist: deps.allowlist,
          csrfSecret: deps.csrfSecret,
          publicOrigin: config.publicOrigin,
          clock: deps.sessionDeps?.clock ?? (() => Date.now()),
        }
      : undefined

  // ── Privileged-route guard installation ────────────────────────────────────
  //
  // When browserGuardDeps is present, install a generic guard on the app before
  // registering any privileged routes. Every subsequent `registerOperatorRoute`
  // call will automatically wrap its handler: the guard runs first (browser guard /
  // allowlist / CSRF enforcement), and the handler only executes if the guard allows.
  //
  // The guard calls applyBrowserGuard with:
  //   - isPublicCrossSiteRoute=false (privileged routes are never cross-site)
  //   - requireCsrf=true for mutating methods (POST/PUT/PATCH/DELETE), false for safe methods
  //
  // This ensures future privileged routes cannot forget browser guard enforcement.
  // Routes registered before this point (health, OAuth) are public and unaffected.
  if (browserGuardDeps !== undefined) {
    const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])
    setOperatorRouteGuard(app, async (c, method, _path) => {
      const requireCsrf = SAFE_METHODS.has(method.toUpperCase()) === false
      return applyBrowserGuard(c, browserGuardDeps, false, requireCsrf)
    })
  }

  // ── Logout route ───────────────────────────────────────────────────────────
  //
  // Registered only when sessionStore, sessionDeps, AND browserGuardDeps are all present.
  // Logout is always a privileged route protected by session + allowlist + origin + CSRF.
  // Providing sessionStore/sessionDeps without browserGuardDeps is a programming error —
  // a public mutating logout path is a CSRF footgun and is not supported.
  // Thread the shared rate limiter and the resolveClient-based client resolver into the
  // logout route so it participates in the same per-accounting-key budget as the OAuth routes.
  if (deps.sessionStore !== undefined && deps.sessionDeps !== undefined) {
    if (browserGuardDeps === undefined) {
      throw new Error(
        'buildOperatorApp: sessionStore and sessionDeps are present but browserGuardDeps is absent. ' +
          'Logout must always be protected by the browser guard (session + allowlist + origin + CSRF). ' +
          'Provide allowlist, csrfSecret, and auditLogger alongside sessionStore, or omit sessionStore entirely. ' +
          'This is a programming error — a public mutating logout path is a CSRF footgun.',
      )
    }
    const sessionDepsWithRateLimiter = {
      ...deps.sessionDeps,
      rateLimiter,
      resolveClientAddress: (c: Context) => resolveClient(extractRawIngressInput(c), config.ingressPolicy),
    }
    buildLogoutRoutes(app, deps.sessionStore, sessionDepsWithRateLimiter, browserGuardDeps)
  }

  // ── CSRF endpoint ──────────────────────────────────────────────────────────
  //
  // Registered only when allowlist, csrfSecret, auditLogger, and sessionStore are present.
  // Route: GET /operator/session/csrf — privileged (requires session + allowlist).
  // Returns a fresh signed CSRF token for the authenticated session.
  if (browserGuardDeps !== undefined) {
    buildCsrfRoute(app, browserGuardDeps)
  }

  // ── Session info endpoint ───────────────────────────────────────────────────
  //
  // Registered only when the browser guard is present (same condition as CSRF endpoint).
  // Route: GET /operator/session — privileged (requires session + allowlist).
  // Returns current session info (operatorId, login, expiresAt) for the authenticated session.
  if (browserGuardDeps !== undefined) {
    buildSessionInfoRoute(app, browserGuardDeps, deps.operatorPushHealth)
  }

  // ── Run-stream SSE endpoint ─────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND the run-observation
  // deps (denylistCache, bindingsLookup, runObservationManager) are provided.
  // Route: GET /operator/runs/:runId/stream — privileged (requires session + allowlist).
  //
  // Gate ordering (all must pass before any byte is written):
  //   1. Guard (browser/session/allowlist/CSRF) — installed above
  //   2. RunIndex.lookup (server-owned repo resolution)
  //   3. resolveRepoAccess (bound AND not denylisted, one binding read; fail-closed)
  //   4. Per-operator stream slot acquisition
  //   5. SSE stream open → first snapshot/reset frame
  //
  // Every failure at steps 2–3 returns the identical generic not-found shape. There is NO
  // authorized non-stream response — a distinguishable success would be a run-resolved/authorized
  // oracle. The live stream's lease re-checks session, allowlist and repo access every tick, so it
  // takes the allowlist and audit logger too (omitting either leaves the route unmounted).
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.bindingsLookup !== undefined &&
    deps.runObservationManager !== undefined &&
    deps.runIndex !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined
  ) {
    buildRunStreamRoute(app, {
      sessionStore: deps.sessionStore,
      runIndex: deps.runIndex,
      ...(deps.runIndex.readRun === undefined ? {} : {readRunState: deps.runIndex.readRun.bind(deps.runIndex)}),
      denylistCache: deps.denylistCache,
      bindingsLookup: deps.bindingsLookup,
      allowlist: deps.allowlist,
      auditLogger: deps.auditLogger,
      manager: deps.runObservationManager,
      logger: deps.logger,
    })
  }

  // ── Repos listing endpoint ─────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND listBindings,
  // denylistCache, and sessionStore are provided.
  // Route: GET /operator/repos — privileged (requires session + allowlist).
  // Returns the set of bound, non-denylisted repos the operator can launch work in.
  //
  // Gate ordering:
  //   1. Guard (browser/session/allowlist) — installed above
  //   2. Operator rate limit, then redaction policy availability (503 when unavailable)
  //   3. listBindings() — enumerate all bound repos
  //   4. filterDeniedRecords() — drop denylisted repos
  //   5. Cap at MAX_REPOS_PER_LISTING; map to RepoSummary[]; return 200
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.listBindings !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    buildReposRoute(app, {
      listBindings: deps.listBindings,
      isRepoDenied: deps.denylistCache.isRepoDenied.bind(deps.denylistCache),
      isPolicyAvailable: deps.denylistCache.isPolicyAvailable.bind(deps.denylistCache),
      logger: deps.logger,
      now: clock,
    })
  }

  // ── Run-index listing endpoint ─────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND listBindings,
  // denylistCache, sessionStore, runIndex, approvalRegistry, and questionRegistry
  // are provided (the registries feed the waiting overlay).
  // Route: GET /operator/runs — privileged (requires session + allowlist).
  // Returns a bounded, repo-scoped, newest-first list of run summaries for all
  // bound, non-denylisted repositories.
  //
  // Gate ordering:
  //   1. Guard (browser/session/allowlist) — installed above
  //   2. Operator rate limit (20/min, operator-keyed) — before binding enumeration
  //   3. listBindings() — enumerate all bound repos
  //   4. filterDeniedRecords() — drop denylisted repos BEFORE any run-state read
  //   5. listRunsForRepo() per surviving binding — enumerate run-states
  //   6. toRunSummary() projection — drop null (entity_ref mismatch) + warn
  //   7. overlayWaitingStatus() against the registries, after listRunsForRepo resolves
  //   8. Flatten; sort newest-first by createdAt; cap at MAX_RUNS_PER_LISTING
  //   9. Cache-Control: no-store, private; return 200 {runs: RunSummary[]}
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.listBindings !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined &&
    deps.runIndex !== undefined &&
    deps.approvalRegistry !== undefined &&
    deps.questionRegistry !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    buildRunsRoute(app, {
      listBindings: deps.listBindings,
      isRepoDenied: deps.denylistCache.isRepoDenied.bind(deps.denylistCache),
      isPolicyAvailable: deps.denylistCache.isPolicyAvailable.bind(deps.denylistCache),
      listRunsForRepo: deps.runIndex.listRunsForRepo.bind(deps.runIndex),
      approvalRegistry: deps.approvalRegistry,
      questionRegistry: deps.questionRegistry,
      logger: deps.logger,
      now: clock,
    })
  }

  // ── Launch route ───────────────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND getBindingByRepo
  // and launchWorkDeps are provided.
  // Route: POST /operator/runs — privileged (requires session + allowlist + CSRF).
  // Returns 202 {runId} immediately (fire-and-return); operator observes via SSE.
  //
  // Gate ordering:
  //   1. Guard (browser/session/allowlist/CSRF) — installed above (POST → requireCsrf=true)
  //   2. Operator rate limit (3/min, 10/hr, operator-keyed)
  //   3. Session identity (requester attribution)
  //   4. Body parse: {repo, prompt, idempotencyKey?}
  //   5. Prompt checks, before repo access: length cap (8,000 UTF-16 code units → 400 prompt-too-long),
  //      then empty fail-fast (→ 400 prompt is required)
  //   6. resolveRepoAccess (name validation, one server-owned binding read, then denylist)
  //   7. Per-operator idempotency guard (reserve before launchWork; the first launch for a key wins)
  //   8. Generate runId + reserve idempotency key
  //   9. Await launchWork admission (returns LaunchAdmission, not the full run)
  //  10. On accepted: commit idempotency + return 202 {runId}
  //      On rejected/throw: rollback idempotency + return coarse error
  // launchWork owns run-index registration (via deps.launchWorkDeps.runIndex).
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.getBindingByRepo !== undefined &&
    deps.launchWorkDeps !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    buildLaunchRoute(app, {
      sessionStore: deps.sessionStore,
      bindingsLookup: {getBindingByRepo: deps.getBindingByRepo},
      denylistCache: deps.denylistCache,
      idempotencyGuard: deps.idempotencyGuard ?? createIdempotencyGuard({now: clock}),
      launchWorkDeps: deps.launchWorkDeps,
      logger: deps.logger,
      now: clock,
      // Wire the observation manager so the web ReplySink pushes output deltas
      // and the final answer frame to SSE subscribers. Optional — when absent
      // (e.g. in tests that don't exercise streaming), the sink degrades to a
      // buffering no-op. Mirrors the optional pattern used by buildRunStreamRoute.
      runObservationManager: deps.runObservationManager,
    })
  }

  // ── Workflow dispatch route ───────────────────────────────────────────────
  //
  // Registered only when the full browser guard and all server-owned dispatch
  // dependencies are available. The route reuses the existing transport-neutral
  // DispatchWorkflow; it does not duplicate GitHub logic.
  // Route: POST /operator/dispatch — privileged (requires session + allowlist + CSRF).
  // Gate ordering: guard → operator rate limit → session identity → body parse →
  // resolveRepoAccess (binding + denylist) → dispatch.
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.getBindingByRepo !== undefined &&
    deps.dispatchWorkflow !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    buildDispatchRoute(app, {
      sessionStore: deps.sessionStore,
      bindingsLookup: {getBindingByRepo: deps.getBindingByRepo},
      denylistCache: deps.denylistCache,
      dispatchWorkflow: deps.dispatchWorkflow,
      idempotencyGuard: deps.dispatchIdempotencyGuard ?? createIdempotencyGuard({now: clock}),
      auditLogger: deps.auditLogger,
      logger: deps.logger,
      now: clock,
    })
  }

  // ── Decision route ─────────────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND the approval
  // registry, runIndex, denylistCache, bindingsLookup, and auditLogger are provided.
  // Route: POST /operator/runs/:runId/approvals/:requestId/decision — privileged
  //   (requires session + allowlist + CSRF; same bindings-only repo-access predicate as the reads).
  //
  // Gate ordering:
  //   1. Guard (browser/session/allowlist/CSRF) — installed above (POST → requireCsrf=true)
  //   2. resolveRepoFromRunIndex (server-owned runId → repo lookup + owner/repo split)
  //   3. resolveRepoAccess (bound AND not denylisted, one binding read)
  //   4. Parse + validate decision from body ({decision: 'once'|'always'|'reject'})
  //   5. Build WebOperatorActor from session
  //   6. registry.handleDecision({requestID, approvalScopeId: runId, runId, decision, actor})
  //   7. Emit ApprovalDecisionEvent audit record
  //   8. Map DecisionOutcome via toOperatorDecisionState → JSON {state}
  //
  // Every failure at gates 2–3 returns the identical no-oracle notFoundResponse.
  // A gate throw degrades to the same denial, not a distinguishable 500.
  // No continuous-authz lease — a decision is a single HTTP request.
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.bindingsLookup !== undefined &&
    deps.runIndex !== undefined &&
    deps.approvalRegistry !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined
  ) {
    buildDecisionRoute(app, {
      sessionStore: deps.sessionStore,
      runIndex: deps.runIndex,
      denylistCache: deps.denylistCache,
      bindingsLookup: deps.bindingsLookup,
      registry: deps.approvalRegistry,
      auditLogger: deps.auditLogger,
      logger: deps.logger,
    })
  }

  // ── Cancel route ───────────────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND the cancel-run
  // engine deps, runIndex, denylistCache, bindingsLookup, and auditLogger are
  // provided. Route: POST /operator/runs/:runId/cancel — privileged
  //   (requires session + allowlist + CSRF; same bindings-only repo-access predicate as the reads).
  //
  // Gate ordering (mirrors the decision route):
  //   1. Guard (browser/session/allowlist/CSRF) — installed above (POST → requireCsrf=true)
  //   2. resolveRepoFromRunIndex (server-owned runId → repo lookup + owner/repo split)
  //   3. resolveRepoAccess (bound AND not denylisted, one binding read)
  //   4. Operator-keyed rate limit (AFTER authz)
  //   5. Build CancelActorContext from session
  //   6. cancelRun(params, deps) — transport-neutral orchestrator
  //   7. Emit run.cancel.* audit record
  //   8. Map CancelOutcome → JSON response
  //
  // Every failure at gates 2–3 returns the identical no-oracle notFoundResponse.
  // A gate throw degrades to the same denial, not a distinguishable 500.
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.bindingsLookup !== undefined &&
    deps.runIndex !== undefined &&
    deps.approvalRegistry !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined &&
    deps.cancelRunDeps !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    buildCancelRoute(app, {
      sessionStore: deps.sessionStore,
      runIndex: deps.runIndex,
      denylistCache: deps.denylistCache,
      bindingsLookup: deps.bindingsLookup,
      cancelRunDeps: deps.cancelRunDeps,
      auditLogger: deps.auditLogger,
      logger: deps.logger,
      now: clock,
    })
  }

  // ── Pending-approvals route ────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND the approval
  // registry, runIndex, denylistCache, and bindingsLookup are provided.
  // Route: GET /operator/runs/:runId/approvals — privileged (requires session + allowlist).
  //   Same bindings-only repo-access predicate as every other operator route.
  //
  // Gate ordering:
  //   1. Guard (browser/session/allowlist) — installed above (GET → requireCsrf=false)
  //   2. resolveRepoFromRunIndex (server-owned runId → repo lookup + owner/repo split)
  //   3. resolveRepoAccess (bound AND not denylisted, one binding read)
  //   4. Per-operator rate limit (operator-keyed)
  //   5. registry.describePendingForRun(runId) → bounded DTO list (hard-capped)
  //
  // Every failure at gates 2–3 returns the identical no-oracle notFoundResponse.
  // A gate throw degrades to the same denial, not a distinguishable 500.
  // An authorized operator with no open requests returns 200 {approvals: []}.
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.bindingsLookup !== undefined &&
    deps.runIndex !== undefined &&
    deps.approvalRegistry !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    buildPendingApprovalsRoute(app, {
      runIndex: deps.runIndex,
      denylistCache: deps.denylistCache,
      bindingsLookup: deps.bindingsLookup,
      registry: deps.approvalRegistry,
      logger: deps.logger,
      now: clock,
    })
  }

  // ── Question routes ────────────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND the question
  // registry, runIndex, denylistCache, bindingsLookup, allowlist, and auditLogger
  // are provided.
  //   POST /operator/runs/:runId/questions/:requestId/decision — privileged, write-level
  //        repo authz, CSRF; body {decision:'answer', answers:[{options?, text?}]} | {decision:'skip'}.
  //   GET  /operator/runs/:runId/questions — privileged, read-level repo authz.
  //
  // Gate ordering matches the approval routes: guard, run lookup, repo access
  // (binding + denylist), then body validation and the gate.
  // The 64 KiB body limit is the global middleware above, ahead of both routes.
  // Every failure before body validation returns the identical no-oracle
  // notFoundResponse. Web operators may answer any run's question, including a
  // Discord-launched run's: the run is resolved server-side from the run index and
  // the gate refuses a request id that belongs to a different run.
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.denylistCache !== undefined &&
    deps.bindingsLookup !== undefined &&
    deps.runIndex !== undefined &&
    deps.questionRegistry !== undefined &&
    deps.allowlist !== undefined &&
    deps.auditLogger !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    buildQuestionDecisionRoute(app, {
      sessionStore: deps.sessionStore,
      runIndex: deps.runIndex,
      denylistCache: deps.denylistCache,
      bindingsLookup: deps.bindingsLookup,
      registry: deps.questionRegistry,
      auditLogger: deps.auditLogger,
      logger: deps.logger,
    })
    buildPendingQuestionsRoute(app, {
      runIndex: deps.runIndex,
      denylistCache: deps.denylistCache,
      bindingsLookup: deps.bindingsLookup,
      registry: deps.questionRegistry,
      logger: deps.logger,
      now: clock,
    })
  }

  // ── Operator push routes ───────────────────────────────────────────────────
  //
  // Registered only when the full browser guard is present AND operatorPushStore
  // and operatorPushVapidKeyInfo are provided AND sessionStore is present.
  // Routes:
  //   GET  /operator/push/vapid-key              — privileged (session + allowlist; safe GET)
  //   POST /operator/push/subscriptions           — privileged (session + allowlist + CSRF)
  //   POST /operator/push/subscriptions/unsubscribe — privileged (session + allowlist + CSRF)
  //   GET  /operator/push/subscriptions            — privileged (session + allowlist; safe GET)
  //
  // Fail-closed by construction: the caller (program.ts) only threads
  // operatorPushStore/operatorPushVapidKeyInfo through when the object store
  // has passed its CAS self-test at startup. A self-test failure (or push
  // disabled entirely) means these deps are absent here and the routes never
  // mount — matching the fail-closed posture of every other opt-in route above.
  //
  // auditLogger is also required to mount: the push routes never run without
  // an audit logger present, so every push route action (subscribe,
  // unsubscribe, dispatch, deactivate) is guaranteed to be audited — there is
  // no silently-unaudited push route.
  if (
    browserGuardDeps !== undefined &&
    deps.sessionStore !== undefined &&
    deps.operatorPushStore !== undefined &&
    deps.operatorPushVapidKeyInfo !== undefined &&
    deps.auditLogger !== undefined
  ) {
    const clock = deps.sessionDeps?.clock ?? (() => Date.now())
    const sessionStoreForPush: Pick<DurableSessionStore, 'get'> = deps.sessionStore
    buildVapidPublicKeyRoute(app, {
      vapidPublicKeyInfo: deps.operatorPushVapidKeyInfo,
      logger: deps.logger,
    })
    buildSubscriptionRoutes(app, {
      sessionStore: sessionStoreForPush,
      store: deps.operatorPushStore,
      keyVersion: deps.operatorPushVapidKeyInfo.keyVersion,
      auditLogger: deps.auditLogger,
      logger: deps.logger,
      now: clock,
    })
  }

  // ── Catch-all ──────────────────────────────────────────────────────────────

  app.notFound(c => notFoundResponse(c))

  // ── Static guardrail ───────────────────────────────────────────────────────
  // Verify every /operator/* route is explicitly classified as privileged or public.
  // This throws at startup if any route was added without registerOperatorRoute or
  // registerPublicRoute during app construction.
  assertAllPrivilegedRoutesWrapped(app)

  return app
}

/**
 * Build and start the Hono server for the operator web surface.
 *
 * Returns the @hono/node-server handle. Call `.close(cb)` during shutdown.
 *
 * The server binds to config.bindHost:config.bindPort. In production this
 * must be a gateway-net address — never all-interfaces, loopback, or sandbox-net.
 * Config validation in loadGatewayConfig() enforces this before this is called.
 *
 * SECURITY: There are exactly two serve() calls in the gateway package — this one
 * (operator surface, gateway-net only) and createAnnounceServer (announce surface,
 * sandbox-net reachable). Adding a third server entry point requires a deliberate
 * security review and must update the ingress-pin test in http/ingress-pin.test.ts.
 */
export function createOperatorServer(deps: OperatorServerDeps, config: OperatorServerConfig): ServerType {
  const app = buildOperatorApp(deps, config)
  const server = serve({fetch: app.fetch, hostname: config.bindHost, port: config.bindPort})
  // Set a server-level socket timeout to bound idle connections.
  // 10 s is sufficient for any pre-auth request; authenticated routes may
  // extend this per-request when they land.
  server.setTimeout(10_000)
  return server
}

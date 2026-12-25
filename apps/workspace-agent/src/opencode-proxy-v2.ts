/**
 * Bearer-to-Basic reverse proxy for the per-run stock OpenCode V2 servers.
 *
 * This is the SOLE sandbox-net-reachable OpenCode entry point. The raw servers are loopback-bound.
 *
 * Measured against v2.2.0 (probe P14):
 * - Each server demands Basic auth with its own password. The caller presents the gateway's bearer and names its run
 *   in `x-fro-bot-run-id`; the proxy picks that run's server, swaps the bearer for that server's credential (read on
 *   every request, never captured) and strips the run header.
 * - A request with no run id (400), an unknown or ended run (410), a server still starting (503) or a server that
 *   died (502) is not forwarded. `x-fro-bot-proxy-error` names which.
 * - A run's requests may name only its own repository directory: in `x-opencode-directory`, in the `directory` and
 *   `location[directory]` query parameters, and in the body of a session create, which is forwarded re-serialised from
 *   what was checked. Anything else is 400.
 * - Every upstream 401 has the same body, so the proxy cannot tell a stale password from a missing one. It reports
 *   any upstream 401 as an upstream authentication failure (502 plus `x-fro-bot-proxy-error: upstream-auth`),
 *   which the caller can tell apart from its own wrong bearer (401) and from a server that cannot be reached (502
 *   without the header). Passing the 401 through would tell the gateway its own token is wrong.
 * - `x-opencode-directory` selects the location and, once checked, passes through untouched (all headers except
 *   `authorization`, `host` and the run id do). The SSE stream (`/api/event`) is delivered incrementally and sends a `: heartbeat` comment every
 *   15 seconds. From 2.6.6 the server gzips it, flushing each frame, when the caller accepts gzip (`fetch` does and
 *   decodes it). The proxy pipes the bytes through either way, so it needs no special handling beyond the timeout
 *   exemption.
 * - The teardown classifier knows the one allowlisted stop route (session interrupt).
 * - Only the routes the gateway's clients call are forwarded (`V2_GATEWAY_ROUTES`, an allowlist; fro-bot/agent#1992).
 *   The server returns key values in the clear (`/api/provider` answers with each provider's settings, and
 *   `/api/credential` with every stored credential), so a bearer holder must not be able to reach those by any
 *   spelling. A denylist lost that race twice (absolute-form `http://host/api/credential`, and
 *   `/api/credential;x/../info`, which the server's router truncates at `;`), so the target is checked to be
 *   canonical origin-form and then matched against the allowlist by exact segments, with no decoding.
 *
 * SECURITY INVARIANTS:
 * 1. The bearer is compared with `timingSafeEqual`, length-checked first, and is never logged or echoed.
 * 2. The upstream credential is never logged and never sent to the caller.
 * 3. A request with a missing or wrong bearer is answered 401 and never forwarded.
 * 4. No header value, query string or request body is logged. The workspace directory travels in a header and in
 *    the evict query, so the teardown log carries only a validated session id, the status and the duration.
 * 5. Non-SSE requests have an inactivity timeout (504). SSE is exempt.
 * 6. A request whose target is not canonical origin-form, or is not an allowlisted method and route, is answered 404 and
 *    never forwarded, and only the method is logged.
 */

import type {Logger, RunTarget} from './types.js'

import {Buffer} from 'node:buffer'
import {timingSafeEqual} from 'node:crypto'
import http from 'node:http'
import process from 'node:process'
import {URL} from 'node:url'

import {isForwardableTarget as isCanonicalForwardableTarget, isGatewayRouteV2} from '@fro-bot/runtime/workspace-v2'
import {isValidRunId} from './backups.js'

const UNAUTHORIZED_BODY = 'Unauthorized\n'
const GATEWAY_TIMEOUT_BODY = 'Gateway Timeout\n'
const UPSTREAM_AUTH_FAILED_BODY = 'Upstream Authentication Failed\n'
const BAD_GATEWAY_BODY = 'Bad Gateway\n'
const NOT_FOUND_BODY = 'Not Found\n'

/** Names the cause of an error the proxy synthesised, so a caller can tell them apart. */
const PROXY_ERROR_HEADER = 'x-fro-bot-proxy-error'

/** The gateway names the run on every request. Never forwarded. */
export const RUN_ID_HEADER = 'x-fro-bot-run-id'

/** A session create names a directory and a few short strings. */
const MAX_SESSION_BODY_BYTES = 64 * 1024

/** The answer for each run that has no ready server. */
const RUN_REFUSALS: Readonly<
  Record<Exclude<RunTarget['kind'], 'ready'>, {readonly status: number; readonly error: string; readonly body: string}>
> = {
  unknown: {status: 410, error: 'run-not-found', body: 'Gone\n'},
  starting: {status: 503, error: 'server-starting', body: 'Service Unavailable\n'},
  exited: {status: 502, error: 'server-exited', body: 'Server Exited\n'},
}

/** Default inactivity timeout: 30 seconds. */
const PROXY_TIMEOUT_DEFAULT_MS = 30_000

/** Fail-soft to the default for a missing or invalid value. */
function readProxyTimeoutMs(): number {
  const raw = process.env.WORKSPACE_PROXY_TIMEOUT_MS
  if (raw === undefined || raw === '') return PROXY_TIMEOUT_DEFAULT_MS
  const trimmed = raw.trim()
  if (trimmed === '') return PROXY_TIMEOUT_DEFAULT_MS
  const parsed = Number.parseInt(trimmed, 10)
  if (Number.isInteger(parsed) === false || String(parsed) !== trimmed || parsed <= 0) return PROXY_TIMEOUT_DEFAULT_MS
  return parsed
}

/** A session id is a plain identifier; anything else in that path segment is not logged. */
const SESSION_ID_PATTERN = /^[\w-]{1,128}$/

interface TeardownRequest {
  readonly message: string
  readonly sessionId?: string
}

/**
 * Recognizes the one allowlisted request that stops a session. Runs only on a target `isForwardableTarget` accepted, so
 * the path is canonical, and returns a fixed message so nothing request-derived but a validated session id is logged.
 */
function classifyTeardown(method: string | undefined, rawUrl: string | undefined): TeardownRequest | undefined {
  if (method !== 'POST' || rawUrl === undefined) return undefined
  const segments = (rawUrl.split('?', 1)[0] ?? '').split('/')
  // ['', 'api', 'session', ':id', 'interrupt']
  const [, api, head, id, tail] = segments
  if (
    segments.length === 5 &&
    api === 'api' &&
    head === 'session' &&
    tail === 'interrupt' &&
    id !== undefined &&
    SESSION_ID_PATTERN.test(id)
  ) {
    return {message: 'opencode-proxy-v2: session interrupt forwarded', sessionId: id}
  }
  return undefined
}

/**
 * True when a request may be forwarded: its target is canonical origin-form (`isForwardableTarget` in runtime) and its
 * method and path are an allowlisted gateway route (`isGatewayRouteV2`), matched by exact segments with no decoding.
 * The query is allowed and is never inspected for routing.
 */
export function isForwardableTarget(method: string | undefined, target: string | undefined): boolean {
  return isCanonicalForwardableTarget(method, target, (routeMethod, path) => isGatewayRouteV2(routeMethod, path))
}

/**
 * True when the header and the query name no location but `directory`. The server takes `location[directory]` over the
 * header, and decodes the header; the query is parsed here with the same parser it uses.
 */
function namesOnly(req: http.IncomingMessage, directory: string): boolean {
  const header = req.headers['x-opencode-directory']
  if (header !== undefined && header !== directory && header !== encodeURIComponent(directory)) return false
  const query = new URL(req.url ?? '', 'http://localhost').searchParams
  return [...query.getAll('directory'), ...query.getAll('location[directory]')].every(value => value === directory)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The session create body to forward, re-serialised from what was checked so the server cannot read it differently, or
 * null when it names another location.
 */
function sessionCreateBody(raw: Buffer, directory: string): Buffer | null {
  if (raw.length === 0) return raw
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.toString('utf8'))
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const {location} = parsed
  const ownLocation =
    location === undefined ||
    (isRecord(location) && Object.keys(location).join(',') === 'directory' && location.directory === directory)
  return ownLocation ? Buffer.from(JSON.stringify(parsed)) : null
}

/** The whole request body, or null when it is larger than `limit`. */
async function readBody(req: http.IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let size = 0
  // Read to the end even when too large, so the refusal can still be answered on this connection.
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size <= limit) chunks.push(chunk as Buffer)
  }
  return size <= limit ? Buffer.concat(chunks) : null
}

export interface OpencodeProxyV2Options {
  /** Expected bearer token. Compared with `timingSafeEqual`. Never logged. */
  readonly token: string
  readonly logger: Logger
  /** Where a run's requests go now. Read on every request. */
  readonly resolveRun: (runId: string) => RunTarget
  /**
   * Inactivity timeout in milliseconds for non-SSE upstream requests. Defaults to `WORKSPACE_PROXY_TIMEOUT_MS`, or
   * 30000 if unset.
   */
  readonly timeoutMs?: number
}

export interface OpencodeProxyHandle {
  /** The underlying Node http.Server. */
  readonly server: http.Server
  /** Bind the server to a port and start listening. */
  readonly listen: (port: number, hostname: string) => Promise<void>
  /** Close the proxy server. */
  readonly close: () => Promise<void>
}

/** Create the proxy. */
export function createOpencodeProxyV2(options: OpencodeProxyV2Options): OpencodeProxyHandle {
  const {token, logger, resolveRun} = options
  const inactivityTimeoutMs = options.timeoutMs === undefined ? readProxyTimeoutMs() : options.timeoutMs

  const expectedBuf = Buffer.from(token)

  const reply = (
    res: http.ServerResponse,
    status: number,
    body: string,
    extraHeaders: Record<string, string> = {},
  ): void => {
    res.writeHead(status, {
      'Content-Type': 'text/plain',
      'Content-Length': String(Buffer.byteLength(body)),
      ...extraHeaders,
    })
    res.end(body)
  }

  const refuse = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    error: string,
    body: string,
  ): void => {
    logger.warn('opencode-proxy-v2: request not forwarded', {method: req.method, reason: error})
    reply(res, status, body, {
      [PROXY_ERROR_HEADER]: error,
      ...(status === 503 ? {'Retry-After': '1'} : {}),
    })
  }

  const forward = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: Extract<RunTarget, {kind: 'ready'}>,
    sessionBody: Buffer | undefined,
  ): void => {
    const upstream = new URL(target.url)

    // --- Teardown logging ---
    // After auth, so an unauthorised caller can never produce a "forwarded" line. Logged when the response closes,
    // so the status is the one the caller actually saw.
    const teardown = classifyTeardown(req.method, req.url)
    if (teardown !== undefined) {
      const startedAtMs = Date.now()
      res.once('close', () => {
        logger.info(teardown.message, {
          ...(teardown.sessionId === undefined ? {} : {sessionId: teardown.sessionId}),
          ...(res.headersSent ? {status: res.statusCode} : {}),
          durationMs: Date.now() - startedAtMs,
        })
      })
    }

    // --- Forward ---
    // The caller's bearer and Host are replaced and the run id is dropped; every other header (x-opencode-directory
    // included) is kept. A checked body is sent with its own framing.
    const dropped = new Set(['authorization', 'host', RUN_ID_HEADER])
    if (sessionBody !== undefined) {
      for (const name of ['content-length', 'content-type', 'transfer-encoding', 'expect']) dropped.add(name)
    }
    const forwardHeaders = Object.fromEntries(Object.entries(req.headers).filter(([key]) => !dropped.has(key)))
    const bodyHeaders =
      sessionBody === undefined
        ? {}
        : {'content-type': 'application/json', 'content-length': String(sessionBody.length)}
    const forwardOptions: http.RequestOptions = {
      hostname: upstream.hostname,
      port: upstream.port === '' ? undefined : Number(upstream.port),
      path: req.url,
      method: req.method,
      headers: {...forwardHeaders, ...bodyHeaders, authorization: target.authorization, host: upstream.host},
    }

    // --- Inactivity timer: armed on request start, reset per non-SSE data chunk, cancelled for SSE ---
    let inactivityTimer: ReturnType<typeof setTimeout> | undefined
    let settled = false
    const reqRef: {current: http.ClientRequest | undefined} = {current: undefined}
    // SSE intent: the request's Accept until response headers arrive, then the response's Content-Type.
    let responseIsSSE: boolean | undefined

    const armTimer = (): void => {
      clearTimeout(inactivityTimer)
      inactivityTimer = setTimeout(() => {
        if (settled === true) return
        settled = true
        logger.warn('opencode-proxy-v2: upstream inactivity timeout', {timeoutMs: inactivityTimeoutMs})
        reqRef.current?.destroy()
        if (res.headersSent === false) {
          reply(res, 504, GATEWAY_TIMEOUT_BODY)
        } else {
          res.destroy()
        }
      }, inactivityTimeoutMs)
    }

    const cancelTimer = (): void => {
      clearTimeout(inactivityTimer)
      inactivityTimer = undefined
    }

    const upstreamReq = http.request(forwardOptions, upstreamRes => {
      // A 401 here means the server rejected the credential of the run's server: this is not the server that was
      // spawned. Say so, instead of passing a 401 the gateway would read as its own.
      if (upstreamRes.statusCode === 401) {
        settled = true
        cancelTimer()
        upstreamRes.resume()
        logger.error('opencode-proxy-v2: the OpenCode server rejected the credential the proxy holds', {
          method: req.method,
        })
        if (res.headersSent === false)
          reply(res, 502, UPSTREAM_AUTH_FAILED_BODY, {[PROXY_ERROR_HEADER]: 'upstream-auth'})
        else res.destroy()
        return
      }

      // SSE is a long-lived intentional stream and must never be timed out.
      const rawContentType = upstreamRes.headers['content-type']
      const contentType = Array.isArray(rawContentType) ? rawContentType.join(',') : (rawContentType ?? '')
      const isSSE = contentType.includes('text/event-stream')

      if (isSSE === true) {
        cancelTimer()
      } else {
        // Reset on each chunk so a slow-but-progressing response is not killed. Headers alone do not cancel the
        // timer: a server can send headers fast and then stall mid-body forever.
        upstreamRes.on('data', () => {
          armTimer()
        })
        upstreamRes.on('end', () => {
          settled = true
          cancelTimer()
        })
        upstreamRes.on('close', () => {
          settled = true
          cancelTimer()
        })
        upstreamRes.on('error', () => {
          settled = true
          cancelTimer()
        })
      }

      // `pipe` ends `res` only when the upstream ends; an upstream that dies mid-response would leave the caller waiting.
      upstreamRes.on('error', () => {
        res.destroy()
      })
      upstreamRes.on('close', () => {
        if (upstreamRes.complete === false) res.destroy()
      })

      responseIsSSE = isSSE
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      // Pipe without buffering: SSE streams through.
      upstreamRes.pipe(res, {end: true})
    })

    reqRef.current = upstreamReq
    armTimer()

    // An SSE stream has no end and no inactivity timer, so a departed caller must release the upstream request.
    res.once('close', () => {
      const isSSE = responseIsSSE ?? (req.headers.accept ?? '').includes('text/event-stream')
      if (isSSE === true && res.writableFinished === false) upstreamReq.destroy()
    })

    upstreamReq.on('error', (err: Error) => {
      settled = true
      cancelTimer()
      logger.error('opencode-proxy-v2: upstream error', {message: err.message})
      if (res.headersSent === false) reply(res, 502, BAD_GATEWAY_BODY)
      else res.destroy()
    })

    // Pipe a request body upstream; end bodyless requests at once (keep-alive streams never close on their own).
    const hasBody =
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      (Number(req.headers['content-length'] ?? 0) > 0 || req.headers['transfer-encoding'] !== undefined)
    if (sessionBody !== undefined) {
      upstreamReq.end(sessionBody)
    } else if (hasBody === true) {
      req.pipe(upstreamReq, {end: true})
    } else {
      upstreamReq.end()
    }
  }

  /** `sessionBody` is the read body of a session create, null when it was too large, undefined for any other route. */
  const route = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    runId: string,
    sessionBody: Buffer | null | undefined,
  ): void => {
    const target = resolveRun(runId)
    if (target.kind !== 'ready') {
      const {status, error, body} = RUN_REFUSALS[target.kind]
      refuse(req, res, status, error, body)
      return
    }
    const checkedBody =
      sessionBody === undefined || sessionBody === null ? sessionBody : sessionCreateBody(sessionBody, target.directory)
    if (checkedBody === null || !namesOnly(req, target.directory)) {
      refuse(req, res, 400, 'directory-not-allowed', 'Bad Request\n')
      return
    }
    forward(req, res, target, checkedBody)
  }

  const server = http.createServer((req, res) => {
    // --- Caller auth: the gateway bearer ---
    const authHeader = req.headers.authorization
    let authorized = false
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      const presentedBuf = Buffer.from(authHeader.slice('Bearer '.length))
      // Guard length before timingSafeEqual (requires same-length buffers).
      if (presentedBuf.length === expectedBuf.length) {
        authorized = timingSafeEqual(presentedBuf, expectedBuf)
      }
    }
    if (authorized === false) {
      // Never log the Authorization header value or the url (the query can carry a directory).
      logger.warn('opencode-proxy-v2: unauthorized request', {method: req.method})
      reply(res, 401, UNAUTHORIZED_BODY)
      return
    }

    // --- Allowlist: only the gateway's own routes, in canonical origin-form ---
    // After the bearer check (an unauthenticated caller learns nothing) and before the run and the forward, so the
    // answer is the same whether or not a server is ready. Nothing request-derived is logged but the method.
    if (!isForwardableTarget(req.method, req.url)) {
      logger.warn('opencode-proxy-v2: route not allowed', {method: req.method})
      reply(res, 404, NOT_FOUND_BODY)
      return
    }

    const runId = req.headers[RUN_ID_HEADER]
    if (typeof runId !== 'string' || !isValidRunId(runId)) {
      refuse(req, res, 400, 'run-id-required', 'Bad Request\n')
      return
    }

    // A session create names its location in the body, so it is read before anything is forwarded. The run is resolved
    // after the read, so a run that ended meanwhile gets nothing.
    if (req.method === 'POST' && (req.url ?? '').split('?', 1)[0] === '/api/session') {
      readBody(req, MAX_SESSION_BODY_BYTES).then(
        raw => route(req, res, runId, raw),
        () => res.destroy(),
      )
      return
    }
    route(req, res, runId, undefined)
  })

  return {
    server,

    async listen(port: number, hostname: string): Promise<void> {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, hostname, () => {
          server.off('error', reject)
          logger.info('opencode-proxy-v2: listening', {port, hostname})
          resolve()
        })
      })
    },

    async close(): Promise<void> {
      return new Promise((resolve, reject) => {
        server.close(err => {
          if (err !== undefined && err !== null) reject(err)
          else resolve()
        })
      })
    },
  }
}

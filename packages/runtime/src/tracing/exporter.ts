/**
 * The span exporter: scrubbed spans in, OTLP/HTTP JSON out, with explicit configuration and exact counts.
 *
 * Built on the OpenTelemetry SDK's own pieces, constructed by hand: a tracer provider with a hand-built resource and no
 * detectors (so no process arguments or host data), explicit span limits, an id generator that hands out the ids the turn
 * model already chose, and the SDK's HTTP export delegate. It reads no `OTEL_*` variable and sets no global provider. The
 * `OTLPTraceExporter` class is not used: it merges `OTEL_EXPORTER_OTLP_HEADERS` into the headers it is given.
 *
 * The queue and the batch loop are this module's, not the SDK's batch processor, because the counts matter: the SDK's
 * processor drops silently when full. Here every span ends up counted exactly once, as exported (its batch was accepted)
 * or dropped (queue overflow, a failed batch, or abandoned at shutdown).
 *
 * Nothing but `close` stops the exporter for good, because one process may live for days and everything that holds it (a
 * shared lease in the plugin) holds it for as long. After `maxConsecutiveFailures` failed batches it pauses, then tries one
 * batch, pausing twice as long after each failed try up to `maxRetryPauseMs`, until one is accepted. A batch that failed
 * for now (see `resendAfter`) goes back to the front of the queue; a batch the destination refused is never sent again.
 * While failing, a full queue drops its oldest spans, so what survives an outage is the newest. A request that cannot be
 * cancelled is left behind with the SDK delegate that holds it (see `cancelInFlight`).
 *
 * What the SDK's delegate does with a response (read from `@opentelemetry/otlp-exporter-base`, and pinned by
 * `exporter.test.ts`): status up to 299 is success; 429, 502, 503 and 504 and these network errors (ECONNRESET,
 * ECONNREFUSED, EPIPE, ETIMEDOUT, EAI_AGAIN, ENOTFOUND, ENETUNREACH, EHOSTUNREACH) are retried with backoff (1 s growing
 * by 1.5, at most five retries) until the per-batch timeout; every other status is final, a 3xx included: Node's `http`
 * does not follow redirects and the delegate does not either (pinned by `exporter.test.ts`), so the credential in a
 * local-mode header goes only to the URL in the settings file, which must be `https` for a remote collector with
 * certificate verification left at the platform default (the plugin's `settings.ts` accepts nothing else). The relay's `503` is
 * therefore a retry and its `422` a drop. One batch is in flight at a time, far under the relay's refusal threshold of eight;
 * the next one starts only after the delegate has finished with the last (see `startBatch`).
 */

import type {ReadableSpan, SpanProcessor} from '@opentelemetry/sdk-trace'
import type {ScrubbedSpan} from './scrub.js'

import {Buffer} from 'node:buffer'

import {ROOT_CONTEXT, SpanKind, SpanStatusCode, trace, TraceFlags} from '@opentelemetry/api'
import {OTLPExporterBase} from '@opentelemetry/otlp-exporter-base'
import {createOtlpHttpExportDelegate, httpAgentFactoryFromOptions} from '@opentelemetry/otlp-exporter-base/node-http'
import {JsonTraceSerializer, TraceExporterMetricsHelper} from '@opentelemetry/otlp-transformer'
import {resourceFromAttributes} from '@opentelemetry/resources'
import {AlwaysOnSampler, TracerProvider} from '@opentelemetry/sdk-trace'

import {trackConnections} from '../net/connection-tracker.js'
import {isLoopbackEndpoint} from '../net/proxy-env.js'
import {CONTENT_ATTRIBUTE_NAMES, MARKER, validSpanLinks} from './scrub.js'

/**
 * The request header that carries the plugin's running totals to the Action's relay, in Action mode only.
 * MIRRORS `TRACE_RELAY_COUNTS_HEADER` and `formatTraceRelayCountsHeader` in `packages/runtime/src/agent/trace-relay-wire.ts`,
 * which is the source of truth: this module does not import it, because that module reaches the network and IP
 * classification code and the plugin bundles this one whole. `runtime-parity.test.ts` pins the two together. The form is
 * exactly `exported=<n>;dropped=<n>`, each `n` one to twelve ASCII digits.
 */
export const TRACE_COUNTS_HEADER = 'x-frobot-trace-counts'

/** Largest total the header can carry: twelve digits. Beyond it a count saturates rather than break the form. */
const MAX_COUNT = 999_999_999_999

export interface SpanCounts {
  readonly exported: number
  readonly dropped: number
}

/** The header value for `counts`. */
export function formatCountsHeader(counts: SpanCounts): string {
  return `exported=${Math.min(counts.exported, MAX_COUNT)};dropped=${Math.min(counts.dropped, MAX_COUNT)}`
}

export interface ExporterLimits {
  /** Spans waiting for export. A span past this is dropped and counted. */
  readonly maxQueueSpans: number
  /** Estimated bytes waiting for export. */
  /** Encoded bytes waiting for export (each span counted at the size it will have on the wire). */
  readonly maxQueueBytes: number
  readonly maxBatchSpans: number
  /**
   * The most bytes in one request BODY, as encoded on the wire (UTF-8 bytes of the OTLP JSON, envelope included). Exact, not
   * estimated: every span is serialized once when it is queued, and a batch closes before its body would pass this. A span that
   * alone would pass it has its content omitted (see `exportSpan`) or is dropped; nothing over the limit is ever sent.
   */
  readonly maxBatchBytes: number
  /** From the first queued span to its batch. Short, so a trace is visible soon after the turn. */
  readonly batchIntervalMs: number
  /**
   * One batch, retries included. Above the relay's own upstream timeout (8 s) so the plugin never gives up on a forward
   * the relay is still making, which would send the same batch twice.
   */
  readonly requestTimeoutMs: number
  /** After this many failed batches in a row, exporting pauses. */
  readonly maxConsecutiveFailures: number
  /** The first pause. Each failed try after it doubles the pause. */
  readonly retryPauseMs: number
  /** The longest pause, and so the longest a recovered destination can wait to hear from a sender that has spans. */
  readonly maxRetryPauseMs: number
  /**
   * A span in this many batches the destination failed to accept is dropped, so a batch that never goes through cannot hold
   * back the queue. A batch of which nothing could be sent does not count (see `resendAfter`).
   */
  readonly maxSpanTries: number
}

/**
 * The most the collector's front proxy accepts in one request body: 4.5 MiB. Over it the answer is 413, which is final, so the
 * batch is lost. (Measured there: 4,192,616 bytes accepted, 5 MiB refused.) `maxBatchBytes` stays at least half a mebibyte under
 * it, and under the Action relay's own body cap (16 MiB, `trace-relay.ts`); `runtime-parity.test.ts` pins both relations.
 */
export const COLLECTOR_BODY_LIMIT_BYTES = 4_718_592

export const DEFAULT_EXPORTER_LIMITS: ExporterLimits = {
  maxQueueSpans: 512,
  maxQueueBytes: 32 * 1024 * 1024,
  maxBatchSpans: 32,
  maxBatchBytes: 4_000_000,
  batchIntervalMs: 1_000,
  requestTimeoutMs: 10_000,
  maxConsecutiveFailures: 3,
  // A collector held for a deploy is back in one to ten minutes: tries after 30, 60, 120 and 240 s find it soon after.
  retryPauseMs: 30_000,
  // A machine that is offline for hours, or a revoked credential, costs at most twelve tries an hour.
  maxRetryPauseMs: 300_000,
  // With the pauses above, about twenty minutes of one outage: past the longest deploy hold.
  maxSpanTries: 10,
}

/**
 * SDK span limits, set explicitly so no `OTEL_*` variable and no SDK default cuts content the plugin already bounded.
 * The value-length limit is unbounded because `scrubSpan` has bounded every value; the count limits are the SDK's own
 * defaults (a span carries about 45 attributes and at most one event), stated here so they cannot be changed from outside.
 */
export const SDK_SPAN_LIMITS = {
  attributeValueLengthLimit: Number.POSITIVE_INFINITY,
  attributeCountLimit: 128,
  eventCountLimit: 128,
  linkCountLimit: 128,
  attributePerEventCountLimit: 128,
  attributePerLinkCountLimit: 128,
} as const

export interface SpanExporterOptions {
  /** Full OTLP traces URL. */
  readonly url: string
  /** The resource's `service.name`, and the tracer's name: which sender a span came from. Fixed text, never content. */
  readonly serviceName: string
  /**
   * More resource attributes, fixed text the caller has already scrubbed (a version, never content). `service.name` is not
   * replaceable: the resource always names the sender it was built for.
   */
  readonly resourceAttributes?: Readonly<Record<string, string>> | undefined
  readonly headers: Readonly<Record<string, string>>
  /** Action mode: send the running counts on every batch. Local mode: never. */
  readonly reportCounts: boolean
  readonly limits?: Partial<ExporterLimits>
  /** Called when exporting pauses after repeated failures, once per outage, with the totals at that moment. */
  readonly onPaused?: (counts: SpanCounts) => void
  /** Called when a batch is accepted after a pause, once per outage. */
  readonly onResumed?: (counts: SpanCounts) => void
  /** Test seams only; nothing in production sets them. */
  readonly testing?: {
    /** Cancelling a request cannot reach its socket: the delegate never lets go, as if its transport could not be stopped. */
    readonly ignoreAgentDestroy?: boolean
  }
}

export interface SpanExporter {
  /** Queues a span. Never throws; a span that cannot be queued is counted as dropped. */
  readonly export: (span: ScrubbedSpan) => void
  readonly counts: () => SpanCounts
  /** Counts spans that never reached `export`, for example one whose mapping failed, so the totals stay honest. */
  readonly drop: (spans?: number) => void
  /**
   * Stops accepting spans, exports what is queued within `boundMs`, counts whatever is left as dropped, and returns the
   * final totals.
   */
  readonly close: (boundMs: number) => Promise<SpanCounts>
}

interface Queued {
  readonly span: ReadableSpan
  readonly size: number
  /** Batches this span has been in that used up a try (see `resendAfter`). */
  tries: number
}

/** The `otel.component.type` the SDK's own OTLP HTTP JSON trace exporter reports (`@opentelemetry/exporter-trace-otlp-http`). */
const OTLP_HTTP_JSON_SPAN_EXPORTER = 'otlp_http_json_span_exporter'

/** The most content attributes omitted from one span to bring it under the body limit, and the smallest one worth omitting. */
/** How long the delegate may take to let go of a cancelled request before the transport is given up on. */
const DRAIN_GRACE_MS = 1_000
const MAX_OMISSIONS = 32
const MIN_OMIT_BYTES = 256

const hrTime = (ms: number): [number, number] => {
  const seconds = Math.floor(ms / 1000)
  return [seconds, Math.round((ms - seconds * 1000) * 1e6)]
}

const sleep = async (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms).unref()
  })

/** Whether a failed batch is sent again: never, again at no cost, or again at the cost of one of its spans' tries. */
type Resend = 'never' | 'free' | 'counted'

/**
 * The error codes of a request that failed before any of it was sent, as Node and Bun report them: no address, no route, no
 * connection, no proxy tunnel, or a certificate that did not verify (a captive portal). What the batch holds cannot cause
 * these. Bun reports an unreachable address as `ECONNREFUSED` too.
 */
const NOTHING_SENT: ReadonlySet<unknown> = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'ERR_PROXY_TUNNEL',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
])

/**
 * A status the delegate does not retry (401, 403, 413, a relay's 422) is the destination's answer to this request, and the
 * only error with a numeric `code`: never. A code in `NOTHING_SENT`: free. Anything else may be the batch's own doing and is
 * counted: a 503 that outlasted the delegate's retries, no answer in time, and a connection reset or broken (`ECONNRESET`,
 * `EPIPE`), which is what a server or proxy that refuses one particular body can look like. `ETIMEDOUT` is counted too: a
 * connect that hangs is ended by the watchdog long before the system gives up on it, so this code means an established
 * connection stopped taking data, which a large body can cause.
 */
function resendAfter(error: unknown): Resend {
  const code = (error as {code?: unknown} | undefined)?.code
  if (typeof code === 'number') return 'never'
  return NOTHING_SENT.has(code) ? 'free' : 'counted'
}

/** What an attribute costs on the wire: its key and its value as JSON, in UTF-8 bytes (the OTLP JSON encodes a string as JSON does). */
const wireBytes = (name: string, value: string): number =>
  Buffer.byteLength(JSON.stringify(name), 'utf8') + Buffer.byteLength(JSON.stringify(value), 'utf8')

/**
 * The span without the content attribute that costs the most bytes on the wire, which it names in the omission marker; or
 * undefined. Only the content attributes are candidates (never identity, outcome or any other metadata), ranked by encoded bytes
 * saved, not by character count: escaped or multi-byte text costs far more than its length says.
 */
function omitLargestContent(span: ScrubbedSpan): ScrubbedSpan | undefined {
  let largest: string | undefined
  let weight = 0
  for (const name of CONTENT_ATTRIBUTE_NAMES) {
    const value = span.attributes[name]
    if (typeof value !== 'string') continue
    const bytes = wireBytes(name, value)
    if (bytes > weight) {
      largest = name
      weight = bytes
    }
  }
  // Nothing of content is left to omit: whatever makes the span too large is not something that can be taken out.
  if (largest === undefined || weight < MIN_OMIT_BYTES) return undefined
  const attributes: Record<string, string | number | boolean | readonly string[]> = {}
  for (const [name, value] of Object.entries(span.attributes)) if (name !== largest) attributes[name] = value
  const marked = span.attributes[MARKER.omitted]
  attributes[MARKER.omitted] = [...(typeof marked === 'object' ? marked : []), `${largest}:span-too-large`]
  return {...span, attributes}
}

export function createSpanExporter(options: SpanExporterOptions): SpanExporter {
  const limits: ExporterLimits = {...DEFAULT_EXPORTER_LIMITS, ...options.limits}
  let exported = 0
  let dropped = 0
  let queue: Queued[] = []
  let queuedBytes = 0
  // The batch the delegate holds. `counted` and "the delegate has let go" are separate facts: a batch is counted (exported or
  // dropped) once, by whichever of its result, the watchdog or shutdown comes first, while `inFlight` stays set until the delegate
  // has drained (its slot is free), because a batch handed to an occupied delegate is refused and its spans would be lost.
  // A batch that goes back to the queue is `counted` too: its spans are the queue's again.
  let inFlight: {readonly done: Promise<void>; readonly size: number; counted: boolean} | undefined
  let timer: NodeJS.Timeout | undefined
  let consecutiveFailures = 0
  // The length of the current pause, zero when no outage has been announced. `pauseTimer` is set only while one is running.
  let pauseMs = 0
  let pauseTimer: NodeJS.Timeout | undefined
  let closed = false

  // The next ids the SDK hands to a span: the ones the turn model already chose, so records and parents agree.
  let nextTraceId = ''
  let nextSpanId = ''
  const idGenerator = {generateTraceId: () => nextTraceId, generateSpanId: () => nextSpanId}

  const counts = (): SpanCounts => ({exported, dropped})
  const baseHeaders = {'Content-Type': 'application/json', ...options.headers}

  // The SDK's delegate cannot be told to stop: its shutdown does nothing, and a retry is a timer it does not expose. Two
  // things under our control cancel it: the agent (destroying it closes every open socket, so an in-flight request fails at
  // once) and the headers function, which the transport awaits before EVERY request including each retry (while cancelled it
  // throws, so no further request is made).
  // Set by shutdown, for good.
  let cancelled = false
  // The SDK's node transport reads HTTP(S)_PROXY and NO_PROXY into the agent's `proxyEnv`. That default stands for every
  // endpoint but a loopback one, which is never proxied: Node would send it through HTTP_PROXY like any other host, and the
  // relay and a same-job collector are only reachable directly. The explicit `undefined` overrides the SDK's own `proxyEnv`.
  const makeAgent = httpAgentFactoryFromOptions({
    keepAlive: true,
    rejectUnauthorized: true,
    ...(isLoopbackEndpoint(options.url) ? {proxyEnv: undefined} : {}),
  })

  /** One SDK delegate with its own sockets, so that it can be given up on and another made (see `cancelInFlight`). */
  function createSender() {
    // Set while its request is being cancelled, and left set on a sender that is given up on.
    let blocked = false
    let agent: {readonly destroy: () => void} | undefined
    const exporter = new OTLPExporterBase<ReadableSpan[]>(
      createOtlpHttpExportDelegate(
        {
          url: options.url,
          // Read on every request, so each batch carries the totals as of its start.
          headers: async () => {
            if (cancelled || blocked) throw new Error('export cancelled')
            return options.reportCounts
              ? {...baseHeaders, [TRACE_COUNTS_HEADER]: formatCountsHeader(counts())}
              : baseHeaders
          },
          timeoutMillis: limits.requestTimeoutMs,
          // One batch in flight is enforced here; the delegate's own limit is a second guard.
          concurrencyLimit: 1,
          compression: 'none',
          // Certificate validation is set here, for every https export, so a process-wide `NODE_TLS_REJECT_UNAUTHORIZED=0`
          // cannot turn it off: the credential in a local-mode header goes only to a destination whose certificate verified.
          agentFactory: async protocol => {
            const made = await makeAgent(protocol)
            if (options.testing?.ignoreAgentDestroy === true) {
              agent = undefined
            } else {
              // Through a proxy the socket to it is in no pool until the tunnel is up, so `destroy` alone leaves a pending one open.
              const connections = trackConnections(made)
              agent = {
                destroy: () => {
                  made.destroy()
                  connections.destroyAll()
                },
              }
            }
            return made
          },
        },
        JsonTraceSerializer,
        // The component type and metrics helper the SDK's own OTLP HTTP trace exporter passes. No meter provider: the
        // exporter's self-observability metrics are a no-op.
        OTLP_HTTP_JSON_SPAN_EXPORTER,
        TraceExporterMetricsHelper,
        undefined,
      ),
    )
    return {
      exporter,
      /** Closes every socket and refuses every further request, retries included. */
      cancel: (): void => {
        blocked = true
        try {
          agent?.destroy()
        } catch {
          // The headers function still stops every further request.
        }
      },
      /** For a sender that has let go of the cancelled request. */
      resume: (): void => {
        blocked = false
      },
    }
  }
  let sender = createSender()

  // The span the SDK just finished, handed over by the processor to `build`, which sizes it before it is queued.
  let ended: ReadableSpan | undefined
  // The bytes of a request body that are not spans (the resource and the scope); derived from the first span, see `spanBytes`.
  let envelopeBytes = 0
  const processor: SpanProcessor = {
    onStart: () => {},
    onEnd: span => {
      ended = span
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  }
  const provider = new TracerProvider({
    // Hand-built: no detectors, so no process arguments, host name or environment-derived attributes.
    resource: resourceFromAttributes({...options.resourceAttributes, 'service.name': options.serviceName}),
    sampler: new AlwaysOnSampler(),
    idGenerator,
    spanLimits: SDK_SPAN_LIMITS,
    spanProcessors: [processor],
  })
  const tracer = provider.getTracer(options.serviceName)

  function announce(listener: ((totals: SpanCounts) => void) | undefined): void {
    try {
      listener?.(counts())
    } catch {
      // A log failure must not matter.
    }
  }

  function clearTimers(): void {
    if (timer !== undefined) clearTimeout(timer)
    if (pauseTimer !== undefined) clearTimeout(pauseTimer)
    timer = undefined
    pauseTimer = undefined
  }

  /** Sends nothing for a while, then one batch: its result resumes exporting or starts a longer pause. */
  function pause(): void {
    const first = pauseMs === 0
    pauseMs = first ? limits.retryPauseMs : Math.min(pauseMs * 2, limits.maxRetryPauseMs)
    clearTimers()
    pauseTimer = setTimeout(() => {
      pauseTimer = undefined
      startBatch()
    }, pauseMs)
    pauseTimer.unref()
    if (first) announce(options.onPaused)
  }

  function dropOldest(): void {
    while (queue.length > limits.maxQueueSpans || queuedBytes > limits.maxQueueBytes) {
      const oldest = queue.shift()
      if (oldest === undefined) return
      queuedBytes -= oldest.size
      dropped += 1
    }
  }

  function takeBatch(): Queued[] {
    const batch: Queued[] = []
    // The body is the envelope, the spans' own JSON, and a comma between each pair: exact, so the sum is the request's size.
    let bytes = envelopeBytes
    while (queue.length > 0 && batch.length < limits.maxBatchSpans) {
      const next = queue[0]
      if (next === undefined) break
      if (batch.length > 0 && bytes + batch.length + next.size > limits.maxBatchBytes) break
      batch.push(next)
      bytes += next.size
      queue.shift()
      queuedBytes -= next.size
    }
    return batch
  }

  /**
   * Cancels the request the delegate holds and waits, for a bound, until it has let go of its slot. Used when the watchdog gives
   * up on a batch: the SDK's request timeout is an IDLE timeout on the socket, so a collector that keeps the connection active
   * (a response that trickles) outlasts the watchdog, and the next batch handed to the delegate would be refused as over its
   * concurrency limit. Destroying the agent closes every open socket, which ends the request, and the headers function refuses
   * every request until the delegate has drained. A delegate that has not drained within the grace period cannot be stopped:
   * it is left behind, still refusing every request, and the next batch goes through a new one with its own sockets. That
   * costs one abandoned request for each such batch, and after `maxConsecutiveFailures` of them the pause paces the rest.
   */
  async function cancelInFlight(): Promise<void> {
    const held = sender
    held.cancel()
    const drained = await Promise.race([
      held.exporter.forceFlush().then(
        () => true,
        () => true,
      ),
      sleep(DRAIN_GRACE_MS).then(() => false),
    ])
    if (drained) held.resume()
    else sender = createSender()
  }

  function startBatch(): void {
    if (inFlight !== undefined || pauseTimer !== undefined || queue.length === 0) return
    const batch = takeBatch()
    const current = {counted: false, size: batch.length} as {done: Promise<void>; size: number; counted: boolean}
    /** Settles the batch, once, whatever order the result, the watchdog and shutdown come in. */
    const settle = (ok: boolean, resend: Resend): void => {
      if (current.counted) return
      current.counted = true
      if (ok) {
        exported += batch.length
        consecutiveFailures = 0
        if (pauseMs === 0) return
        pauseMs = 0
        announce(options.onResumed)
        return
      }
      consecutiveFailures += 1
      // Shutdown tries each batch once: nothing goes back, and nothing pauses.
      const again =
        resend === 'never' || closed
          ? []
          : batch.filter(item => resend === 'free' || ++item.tries < limits.maxSpanTries)
      dropped += batch.length - again.length
      queue.unshift(...again)
      for (const item of again) queuedBytes += item.size
      dropOldest()
      if (consecutiveFailures >= limits.maxConsecutiveFailures && !closed) pause()
    }
    current.done = new Promise<void>(resolve => {
      const {exporter} = sender
      // A watchdog over the whole batch, in case a result never comes back: a response that trickles, a request that was open
      // while the machine slept, or a connect that never completes (the SDK's own timeout starts only once connected). The
      // three cannot be told apart here, so it costs a try. The request is then cancelled and the next batch waits until the
      // delegate has let go of it.
      const watchdog = setTimeout(() => {
        settle(false, 'counted')
        cancelInFlight().then(resolve, resolve)
      }, limits.requestTimeoutMs + 2_000)
      watchdog.unref()
      try {
        exporter.export(
          batch.map(item => item.span),
          result => {
            clearTimeout(watchdog)
            settle(result.code === 0, resendAfter(result.error))
            // The delegate calls this from inside the promise it keeps in its own in-flight set (`otlp-export-delegate.js`:
            // `this._promiseQueue.pushPromise(this._transport.send(...).then(response => { ...resultCallback(...) }))`), and
            // takes that promise out of the set only AFTER it settles (`bounded-queue-export-promise-handler.js`:
            // `promise.then(popPromise, popPromise)`). Starting the next batch from here would find the set still full and be
            // refused with `Concurrent export limit reached` (a whole batch counted dropped). So the batch is not over until the
            // delegate says nothing is in flight: `forceFlush()` is `Promise.all` over that set, and the set's own removal was
            // registered on the same promise first, so by the time it resolves the entry is gone.
            exporter.forceFlush().then(resolve, resolve)
          },
        )
      } catch {
        clearTimeout(watchdog)
        // The SDK would not take the batch at all: nothing about a second try would differ.
        settle(false, 'never')
        resolve()
      }
    }).finally(() => {
      inFlight = undefined
      if (!closed) schedule()
    })
    inFlight = current
  }

  function schedule(): void {
    if (timer !== undefined || pauseTimer !== undefined || inFlight !== undefined) return
    if (queue.length === 0 || closed) return
    if (queue.length >= limits.maxBatchSpans) {
      startBatch()
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      startBatch()
    }, limits.batchIntervalMs)
    timer.unref()
  }

  /** Hands the SDK a span with the ids the turn model chose, and returns what it ended up with, or undefined. */
  function build(span: ScrubbedSpan): ReadableSpan | undefined {
    const parent =
      span.parentSpanId === undefined
        ? ROOT_CONTEXT
        : trace.setSpanContext(ROOT_CONTEXT, {
            traceId: span.traceId,
            spanId: span.parentSpanId,
            traceFlags: TraceFlags.SAMPLED,
          })
    const links = validSpanLinks(span.links)
    nextTraceId = span.traceId
    nextSpanId = span.spanId
    ended = undefined
    const sdkSpan = tracer.startSpan(
      span.name,
      {
        kind: span.kind === 'client' ? SpanKind.CLIENT : SpanKind.INTERNAL,
        startTime: hrTime(span.startMs),
        attributes: {...span.attributes},
        // Re-checked here: an id the SDK cannot use would otherwise be dropped without a trace.
        ...(links.length === 0
          ? {}
          : {
              links: links.map(link => ({
                context: {traceId: link.traceId, spanId: link.spanId, traceFlags: TraceFlags.SAMPLED},
              })),
            }),
      },
      // Always explicit: an ambient context another library registered in this process must never become a parent.
      parent,
    )
    if (span.status.code === 'error') {
      sdkSpan.setStatus({
        code: SpanStatusCode.ERROR,
        ...(span.status.message === undefined ? {} : {message: span.status.message}),
      })
    }
    for (const event of span.events) sdkSpan.addEvent(event.name, {...event.attributes}, hrTime(event.timeMs))
    // `end` hands the finished span to the processor above, which leaves it in `ended`.
    sdkSpan.end(hrTime(span.endMs))
    const finished = ended
    ended = undefined
    return finished
  }

  function encodedLength(spans: ReadableSpan[]): number {
    const body = JsonTraceSerializer.serializeRequest(spans)
    if (body === undefined) throw new Error('nothing to encode')
    return body.byteLength
  }

  /**
   * The span's own bytes in a request body, exact: the body of a request holding it alone, less the envelope (the resource and the
   * scope, the same for every span). The envelope is derived once, from the first span: a request of one span is `E + a`, of the
   * same span twice `E + 2a + 1` (a comma), so `a` is the difference less one and `E` is what is left. The sum for a batch of n is
   * then `E + (a1 + ... + an) + (n - 1)`, which is what the delegate's serializer produces (pinned by `exporter.test.ts`).
   */
  function spanBytes(readable: ReadableSpan): number {
    const alone = encodedLength([readable])
    if (envelopeBytes === 0) {
      const twice = encodedLength([readable, readable])
      envelopeBytes = alone - (twice - alone - 1)
    }
    return alone - envelopeBytes
  }

  function exportSpan(span: ScrubbedSpan): void {
    try {
      // A full queue refuses the new span, except while failing: then the oldest make room for it.
      if (closed || (consecutiveFailures === 0 && queue.length >= limits.maxQueueSpans)) {
        dropped += 1
        return
      }
      // Sized once, exactly, before it is queued. A span that alone would pass the body limit has its largest content omitted,
      // again and again up to a bound, so the span itself still arrives; one that cannot be brought under is dropped and counted.
      let candidate = span
      for (let attempt = 0; ; attempt += 1) {
        const readable = build(candidate)
        if (readable === undefined) {
          dropped += 1
          return
        }
        const size = spanBytes(readable)
        if (envelopeBytes + size <= limits.maxBatchBytes) {
          const room = consecutiveFailures === 0 ? limits.maxQueueBytes - queuedBytes : limits.maxQueueBytes
          if (size > room) {
            dropped += 1
            return
          }
          queue.push({span: readable, size, tries: 0})
          queuedBytes += size
          dropOldest()
          break
        }
        const trimmed = attempt < MAX_OMISSIONS ? omitLargestContent(candidate) : undefined
        if (trimmed === undefined) {
          dropped += 1
          return
        }
        candidate = trimmed
      }
      schedule()
    } catch {
      dropped += 1
    }
  }

  return {
    export: exportSpan,
    counts,
    drop: (spans = 1) => {
      dropped += spans
    },
    close: async boundMs => {
      closed = true
      // A pause is never waited out: shutdown goes straight to its try.
      clearTimers()
      const deadline = Date.now() + boundMs
      for (;;) {
        // The queue changes as batches settle.
        if (queue.length === 0 && inFlight === undefined) break
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        if (inFlight === undefined) startBatch()
        const waiting = inFlight
        if (waiting === undefined) break
        await Promise.race([waiting.done, sleep(remaining)])
        // Still failing at the limit: that was the try, and the rest is dropped.
        if (consecutiveFailures >= limits.maxConsecutiveFailures) break
      }
      // Whatever is still queued or in flight is cancelled and counted dropped (a request already fully received may still have
      // been accepted: a dropped count is an upper bound, and the Action-mode counts header, which only has exported and
      // dropped, reports it the same way).
      // What this does not cancel: the SDK's retry wait. `retrying-transport.js` holds it as a plain, referenced `setTimeout`
      // (no handle exposed, and the package's exports map allows no deep import to build the transport ourselves), so
      // a host that waits for its event loop to drain stays up until it fires. That timer is bounded by the request timeout
      // (`requestTimeoutMs`, 10 s): the wait is at most 5 s of backoff, or a server-sent `Retry-After` up to the time left of the
      // request. Measured with `Retry-After: 9`: the process exits about 7.4 s after cleanup returns; without it, about 0.5 to
      // 1.1 s. When it fires the headers function above throws, so nothing is sent. OpenCode's server does not wait for it.
      cancelled = true
      sender.cancel()
      if (inFlight !== undefined && !inFlight.counted) {
        dropped += inFlight.size
        inFlight.counted = true
      }
      dropped += queue.length
      queue = []
      queuedBytes = 0
      // Shut the transport down without waiting on a request that is still open.
      await Promise.race([sender.exporter.shutdown().catch(() => {}), sleep(250)])
      return counts()
    },
  }
}

import type {ActionOpenCodeV2Client, OwnershipLedger} from '@fro-bot/runtime'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {Logger} from '../../shared/logger.js'
import type {AttemptObservation, AttemptResult, FailureObservation, TurnEvidence} from './attempt-outcome.js'
import type {ExecutionDeadline} from './execution-deadline.js'
import type {AttemptResultV2} from './live-observation-v2.js'
import type {EventStreamResult, FormAskedResponderV2, PermissionAskedResponderV2} from './streaming-v2.js'
import {createLLMFetchError} from '@fro-bot/runtime'
import {toErrorMessage} from '../../shared/errors.js'
import {reduceAttemptOutcome, shouldRetryFromOutcome} from './attempt-outcome.js'
import {reportDeadlineDiagnosticsV2} from './deadline-diagnostics-v2.js'
import {createDeadlineExceededError} from './execution-deadline.js'
import {createOwnedWorkReconcilerV2} from './reconcile-v2.js'
import {
  ledgerBlocksCompletion,
  observeRootTerminal,
  pollForSessionCompletionObservationV2,
  snapshotFailuresV2,
  waitForAbortableDelay,
  waitForEventProcessorShutdown,
  type PollOptionsV2,
} from './session-poll-v2.js'
import {createShellGraceV2} from './shell-grace-v2.js'
import {createActivityTrackerV2, processEventStreamV2} from './streaming-v2.js'

/**
 * One prompt attempt on OpenCode V2. The pre-send retry constants (`MAX_LLM_RETRIES`, `RETRY_DELAYS_MS`) live here.
 * There is no continuation prompt: a turn that fails after the send is the end of the run.
 *
 * Order, which is what keeps a late connection from losing events: the stream is subscribed by the caller, the event
 * processor starts, and the prompt is sent only after the stream's first `server.connected` frame was read. A stream
 * that never connects fails the attempt with nothing sent (`submit_failed`, retryable `llm_fetch_error`), so the loop
 * sends the original prompt on a fresh stream.
 *
 * Completion is raced between two producers:
 * - the session-wait route (`POST /api/experimental/session/:id/wait`, `packages/server/src/handlers/session.ts:438` →
 *   `Session.wait` → `execution.awaitIdle`, `packages/core/src/session/run-coordinator.ts:166`). It answers 204 once no execution of the session is active, which is also what a prompt
 *   that is not admitted yet looks like (probe P1), and it says nothing about how an execution ended. So it is a hint:
 *   it counts only once the event loop recorded the root's result for the current turn, and otherwise defers to the
 *   poll watchdog.
 * - the poll watchdog (`session-poll-v2.ts`), which reads the same result from the tracker and enforces the
 *   no-activity bound.
 *
 * Release is not decided here. Root idle is not terminal on V2 (a background child's notice starts a second turn), so
 * a successful attempt with a ledger does not stop its event processor: it hands the observation over
 * (`live-observation-v2.ts`) and the release stops it once the directory is confirmed quiet. Until then the same
 * processor keeps rejecting permission asks, cancelling forms and recording the root's turns, including the one a
 * notice starts. Every other result stops it here, as before.
 */

const TERMINAL_GRACE_MS = 500
const TERMINAL_POLL_INTERVAL_MS = 10
const BEFORE_ADMISSION_RETRY_MS = 250
/**
 * Bound on one call of the session-wait route. The route is a long poll: it answers when the session goes idle, which
 * can be far longer than the HTTP client allows (its headers timeout is 300 s, and a request that hits it ends 499 and
 * reads as a transport failure). Each call is therefore cut at this bound and asked again: a long poll that times out
 * with no answer is not an error.
 */
export const WAIT_ROUTE_BOUND_MS = 60_000

export type PromptStartResultV2 = (AttemptResult & {readonly sendUncertain?: boolean}) | null
export type PromptStarterV2 = () => Promise<PromptStartResultV2>

type V2WaitObservation = {readonly kind: 'fallback-to-poll'} | AttemptObservation

export interface RunPromptAttemptV2Options {
  readonly client: ActionOpenCodeV2Client
  readonly sessionId: string
  readonly eventStream: AsyncIterable<unknown>
  readonly startPrompt: PromptStarterV2
  readonly logger: Logger
  readonly deadline?: ExecutionDeadline
  readonly attemptAbortController?: AbortController
  readonly onPermissionAsked?: PermissionAskedResponderV2
  readonly onFormAsked?: FormAskedResponderV2
  readonly onFatal?: (cause: 'session_moved') => void
  readonly ownershipLedger?: OwnershipLedger
  /**
   * The caller can keep the subscription open past this call. A successful attempt then leaves its processor running and
   * returns it as `liveObservation`; the caller must not abort `attemptAbortController` for such a result.
   */
  readonly keepObserving?: boolean
  /** The location the run's shells run in. With a ledger it turns on REST reconciliation of children and shells. */
  readonly directory?: string
  /** The `execution` phase's span: the deadline's diagnostics line is also added to it as an event. */
  readonly traceSpan?: LifecycleSpan
  /** Test seam: poll cadence and the no-activity bound. */
  readonly poll?: Pick<PollOptionsV2, 'initialActivityTimeoutMs' | 'pollIntervalMs' | 'restEveryTicks'>
  /** Test seam: cadence of the live reconcile tick. */
  readonly reconcileIntervalMs?: number
  /** Test seam: the bound on one call of the session-wait route. Defaults to `WAIT_ROUTE_BOUND_MS`. */
  readonly waitBoundMs?: number
}

/** The run's signal plus a bound of its own for one wait call. `expired()` says the bound, not the run, ended it. */
function boundWaitCall(
  parent: AbortSignal,
  ms: number,
): {readonly signal: AbortSignal; readonly expired: () => boolean; readonly release: () => void} {
  const controller = new AbortController()
  let fired = false
  const abortWithParent = (): void => controller.abort()
  if (parent.aborted) controller.abort()
  else parent.addEventListener('abort', abortWithParent, {once: true})
  const timer = setTimeout(() => {
    fired = true
    controller.abort()
  }, ms)
  timer.unref()
  return {
    signal: controller.signal,
    expired: () => fired,
    release: () => {
      clearTimeout(timer)
      parent.removeEventListener('abort', abortWithParent)
    },
  }
}

async function startSessionWaitV2(options: {
  readonly client: ActionOpenCodeV2Client
  readonly sessionId: string
  readonly tracker: ReturnType<typeof createActivityTrackerV2>
  readonly logger: Logger
  readonly signal: AbortSignal
  readonly deadline?: ExecutionDeadline
  readonly ownershipLedger?: OwnershipLedger
  readonly boundMs?: number
}): Promise<V2WaitObservation> {
  const {client, sessionId, tracker, logger, signal, deadline, ownershipLedger, boundMs = WAIT_ROUTE_BOUND_MS} = options
  const delay = async (ms: number): Promise<void> => {
    if (deadline === undefined) await waitForAbortableDelay(ms, signal)
    else await deadline.run(async () => waitForAbortableDelay(ms, signal), 'v2 session wait delay')
  }

  try {
    while (!signal.aborted) {
      const call = boundWaitCall(signal, boundMs)
      let response: Awaited<ReturnType<typeof client.waitSession>>
      try {
        response =
          deadline === undefined
            ? await client.waitSession({sessionId, signal: call.signal})
            : await deadline.run(async () => client.waitSession({sessionId, signal: call.signal}), 'v2 session wait')
      } finally {
        call.release()
      }
      if (!response.success) {
        // Our own bound ending the call with no answer: the long poll simply timed out. Ask again.
        if (response.error.kind === 'aborted' && call.expired() && !signal.aborted) {
          logger.debug('v2 session wait bound elapsed with no answer; asking again', {sessionId, boundMs})
          continue
        }
        // A real failure: an HTTP error status, or a transport failure that was not our bound. Info, not debug, so the
        // switch to polling shows in the Actions log.
        logger.info('v2 session wait failed; relying on the poll watchdog for completion', {
          sessionId,
          error: response.error.kind,
        })
        return {kind: 'fallback-to-poll'}
      }

      // Absorb the gap between the route answering and the event loop catching up. The result must be for the
      // CURRENT turn: a new `execution.started` clears it, so a stale result from an earlier turn cannot pass.
      const graceEnd = Date.now() + TERMINAL_GRACE_MS
      while (tracker.rootTerminal === null && Date.now() < graceEnd && !signal.aborted) {
        await delay(TERMINAL_POLL_INTERVAL_MS)
      }

      if (tracker.rootTerminal !== null) {
        const decided = observeRootTerminal(tracker, logger, ownershipLedger)
        if (decided === null) {
          logger.debug('v2 session wait resolved with a root result but owned work outstanding; deferring to poll', {
            sessionId,
            outstanding: ownershipLedger?.outstanding(),
          })
          return {kind: 'fallback-to-poll'}
        }
        return decided
      }

      if (tracker.rootExecutionStarted) {
        // The root ran and is idle, yet no result arrived: the stream may have missed it. The poll path reads it.
        tracker.idleHintWithoutTerminal = true
        logger.debug('v2 session wait resolved without a root result; deferring to the poll watchdog', {sessionId})
        return {kind: 'fallback-to-poll'}
      }

      // Answered before the prompt was admitted (probe P1): ask again once admission had time to happen.
      await delay(BEFORE_ADMISSION_RETRY_MS)
    }
  } catch (error) {
    logger.debug('v2 session wait threw, relying on the poll watchdog', {sessionId, error: toErrorMessage(error)})
  }
  return {kind: 'fallback-to-poll'}
}

export async function runPromptAttemptV2(options: RunPromptAttemptV2Options): Promise<AttemptResultV2> {
  const {client, sessionId, logger, deadline, ownershipLedger, startPrompt} = options
  const attemptController = options.attemptAbortController ?? new AbortController()
  const eventAbortController = new AbortController()
  const waitAbortController = new AbortController()
  const pollAbortController = new AbortController()
  const eventSignal =
    deadline === undefined
      ? eventAbortController.signal
      : AbortSignal.any([eventAbortController.signal, deadline.signal])
  const pollSignal =
    deadline === undefined ? pollAbortController.signal : AbortSignal.any([pollAbortController.signal, deadline.signal])
  const waitSignal =
    deadline === undefined ? waitAbortController.signal : AbortSignal.any([waitAbortController.signal, deadline.signal])
  const subscriptionSignal =
    deadline === undefined ? attemptController.signal : AbortSignal.any([attemptController.signal, deadline.signal])

  const tracker = createActivityTrackerV2()
  // If the deadline fires while this attempt is still waiting, say what the root was doing: the deadline alone says only
  // that time ran out. Unsubscribed in `finally`, so an attempt that decided, or was handed over, reports nothing.
  const stopDeadlineReport = deadline?.onTimeout(() => {
    reportDeadlineDiagnosticsV2({
      tracker,
      rootSessionId: sessionId,
      logger,
      ...(ownershipLedger === undefined ? {} : {ledger: ownershipLedger}),
      ...(options.traceSpan === undefined ? {} : {traceSpan: options.traceSpan}),
    })
  })
  let eventStreamResult: EventStreamResult = {
    tokens: null,
    model: null,
    cost: null,
    prsCreated: [],
    commitsCreated: [],
    commentsPosted: 0,
    llmError: null,
  }

  const shellGrace = createShellGraceV2({client, logger, directory: options.directory})

  // The net under the stream's notices: a settlement the stream missed must not hold the attempt until its deadline.
  // The tick runs for the whole attempt and the root going idle triggers one pass at once, because that is the moment
  // the ledger is what stands between the run and its result.
  const reconciler =
    ownershipLedger === undefined || options.directory === undefined
      ? null
      : createOwnedWorkReconcilerV2({
          client,
          ledger: ownershipLedger,
          directory: options.directory,
          parentSessionId: sessionId,
          logger,
          holdsShell: shellGrace.isAwaitingNotice,
          ...(options.reconcileIntervalMs === undefined ? {} : {intervalMs: options.reconcileIntervalMs}),
        })

  const snapshotRef: {read: (() => EventStreamResult) | null} = {read: null}
  let markStreamConnected: () => void = () => {}
  const streamConnected = new Promise<void>(resolve => {
    markStreamConnected = resolve
  })

  const eventProcessor = processEventStreamV2({
    stream: options.eventStream,
    sessionId,
    signal: eventSignal,
    logger,
    tracker,
    ...(ownershipLedger === undefined ? {} : {ownershipLedger}),
    ...(options.onPermissionAsked === undefined ? {} : {onPermissionAsked: options.onPermissionAsked}),
    ...(options.onFormAsked === undefined ? {} : {onFormAsked: options.onFormAsked}),
    ...(options.onFatal === undefined ? {} : {onFatal: options.onFatal}),
    exposeSnapshot: snapshot => {
      snapshotRef.read = snapshot
    },
    onStreamConnected: markStreamConnected,
    onRootTerminal: terminal => {
      // eslint-disable-next-line no-void
      if (terminal.kind === 'succeeded') void reconciler?.reconcileNow()
    },
  })
    .then(result => {
      eventStreamResult = result
    })
    .catch((error: unknown) => {
      if (error instanceof Error && error.name !== 'AbortError')
        logger.debug('Event stream error', {error: error.message})
    })

  let eventProcessorShutdown: Promise<void> | null = null
  const stopEventProcessor = async (): Promise<void> => {
    if (eventProcessorShutdown !== null) return eventProcessorShutdown
    attemptController.abort()
    waitAbortController.abort()
    pollAbortController.abort()
    eventAbortController.abort()
    eventProcessorShutdown = waitForEventProcessorShutdown(eventProcessor)
    return eventProcessorShutdown
  }

  // Set when the processor is handed over: the finally block then leaves it running.
  let kept = false
  let sendUncertain = false

  // A failed prompt submission deferred past the early exit below, as a snapshot that joins the single reduction.
  let preservedSubmissionFailure: FailureObservation | null = null

  try {
    const connect = await awaitStreamConnected({
      connected: streamConnected,
      streamEnded: eventProcessor,
      signal: subscriptionSignal,
      deadline,
    })
    if (connect !== 'connected') {
      if (connect === 'deadline') throw createDeadlineExceededError('event stream connection')
      return createStreamNotConnectedResult(connect, logger, sessionId, eventStreamResult.discontinuity)
    }

    const promptStartResult =
      deadline === undefined ? await startPrompt() : await deadline.run(startPrompt, 'prompt submission')
    // Sticky for the rest of the attempt: a prompt that may be running must neither be resent nor trusted to leave the
    // session in a state this run can vouch for, whichever failure the reduction below selects.
    if (promptStartResult?.sendUncertain === true) sendUncertain = true
    if (promptStartResult !== null) {
      if (ledgerBlocksCompletion(ownershipLedger)) {
        if (!promptStartResult.success) {
          preservedSubmissionFailure = {
            source: 'submission',
            message: promptStartResult.error ?? 'Prompt submission failed',
            llmError: promptStartResult.llmError,
          }
        }
        logger.debug('Prompt start result observed but owned work outstanding — deferring completion', {
          sessionId,
          outstanding: ownershipLedger?.outstanding(),
        })
      } else {
        if (!promptStartResult.success) {
          const failures: FailureObservation[] = [
            ...snapshotFailuresV2(tracker),
            {
              source: 'submission',
              message: promptStartResult.error ?? 'Prompt submission failed',
              llmError: promptStartResult.llmError,
            },
          ]
          const turnEvidence: TurnEvidence = {accepted: tracker.firstMeaningfulEventReceived}
          const reduced = reduceAttemptOutcome({settlement: {kind: 'failure-observed'}, failures}, null, turnEvidence)
          stopDeadlineReport?.()
          await stopEventProcessor()
          // Only an accepted turn has real artifacts; otherwise the synthetic result already carries the failure.
          let merged = turnEvidence.accepted ? eventStreamResult : promptStartResult.eventStreamResult
          if (reduced.llmError !== null && merged.llmError?.type !== reduced.llmError.type) {
            merged = {
              ...merged,
              llmError: reduced.llmError,
              classificationPath: reduced.classificationPath ?? merged.classificationPath,
            }
          }
          return {
            success: reduced.success,
            error: reduced.error,
            llmError: reduced.llmError,
            outcome: reduced.outcome,
            shouldRetry: reduced.shouldRetry,
            settlement: reduced.settlement,
            eventStreamResult: merged,
            ...(sendUncertain ? {sendUncertain} : {}),
          }
        }
        return promptStartResult
      }
    }

    const pollObservation = pollForSessionCompletionObservationV2({
      client,
      sessionId,
      signal: pollSignal,
      logger,
      tracker,
      ...(deadline === undefined ? {} : {deadline}),
      ...(ownershipLedger === undefined ? {} : {ownershipLedger}),
      shellGrace,
      ...options.poll,
    })
    const waitObservation = startSessionWaitV2({
      client,
      sessionId,
      tracker,
      logger,
      signal: waitSignal,
      ...(options.waitBoundMs === undefined ? {} : {boundMs: options.waitBoundMs}),
      ...(deadline === undefined ? {} : {deadline}),
      ...(ownershipLedger === undefined ? {} : {ownershipLedger}),
    })

    // An authoritative wait observation wins outright; a `fallback-to-poll` tag defers to the poll observation. Whichever
    // settles first is kept as is: no post-race clock recheck second-guesses it.
    const winning: AttemptObservation = await Promise.race([
      waitObservation.then(async outcome => ('settlement' in outcome ? outcome : pollObservation)),
      pollObservation,
    ])

    // A result is chosen: from here a deadline is not what this attempt was waiting on, whatever the shutdown below takes.
    stopDeadlineReport?.()
    const turnEvidence: TurnEvidence = {accepted: tracker.firstMeaningfulEventReceived}
    const reduced = reduceAttemptOutcome(winning, preservedSubmissionFailure, turnEvidence)

    if (reduced.success && options.keepObserving === true && snapshotRef.read !== null) {
      // The wait and poll producers have decided; only the event processor stays. See the module doc.
      waitAbortController.abort()
      pollAbortController.abort()
      const snapshot = snapshotRef.read
      kept = true
      return {
        success: reduced.success,
        error: reduced.error,
        llmError: reduced.llmError,
        outcome: reduced.outcome,
        shouldRetry: reduced.shouldRetry,
        settlement: reduced.settlement,
        eventStreamResult: snapshot(),
        liveObservation: {
          tracker,
          snapshot,
          stop: async () => {
            await stopEventProcessor()
            return snapshot()
          },
        },
      }
    }

    await stopEventProcessor()
    let merged = eventStreamResult
    if (reduced.llmError !== null && eventStreamResult.llmError?.type !== reduced.llmError.type) {
      merged = {...eventStreamResult, llmError: reduced.llmError}
    }
    return {
      success: reduced.success,
      error: reduced.error,
      llmError: reduced.llmError,
      outcome: reduced.outcome,
      shouldRetry: reduced.shouldRetry,
      settlement: reduced.settlement,
      eventStreamResult: merged,
      ...(sendUncertain ? {sendUncertain} : {}),
    }
  } finally {
    stopDeadlineReport?.()
    reconciler?.dispose()
    if (!kept) await stopEventProcessor()
  }
}

/**
 * How long a new prompt waits for the event stream to announce itself (`server.connected`) before the attempt fails
 * without sending it. The wait is also bounded by the run's execution deadline, whichever comes first.
 */
export const EVENT_STREAM_CONNECT_TIMEOUT_MS = 10_000

export const MAX_LLM_RETRIES = 4
export const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const

export type StreamConnectOutcome = 'connected' | 'stream-ended' | 'timeout' | 'deadline'

/**
 * Waits for the event stream's `server.connected` frame, or for the reason it will not come.
 *
 * `deadline` means the run's time ran out first (the caller rejects as a deadline expiry, like any other
 * deadline-bounded step); `timeout` means the full 10 s passed with time to spare; `stream-ended` means the stream
 * ended, or the attempt was cancelled, first.
 */
export async function awaitStreamConnected(options: {
  readonly connected: Promise<void>
  readonly streamEnded: Promise<unknown>
  readonly signal: AbortSignal
  readonly deadline: ExecutionDeadline | undefined
}): Promise<StreamConnectOutcome> {
  const {connected, streamEnded, signal, deadline} = options
  // Decided before any timer is armed: an expired deadline wins over everything else.
  if (deadline != null && (deadline.signal.aborted || deadline.isExpired() || deadline.remainingMs() <= 0)) {
    return 'deadline'
  }
  if (signal.aborted) return 'stream-ended'
  const remainingMs = deadline?.remainingMs() ?? Number.POSITIVE_INFINITY
  // The timer is the clipped remaining time, not the 10 s cap, when the run has less than 10 s left.
  const clipped = remainingMs < EVENT_STREAM_CONNECT_TIMEOUT_MS
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    const timeout = new Promise<StreamConnectOutcome>(resolve => {
      timer = setTimeout(
        () => {
          resolve(clipped || deadline?.isExpired() === true ? 'deadline' : 'timeout')
        },
        Math.min(EVENT_STREAM_CONNECT_TIMEOUT_MS, remainingMs),
      )
    })
    const aborted = new Promise<StreamConnectOutcome>(resolve => {
      onAbort = () => {
        resolve(deadline?.signal.aborted === true ? 'deadline' : 'stream-ended')
      }
      signal.addEventListener('abort', onAbort, {once: true})
    })
    return await Promise.race([
      connected.then((): StreamConnectOutcome => 'connected'),
      streamEnded.then((): StreamConnectOutcome => 'stream-ended'),
      timeout,
      aborted,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * The attempt result for a stream that did not connect before the prompt. Nothing reached the remote, so it has the
 * shape of a failed prompt submission (`submit_failed`), and it carries the same retryable transport error
 * (`llm_fetch_error`) a transport failure of the submission itself does: the retry loop (`MAX_LLM_RETRIES`, with its
 * backoff bounded by the deadline) then resends the original prompt, and each attempt subscribes a fresh stream.
 * `cause` is the discontinuity recorded when an error ended the stream, if one did; only its name and message are
 * surfaced.
 */
export function createStreamNotConnectedResult(
  reason: 'timeout' | 'stream-ended',
  logger: Logger,
  sessionId: string,
  cause: EventStreamResult['discontinuity'],
): AttemptResult {
  const causeParts = cause?.errorName == null ? undefined : {errorName: cause.errorName, errorMessage: cause.message}
  const detail = causeParts == null ? '' : ` (${causeParts.errorName}: ${causeParts.errorMessage})`
  const message =
    reason === 'timeout'
      ? `Event stream did not connect within ${EVENT_STREAM_CONNECT_TIMEOUT_MS / 1000}s; the prompt was not sent`
      : `Event stream ended before it connected${detail}; the prompt was not sent`
  logger.warning('Event stream did not connect before the prompt', {sessionId, reason, ...causeParts})
  const llmError = createLLMFetchError(message)
  const outcome = 'submit_failed' as const
  return {
    success: false,
    error: message,
    llmError,
    outcome,
    shouldRetry: shouldRetryFromOutcome(outcome),
    settlement: {kind: 'failure-observed'},
    eventStreamResult: {
      tokens: null,
      model: null,
      cost: null,
      prsCreated: [],
      commitsCreated: [],
      commentsPosted: 0,
      llmError,
      classificationPath: 'fallback',
    },
  }
}

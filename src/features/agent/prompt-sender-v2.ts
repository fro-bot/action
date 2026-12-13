import type {ActionOpenCodeV2Client, OwnershipLedger, V2CallError, V2PromptFile} from '@fro-bot/runtime'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {Logger} from '../../shared/logger.js'
import type {AttemptOutcome, AttemptResult} from './attempt-outcome.js'
import type {ExecutionDeadline} from './execution-deadline.js'
import type {AttemptResultV2} from './live-observation-v2.js'
import type {RunPromptAttemptV2Options} from './retry-v2.js'
import type {FormAskedResponderV2, PermissionAskedResponderV2} from './streaming-v2.js'
import {createAgentError, createLLMFetchError} from '@fro-bot/runtime'
import {assertRunNotCancelled} from '../../shared/cancellation.js'
import {shouldRetryFromOutcome} from './attempt-outcome.js'
import {createDeadlineExceededError} from './execution-deadline.js'
import {runPromptAttemptV2} from './retry-v2.js'

/**
 * Prompt submission on OpenCode V2.
 *
 * The V2 prompt carries only text and files (`PromptInput`): the model and agent are properties of the session, set
 * where the session is created or continued (`execution-v2.ts`), not per prompt.
 *
 * A failed call is classified by its kind, never by response text: a transport failure, a 5xx, a 408 or a 429 is the
 * retryable `llm_fetch_error` that the loop resends under `MAX_LLM_RETRIES` (the server answered, so nothing was
 * admitted); an auth failure or another 4xx is not retryable. A transport failure of the POST itself is the exception:
 * it may have been admitted, so it is never resent (`sendUncertain`). The error message names the kind and status only, since a response body can echo prompt text.
 */

function describeCallError(error: V2CallError): string {
  switch (error.kind) {
    case 'auth':
    case 'http':
      return `${error.kind} ${error.status}`
    case 'network':
      return 'network failure'
    case 'parse':
    case 'aborted':
      return error.kind
  }
}

export function isRetryableCallError(error: V2CallError): boolean {
  switch (error.kind) {
    case 'network':
    case 'parse':
      return true
    case 'http':
      return error.status >= 500 || error.status === 408 || error.status === 429
    case 'auth':
    case 'aborted':
      return false
  }
}

export function createSubmissionFailureV2(
  what: string,
  error: V2CallError,
  options: {readonly retryable?: boolean} = {},
): AttemptResult {
  const message = `${what} (${describeCallError(error)})`
  const llmError = (options.retryable ?? isRetryableCallError(error)) ? createLLMFetchError(message) : null
  const outcome: AttemptOutcome = 'submit_failed'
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
      llmError: llmError ?? createAgentError(message),
      classificationPath: llmError === null ? 'unclassified' : 'fallback',
    },
  }
}

export interface SendPromptV2Options {
  readonly client: ActionOpenCodeV2Client
  readonly sessionId: string
  readonly promptText: string
  readonly files?: readonly V2PromptFile[]
  readonly directory: string
  readonly logger: Logger
  readonly deadline?: ExecutionDeadline
  readonly onPermissionAsked?: PermissionAskedResponderV2
  readonly onFormAsked?: FormAskedResponderV2
  readonly onFatal?: (cause: 'session_moved') => void
  readonly ownershipLedger?: OwnershipLedger
  readonly poll?: RunPromptAttemptV2Options['poll']
  /** The `execution` phase's span, for the deadline's diagnostics event. */
  readonly traceSpan?: LifecycleSpan
}

export async function sendPromptToSessionV2(options: SendPromptV2Options): Promise<AttemptResultV2> {
  const {client, sessionId, promptText, files, directory, logger, deadline} = options
  const attemptAbortController = new AbortController()
  // A successful attempt of a run with a ledger keeps its event processor running past its return and says so by
  // returning `liveObservation`: the subscription must then outlive this call, and the release closes it.
  let kept = false
  try {
    const subscriptionSignal =
      deadline === undefined
        ? attemptAbortController.signal
        : AbortSignal.any([attemptAbortController.signal, deadline.signal])
    const subscribe = async () => client.subscribeEvents({directory, signal: subscriptionSignal})
    const subscribed = deadline === undefined ? await subscribe() : await deadline.run(subscribe, 'event subscription')
    if (!subscribed.success) {
      if (subscribed.error.kind === 'aborted' && deadline?.isExpired() === true) {
        throw createDeadlineExceededError('event subscription')
      }
      return createSubmissionFailureV2(
        'OpenCode V2 event subscription failed; the prompt was not sent',
        subscribed.error,
      )
    }

    const startPrompt = async (): Promise<(AttemptResult & {readonly sendUncertain?: boolean}) | null> => {
      // The last point before the POST: after the event subscription and the wait for its `server.connected` frame, both of which
      // can take a while and end after a signal. Throws when the run was cancelled, and nothing is sent.
      assertRunNotCancelled('the prompt')
      const prompted = await client.prompt({
        sessionId,
        text: promptText,
        directory,
        ...(files === undefined || files.length === 0 ? {} : {files}),
        ...(deadline === undefined ? {} : {signal: deadline.signal}),
      })
      if (prompted.success) return null
      if (prompted.error.kind === 'aborted' && deadline?.isExpired() === true) {
        throw createDeadlineExceededError('prompt submission')
      }
      if (prompted.error.kind !== 'network') {
        return createSubmissionFailureV2('OpenCode V2 prompt submission failed', prompted.error)
      }

      // The request may have reached the server and been admitted before the connection failed: a client cannot tell a
      // refused connection from one reset after admission, and Node reports both as a thrown fetch. So any transport
      // failure of the POST is treated as AFTER the send. The prompt is never resent (a duplicate run is worse than a
      // failed one); the run fails and takes the stop path, and its saved state is declined by the caller. A failure
      // BEFORE the send (the event subscription) is a different call and stays retryable. An explicit server answer (a
      // 429, a 5xx, an auth failure) keeps its own classification above.
      logger.error('OpenCode V2 prompt acknowledgment was lost; the prompt may be running, so it is not resent', {
        sessionId,
        error: prompted.error.kind,
      })
      return {
        ...createSubmissionFailureV2('OpenCode V2 prompt acknowledgment was lost; not resent', prompted.error, {
          retryable: false,
        }),
        sendUncertain: true,
      }
    }

    const attempt = await runPromptAttemptV2({
      client,
      sessionId,
      directory,
      eventStream: subscribed.data,
      startPrompt,
      logger,
      attemptAbortController,
      keepObserving: options.ownershipLedger !== undefined,
      ...(deadline === undefined ? {} : {deadline}),
      ...(options.onPermissionAsked === undefined ? {} : {onPermissionAsked: options.onPermissionAsked}),
      ...(options.onFormAsked === undefined ? {} : {onFormAsked: options.onFormAsked}),
      ...(options.onFatal === undefined ? {} : {onFatal: options.onFatal}),
      ...(options.ownershipLedger === undefined ? {} : {ownershipLedger: options.ownershipLedger}),
      ...(options.poll === undefined ? {} : {poll: options.poll}),
      ...(options.traceSpan === undefined ? {} : {traceSpan: options.traceSpan}),
    })
    kept = attempt.liveObservation !== undefined
    return attempt
  } finally {
    if (!kept) attemptAbortController.abort()
  }
}

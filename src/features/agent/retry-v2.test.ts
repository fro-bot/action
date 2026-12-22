/**
 * One V2 prompt attempt: completion is raced between the session-wait route and the poll watchdog, and the wait route
 * is a hint that never completes an attempt by itself (it answers at once for a prompt that is not admitted yet).
 */
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {Logger} from '../../shared/logger.js'
import {createOwnershipLedger, shellLedgerKey} from '@fro-bot/runtime'
import {
  CHILD_SESSION_ID,
  SHELL_ID,
  SHELL_INBOX_ID,
  SHELL_NOTICE_ENQUEUED_FRAME,
  SUBAGENT_NOTICE_ENQUEUED_FRAME,
  SUBAGENT_NOTICE_MESSAGE,
} from '@fro-bot/runtime/event-v2-fixtures'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {createDeadlineExceededError, createExecutionDeadline} from './execution-deadline.js'
import {CONNECTED, createFakeServer, frame, ROOT_SESSION_ID, STARTED, SUCCEEDED} from './execution-v2.fixture.js'
import {createSubmissionFailureV2} from './prompt-sender-v2.js'
import {runPromptAttemptV2} from './retry-v2.js'
import {observeRootTerminal} from './session-poll-v2.js'
import {createActivityTrackerV2} from './streaming-v2.js'

const consoleMock = vi.hoisted(() => ({outputTextContent: vi.fn(), outputToolExecution: vi.fn()}))
vi.mock('../../shared/console.js', () => consoleMock)

/** Yields `items`, then goes silent and ignores every abort, as a stream whose shutdown outlasts the deadline does. */
function silentAfter(items: readonly unknown[]): AsyncIterable<unknown> {
  return {
    [Symbol.asyncIterator]: () => {
      let index = 0
      return {
        next: async () =>
          index < items.length
            ? {value: items[index++], done: false}
            : new Promise<IteratorResult<unknown>>(() => undefined),
        return: async () => ({value: undefined, done: true as const}),
      }
    },
  }
}

async function advance(totalMs: number, stepMs = 100): Promise<void> {
  for (let elapsed = 0; elapsed < totalMs; elapsed += stepMs) await vi.advanceTimersByTimeAsync(stepMs)
}

describe('runPromptAttemptV2', () => {
  let logger: Logger

  beforeEach(() => {
    logger = createMockLogger()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  async function attempt(
    server: ReturnType<typeof createFakeServer>,
    extra: Partial<Parameters<typeof runPromptAttemptV2>[0]> = {},
  ) {
    const attemptAbortController = new AbortController()
    const subscribed = await server.client.subscribeEvents({directory: '/d', signal: attemptAbortController.signal})
    if (!subscribed.success) throw new Error('subscribe failed in test')
    return runPromptAttemptV2({
      client: server.client,
      sessionId: ROOT_SESSION_ID,
      eventStream: subscribed.data,
      startPrompt: async () => {
        const prompted = await server.client.prompt({sessionId: ROOT_SESSION_ID, text: 'go', directory: '/d'})
        return prompted.success ? null : null
      },
      logger,
      attemptAbortController,
      ...extra,
    })
  }

  /** A root that succeeded while a child was still tracked; the child then settles through REST, before its notice. */
  async function succeededThenSettledByRest(extra: Parameters<typeof attempt>[1] = {}) {
    const ledger = createOwnershipLedger()
    ledger.adopt(CHILD_SESSION_ID, 'child')
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(SUCCEEDED)
      },
    })
    const result = attempt(server, {ownershipLedger: ledger, keepObserving: true, ...extra})
    await advance(300)
    ledger.settle(CHILD_SESSION_ID)
    await advance(2_000)
    const outcome = await result
    return {server, ledger, outcome, live: outcome.liveObservation}
  }

  /** A root that succeeded with one shell still listed. Cancelling its job makes the server forget the shell. */
  function finishedRootWithShell(
    options: {
      cancel?: (input: {readonly signal: AbortSignal}) => Promise<unknown>
      extra?: Parameters<typeof attempt>[1]
    } = {},
  ) {
    const ledger = createOwnershipLedger()
    ledger.adopt(shellLedgerKey(SHELL_ID), 'background shell')
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(SUCCEEDED)
      },
    })
    let cancelled = false
    vi.mocked(server.client.listShells).mockImplementation(
      async () => ({success: true, data: cancelled ? [] : [{id: SHELL_ID, status: 'running'}]}) as never,
    )
    const cancelJob = vi.fn(
      options.cancel ??
        (async () => {
          cancelled = true
          return {success: true as const, data: undefined}
        }),
    )
    const deleteShell = vi.fn(async () => ({success: true as const, data: undefined}))
    Object.assign(server.client, {cancelJob, deleteShell})
    let done = false
    const result = attempt(server, {
      ownershipLedger: ledger,
      directory: '/d',
      reconcileIntervalMs: 1_000,
      ...options.extra,
    })
    // eslint-disable-next-line no-void
    void result.then(() => {
      done = true
    })
    return {ledger, server, cancelJob, deleteShell, result, isDone: () => done}
  }

  it('does not complete on a wait that answered before the prompt was admitted; it asks again', async () => {
    // #given the wait route answers at once, and the turn only starts and ends 1s after the prompt
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        setTimeout(() => pipe.push(STARTED), 600)
        setTimeout(() => pipe.push(SUCCEEDED), 1_000)
      },
    })

    // #when
    const result = attempt(server)
    await advance(300)

    // #then nothing completed from the early wait alone
    expect(server.calls.waitSession.mock.calls.length).toBeGreaterThanOrEqual(1)
    await advance(3_000)
    expect(await result).toMatchObject({success: true, outcome: 'completed'})
    // The wait route was asked again after the first early answer.
    expect(server.calls.waitSession.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('completes through the wait route once the root result for the current turn is recorded', async () => {
    // #given the wait resolves after the turn ended
    let release!: () => void
    const waitGate = new Promise<void>(resolve => {
      release = resolve
    })
    const server = createFakeServer({
      waitGate,
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(SUCCEEDED)
      },
    })

    // #when
    const result = attempt(server, {poll: {pollIntervalMs: 60_000}})
    await advance(300)
    release()
    await advance(1_000)

    // #then
    expect(await result).toMatchObject({success: true, settlement: {kind: 'completion-observed'}})
  })

  describe('the session-wait route is bounded and re-issued', () => {
    const WAIT_BOUND_MS = 1_000
    const idle = {success: true, data: undefined} as const
    // Polling is held off so the wait route alone can complete the attempt.
    const pollOff = {pollIntervalMs: 600_000, initialActivityTimeoutMs: 600_000}

    it('re-issues a wait that outlives its bound; the next wait answers and completion follows', async () => {
      // #given a first wait that never answers (as the 300 s client timeout would end it) and a turn that ends after it
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          setTimeout(() => pipe.push(SUCCEEDED), 1_500)
        },
        waitResponder: async (call, signal) => {
          if (call > 1) return idle
          await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), {once: true}))
          return {success: false, error: {kind: 'aborted'}}
        },
      })

      // #when
      const result = attempt(server, {poll: pollOff, waitBoundMs: WAIT_BOUND_MS})
      await advance(WAIT_BOUND_MS + 200)

      // #then the bound ended the first call and the wait was asked again, with no fallback to polling
      expect(server.calls.waitSession.mock.calls.length).toBeGreaterThanOrEqual(2)
      await advance(3_000)
      expect(await result).toMatchObject({success: true, settlement: {kind: 'completion-observed'}})
      expect(logger.info).not.toHaveBeenCalledWith(
        expect.stringContaining('relying on the poll watchdog'),
        expect.anything(),
      )
    })

    it('hands each wait call its own signal, cut at the bound', async () => {
      // #given a wait that records whether its signal aborted
      const aborted: boolean[] = []
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          setTimeout(() => pipe.push(SUCCEEDED), 2_500)
        },
        waitResponder: async (call, signal) => {
          if (call > 2) return idle
          await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), {once: true}))
          aborted.push(signal?.aborted === true)
          return {success: false, error: {kind: 'aborted'}}
        },
      })

      // #when two bounds elapse
      const result = attempt(server, {poll: pollOff, waitBoundMs: WAIT_BOUND_MS})
      await advance(2 * WAIT_BOUND_MS + 500)

      // #then both calls were cut by their own bound and the wait was asked a third time
      expect(aborted).toEqual([true, true])
      expect(server.calls.waitSession.mock.calls.length).toBeGreaterThanOrEqual(3)
      await advance(3_000)
      expect(await result).toMatchObject({success: true})
    })

    it.each([
      ['an HTTP error status', {kind: 'http', status: 500}],
      ['a transport failure that is not our bound', {kind: 'network', message: 'socket hang up'}],
    ] as const)('falls back to polling on %s, and says so at info', async (_label, error) => {
      // #given a wait that fails for real
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
        },
        waitResponder: async () => ({success: false, error}),
      })

      // #when
      const result = attempt(server, {waitBoundMs: WAIT_BOUND_MS})
      await advance(2_000)

      // #then the poll watchdog completes the attempt, and the switch is visible in the Actions log
      expect(await result).toMatchObject({success: true, outcome: 'completed'})
      expect(logger.info).toHaveBeenCalledWith(
        expect.stringContaining('relying on the poll watchdog'),
        expect.objectContaining({error: error.kind}),
      )
      expect(server.calls.waitSession).toHaveBeenCalledTimes(1)
    })
  })

  it('reports a failed root turn with its classified error', async () => {
    // #given
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(
          frame('session.execution.failed', {
            sessionID: ROOT_SESSION_ID,
            error: {type: 'provider.quota', message: 'out of credit', status: 402},
          }),
        )
      },
    })

    // #when
    const result = attempt(server)
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({
      success: false,
      outcome: 'turn_failed_terminal',
      llmError: {type: 'quota_exceeded'},
    })
  })

  it('treats an interrupt it did not send as a failed turn, not a success', async () => {
    // #given
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(frame('session.execution.interrupted', {sessionID: ROOT_SESSION_ID, reason: 'shutdown'}))
      },
    })

    // #when
    const result = attempt(server)
    await advance(2_000)

    // #then
    const outcome = await result
    expect(outcome.success).toBe(false)
    expect(outcome.settlement.kind).toBe('cancelled')
  })

  it('reads the result from the persisted session state when the stream missed it', async () => {
    // #given the root ran (its start was seen), the stream then dropped, and the persisted state says succeeded
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        setTimeout(() => pipe.end(), 200)
      },
    })
    server.getSession.mockResolvedValue({success: true, data: {outcome: 'succeeded'}})

    // #when
    const result = attempt(server, {poll: {restEveryTicks: 1}})
    await advance(10_000)

    // #then
    const outcome = await result
    expect(outcome).toMatchObject({success: true})
    expect(outcome.eventStreamResult.discontinuity).toBeDefined()
  })

  it("does not accept the previous run's persisted outcome when the root was never seen running", async () => {
    // #given a continued session whose last outcome is "succeeded", and a stream that connected and then died silently
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        setTimeout(() => pipe.end(), 100)
      },
    })
    server.getSession.mockResolvedValue({success: true, data: {outcome: 'succeeded'}})

    // #when
    const result = attempt(server, {poll: {restEveryTicks: 1, initialActivityTimeoutMs: 3_000}})
    await advance(10_000)

    // #then the watchdog ends it as a failure instead of trusting the stale outcome
    const outcome = await result
    expect(outcome.success).toBe(false)
    expect(outcome.settlement.kind).toBe('watchdog')
  })

  it('defers completion while owned work is outstanding and completes once it settles', async () => {
    // #given
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'child')
    const server = createFakeServer({
      onPrompt: (_, pipe) => {
        pipe.push(STARTED)
        pipe.push(SUCCEEDED)
      },
    })

    // #when
    const result = attempt(server, {ownershipLedger: ledger})
    await advance(3_000)
    let settledEarly = false
    // eslint-disable-next-line no-void
    void result.then(() => {
      settledEarly = true
    })
    await advance(100)

    // #then
    expect(settledEarly).toBe(false)

    // #when the child settles
    ledger.settle('ses_child')
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({success: true})
  })

  describe('background work that outlives the root turn', () => {
    // The captured notices, addressed to the run's root (the fixtures were captured against other sessions).
    const childNotice = frame('session.inbox.enqueued', {
      ...(SUBAGENT_NOTICE_ENQUEUED_FRAME.data as object),
      sessionID: ROOT_SESSION_ID,
    })
    const shellNotice = frame('session.inbox.enqueued', {
      ...SHELL_NOTICE_ENQUEUED_FRAME.data,
      sessionID: ROOT_SESSION_ID,
    })
    const delivered = (inboxID: string) => frame('session.inbox.delivered', {sessionID: ROOT_SESSION_ID, inboxID})

    async function completesOnlyAfterTheTriggeredTurn(
      ledgerKey: string,
      notice: ReturnType<typeof frame>,
      inboxId: string,
    ) {
      // #given a root that succeeded while a background job still ran
      const ledger = createOwnershipLedger()
      ledger.adopt(ledgerKey, 'background work')
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
          setTimeout(() => pipe.push(notice), 1_000)
          setTimeout(() => pipe.push(delivered(inboxId)), 3_000)
          setTimeout(() => pipe.push(STARTED), 3_100)
          setTimeout(() => pipe.push(SUCCEEDED), 4_000)
        },
      })
      let done = false

      // #when the job's notice lands: the ledger is settled, but the notice still owes the root a turn
      const result = attempt(server, {ownershipLedger: ledger})
      // eslint-disable-next-line no-void
      void result.then(() => {
        done = true
      })
      await advance(2_500)

      // #then the first idle is not terminal, and neither is a settled ledger
      expect(ledger.isDrainComplete()).toBe(true)
      expect(done).toBe(false)

      // #when the notice is delivered and the turn it started runs
      await advance(900)
      expect(done).toBe(false)
      await advance(1_500)

      // #then the attempt completes on that turn's own success
      return result
    }

    it('waits for the turn a background child notice triggers before completing', async () => {
      const outcome = await completesOnlyAfterTheTriggeredTurn(
        CHILD_SESSION_ID,
        childNotice,
        SUBAGENT_NOTICE_MESSAGE.id,
      )

      expect(outcome).toMatchObject({success: true, settlement: {kind: 'completion-observed'}})
    })

    it('waits for the turn a background shell notice triggers before completing', async () => {
      const outcome = await completesOnlyAfterTheTriggeredTurn(shellLedgerKey(SHELL_ID), shellNotice, SHELL_INBOX_ID)

      expect(outcome).toMatchObject({success: true, settlement: {kind: 'completion-observed'}})
    })

    it('settles a child whose notice the stream missed from the REST view when the root goes idle', async () => {
      // #given a child that is a finished direct child of the root, and no notice on the stream
      const ledger = createOwnershipLedger()
      ledger.adopt(CHILD_SESSION_ID, 'child')
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
        },
      })
      vi.mocked(server.client.session.list).mockResolvedValue({
        data: [{id: CHILD_SESSION_ID, parentID: ROOT_SESSION_ID, time: {updated: 1}}],
      })

      // #when
      const result = attempt(server, {ownershipLedger: ledger, directory: '/d', reconcileIntervalMs: 600_000})
      await advance(2_000)

      // #then
      expect(ledger.snapshot().map(entry => entry.state)).toEqual(['settled'])
      expect(await result).toMatchObject({success: true})
    })

    it('settles a background shell that is gone from the shell list when the root goes idle', async () => {
      // #given a shell the server no longer lists and no longer knows
      const ledger = createOwnershipLedger()
      ledger.adopt(shellLedgerKey(SHELL_ID), 'background shell')
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
        },
      })

      // #when
      const result = attempt(server, {ownershipLedger: ledger, directory: '/d', reconcileIntervalMs: 600_000})
      await advance(2_000)

      // #then
      expect(vi.mocked(server.client.listShells)).toHaveBeenCalled()
      expect(ledger.snapshot().map(entry => entry.state)).toEqual(['settled'])
      expect(await result).toMatchObject({success: true})
    })

    it('keeps waiting on a shell the server still lists as running', async () => {
      // #given
      const ledger = createOwnershipLedger()
      ledger.adopt(shellLedgerKey(SHELL_ID), 'background shell')
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
        },
      })
      vi.mocked(server.client.listShells).mockResolvedValue({
        success: true,
        data: [{id: SHELL_ID, status: 'running'}],
      } as never)
      let done = false

      // #when
      const result = attempt(server, {ownershipLedger: ledger, directory: '/d', reconcileIntervalMs: 1_000})
      // eslint-disable-next-line no-void
      void result.then(() => {
        done = true
      })
      await advance(8_000)

      // #then
      expect(done).toBe(false)
      expect(ledger.outstanding()).toBe(1)

      // cleanup: let the attempt end through its own stop so the test leaves no pending timers
      ledger.settle(shellLedgerKey(SHELL_ID))
      await advance(2_000)
      await result
    })
  })

  describe('a background shell that outlives the grace', () => {
    const TEN_MINUTES = 600_000
    const notice = frame('session.inbox.enqueued', {...SHELL_NOTICE_ENQUEUED_FRAME.data, sessionID: ROOT_SESSION_ID})

    it('is cancelled after ten minutes, and the run completes on the turn its notice starts', async () => {
      // #given
      const {server, cancelJob, result, isDone} = finishedRootWithShell()

      // #when the grace is not over yet
      await advance(TEN_MINUTES - 2_000, 1_000)

      // #then
      expect(cancelJob).not.toHaveBeenCalled()

      // #when it is
      await advance(4_000, 500)

      // #then one cancel by job id, and the log names the shell
      expect(cancelJob).toHaveBeenCalledTimes(1)
      expect(cancelJob).toHaveBeenCalledWith(expect.objectContaining({jobId: SHELL_ID}))
      expect(logger.warning).toHaveBeenCalledWith(
        expect.stringContaining('Cancelling background shells'),
        expect.objectContaining({shellIds: [SHELL_ID]}),
      )

      // #when the reconcile pass finds the shell gone (404) before the notice reaches the stream
      await advance(10_000, 500)

      // #then it does not settle the entry, so the old result is not taken
      expect(isDone()).toBe(false)

      // #when the notice wakes the root and that turn ends
      const pipe = server.pipes[0]
      pipe?.push(notice)
      pipe?.push(frame('session.inbox.delivered', {sessionID: ROOT_SESSION_ID, inboxID: SHELL_INBOX_ID}))
      pipe?.push(STARTED)
      await advance(60_000, 1_000)
      expect(isDone()).toBe(false)
      pipe?.push(SUCCEEDED)
      await advance(2_000)

      // #then
      expect(await result).toMatchObject({success: true, settlement: {kind: 'completion-observed'}})
      expect(cancelJob).toHaveBeenCalledTimes(1)
    })

    it('completes on the root result when no notice for the cancelled shell arrives', async () => {
      // #given
      const {ledger, deleteShell, result, isDone} = finishedRootWithShell()
      await advance(TEN_MINUTES + 2_000, 1_000)

      // #when the notice wait is not over yet
      await advance(25_000, 500)

      // #then
      expect(isDone()).toBe(false)

      // #when it is
      await advance(10_000, 500)

      // #then
      expect(await result).toMatchObject({success: true, settlement: {kind: 'completion-observed'}})
      expect(deleteShell).toHaveBeenCalledWith(expect.objectContaining({directory: '/d', shellId: SHELL_ID}))
      expect(ledger.isDrainComplete()).toBe(true)
      expect(logger.warning).toHaveBeenCalledWith(
        expect.stringContaining('No notice for a cancelled background shell'),
        expect.objectContaining({shellIds: [SHELL_ID]}),
      )
    })
  })

  it('does not complete early when one of two cancelled shells reports first', async () => {
    // #given two shells the server forgets on cancel, cancelled together
    const second = shellLedgerKey('sh_second')
    const {ledger, server, cancelJob, deleteShell, result, isDone} = finishedRootWithShell()
    ledger.adopt(second, 'background shell')
    vi.mocked(server.client.listShells).mockImplementation(async () => {
      const listed = cancelJob.mock.calls.length > 0 ? [] : [SHELL_ID, 'sh_second']
      return {success: true, data: listed.map(id => ({id, status: 'running'}))} as never
    })
    await advance(602_000, 1_000)
    expect(cancelJob).toHaveBeenCalledTimes(2)

    // #when the first notice arrives, and the second shell's entry then settles from the server's lists
    const pipe = server.pipes[0]
    pipe?.push(frame('session.inbox.enqueued', {...SHELL_NOTICE_ENQUEUED_FRAME.data, sessionID: ROOT_SESSION_ID}))
    await advance(40_000, 500)

    // #then the root is owed a turn, so the old success is not taken
    expect(ledger.isDrainComplete()).toBe(true)
    expect(isDone()).toBe(false)

    // #when that turn runs
    pipe?.push(frame('session.inbox.delivered', {sessionID: ROOT_SESSION_ID, inboxID: SHELL_INBOX_ID}))
    pipe?.push(STARTED)
    await advance(40_000, 500)
    expect(isDone()).toBe(false)
    pipe?.push(SUCCEEDED)
    await advance(2_000)

    // #then
    expect(await result).toMatchObject({success: true})
    expect(deleteShell).not.toHaveBeenCalled()
  })

  it('settles a cancelled shell from the server lists once its hold ends, when the stream is lost', async () => {
    // #given a cancel that worked, and then no more events
    const {ledger, server, deleteShell, result, isDone} = finishedRootWithShell()
    await advance(602_000, 1_000)
    server.pipes[0]?.end()

    // #when the hold on the entry is not over
    await advance(20_000, 500)

    // #then
    expect(isDone()).toBe(false)

    // #when it is
    await advance(15_000, 500)

    // #then
    expect(await result).toMatchObject({success: true})
    expect(ledger.isDrainComplete()).toBe(true)
    expect(deleteShell).not.toHaveBeenCalled()
  })

  it('ends promptly when the execution deadline expires while a cancel request is in flight', async () => {
    // #given a cancel that ends only when its signal does, and a deadline just past the grace
    const {cancelJob, result, isDone} = finishedRootWithShell({
      cancel: async ({signal}) =>
        new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({success: false, error: {kind: 'aborted'}}), {once: true})
        }),
      extra: {deadline: createExecutionDeadline(602_000, logger)},
    })

    // #when
    await advance(601_000, 500)
    expect(cancelJob).toHaveBeenCalledTimes(1)
    expect(isDone()).toBe(false)
    await advance(2_000, 500)

    // #then well before the request's own 5 s bound
    expect(isDone()).toBe(true)
    expect(await result).toMatchObject({success: false, outcome: 'timeout'})
  })

  describe('the event observation outlives a successful attempt', () => {
    const noticeEnqueued = frame('session.inbox.enqueued', {
      ...(SUBAGENT_NOTICE_ENQUEUED_FRAME.data as object),
      sessionID: ROOT_SESSION_ID,
    })
    const noticeDelivered = frame('session.inbox.delivered', {
      sessionID: ROOT_SESSION_ID,
      inboxID: SUBAGENT_NOTICE_MESSAGE.id,
    })
    const askedFrame = frame('permission.asked', {
      id: 'per_notice_turn',
      sessionID: ROOT_SESSION_ID,
      action: 'bash',
      resources: ['rm -rf /'],
    })
    const noticeText = frame('session.text.ended', {
      sessionID: ROOT_SESSION_ID,
      assistantMessageID: 'msg_notice_turn',
      ordinal: 0,
      text: 'The background child reported: all green.',
    })

    it('hands the processor over instead of stopping it, so the subscription stays open', async () => {
      // #given / #when
      const {outcome, live} = await succeededThenSettledByRest()

      // #then the observation rides on the result itself
      expect(outcome).toMatchObject({success: true})
      expect(live).toBeDefined()
      await live?.stop()
    })

    it('does not hand over when the caller cannot keep the subscription, or when the attempt failed', async () => {
      // #given a caller that did not ask to keep observing
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
        },
      })

      // #when
      const result = attempt(server, {ownershipLedger: createOwnershipLedger()})
      await advance(2_000)

      // #then
      const outcome = await result
      expect(outcome).toMatchObject({success: true})
      expect(outcome.liveObservation).toBeUndefined()
    })

    it('records a failed turn the notice starts after the attempt returned, so the last turn decides', async () => {
      // #given
      const {server, live} = await succeededThenSettledByRest()

      // #when a notice turn runs and fails
      const pipe = server.pipes.at(-1)
      pipe?.push(noticeEnqueued)
      pipe?.push(noticeDelivered)
      pipe?.push(STARTED)
      pipe?.push(
        frame('session.execution.failed', {
          sessionID: ROOT_SESSION_ID,
          error: {type: 'provider.quota', message: 'out of credit', status: 402},
        }),
      )
      await advance(200)
      const result = await live?.stop()

      // #then
      expect(live?.tracker.rootTerminal).toEqual({kind: 'failed'})
      expect(result?.llmError).toMatchObject({type: 'quota_exceeded'})
    })

    it('still rejects a permission ask the notice turn raises', async () => {
      // #given
      const onPermissionAsked = vi.fn(async () => undefined)
      const {server, live} = await succeededThenSettledByRest({onPermissionAsked})

      // #when the notice turn asks for a permission after the attempt returned
      const pipe = server.pipes.at(-1)
      pipe?.push(noticeEnqueued)
      pipe?.push(STARTED)
      pipe?.push(askedFrame)
      await advance(200)
      await live?.stop()

      // #then
      expect(onPermissionAsked).toHaveBeenCalledWith(
        expect.objectContaining({requestId: 'per_notice_turn', sessionId: ROOT_SESSION_ID}),
      )
    })

    it("streams the text of a notice turn that succeeds, and ends on that turn's success", async () => {
      // #given
      consoleMock.outputTextContent.mockClear()
      const {server, live} = await succeededThenSettledByRest()

      // #when
      const pipe = server.pipes.at(-1)
      pipe?.push(noticeEnqueued)
      pipe?.push(noticeDelivered)
      pipe?.push(STARTED)
      pipe?.push(noticeText)
      pipe?.push(SUCCEEDED)
      await advance(200)
      await live?.stop()

      // #then the later turn's text was written, after the first turn's, and the root ended succeeded
      expect(consoleMock.outputTextContent).toHaveBeenCalledWith('The background child reported: all green.')
      expect(live?.tracker.rootTerminal).toEqual({kind: 'succeeded'})
    })
  })

  it('ends a turn that never shows activity as a watchdog failure', async () => {
    // #given a stream that connects and stays silent
    const server = createFakeServer({})

    // #when
    const result = attempt(server, {poll: {initialActivityTimeoutMs: 2_000}})
    await advance(5_000)

    // #then
    const outcome = await result
    expect(outcome.success).toBe(false)
    expect(outcome.settlement.kind).toBe('watchdog')
  })

  it('settles as a deadline when the shared deadline expires mid-turn', async () => {
    // #given
    const deadline = createExecutionDeadline(2_000, logger)
    const server = createFakeServer({onPrompt: (_, pipe) => pipe.push(STARTED)})

    // #when
    const result = attempt(server, {deadline})
    await advance(5_000)

    // #then
    const outcome = await result
    expect(outcome.success).toBe(false)
    expect(outcome.settlement.kind).toBe('deadline')
    deadline.dispose()
    expect(createDeadlineExceededError('x').name).toBe('DeadlineExceededError')
  })

  describe('what the deadline line says about the run', () => {
    const CANARY = 'CANARY-delta-text-77d1'
    const childNotice = frame('session.inbox.enqueued', {
      ...(SUBAGENT_NOTICE_ENQUEUED_FRAME.data as object),
      sessionID: ROOT_SESSION_ID,
    })
    const diagnosticsCalls = () =>
      vi.mocked(logger.warning).mock.calls.filter(([message]) => message === 'Execution deadline diagnostics')
    const spanWith = () => {
      const addEvent = vi.fn()
      return {addEvent, span: {addEvent} as unknown as LifecycleSpan}
    }

    it('names a compaction that started and never ended, right after the timeout line', async () => {
      // #given a root that began a turn and then a background compaction summary that never answers
      const deadline = createExecutionDeadline(2_000, logger)
      const {addEvent, span} = spanWith()
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(frame('session.text.delta', {sessionID: ROOT_SESSION_ID, ordinal: 0, delta: CANARY}))
          pipe.push(frame('session.compaction.started', {sessionID: ROOT_SESSION_ID, reason: 'auto'}))
        },
      })

      // #when the deadline fires
      const result = attempt(server, {deadline, traceSpan: span})
      await advance(5_000)
      await result

      // #then one diagnostics line follows the timeout line and says what the root was doing
      const warnings = vi.mocked(logger.warning).mock.calls.map(([message]) => message)
      expect(warnings.indexOf('Execution deadline diagnostics')).toBe(warnings.indexOf('Execution timeout reached') + 1)
      expect(diagnosticsCalls()).toHaveLength(1)
      expect(diagnosticsCalls()[0]?.[1]).toMatchObject({
        waitingOn: ['execution-not-ended'],
        rootRunning: true,
        compaction: {state: 'started-not-ended', open: [{role: 'root', reason: 'auto'}]},
      })
      const events = (diagnosticsCalls()[0]?.[1]?.recentEvents as {type: string}[]).map(event => event.type)
      expect(events.slice(-3)).toEqual([
        'session.execution.started',
        'session.text.delta',
        'session.compaction.started',
      ])
      expect(JSON.stringify(vi.mocked(logger.warning).mock.calls)).not.toContain(CANARY)
      // The same facts reach the trace as one event on the span.
      expect(addEvent).toHaveBeenCalledOnce()
      expect(addEvent.mock.calls[0]?.[0]).toBe('deadline.diagnostics')
      expect(addEvent.mock.calls[0]?.[1]).toMatchObject({'fro_bot.compaction': 'started-not-ended'})
      deadline.dispose()
    })

    it('says what a succeeded root was still waiting on: an owed notice turn, a queued item and outstanding children', async () => {
      // #given a root that succeeded, then a completion notice was queued for it, with another child still running
      const deadline = createExecutionDeadline(2_000, logger)
      const ledger = createOwnershipLedger()
      ledger.adopt(CHILD_SESSION_ID, 'noticed child')
      ledger.adopt('ses_stillRunning222222', `label ${CANARY}`)
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
          setTimeout(() => pipe.push(childNotice), 500)
        },
      })

      // #when
      const result = attempt(server, {deadline, ownershipLedger: ledger})
      await advance(5_000)
      await result

      // #then
      expect(diagnosticsCalls()).toHaveLength(1)
      expect(diagnosticsCalls()[0]?.[1]).toMatchObject({
        waitingOn: ['execution-not-ended', 'notice-turn-owed', 'inbox-queued', 'owned-work-outstanding'],
        rootTerminal: null,
        turnOwed: true,
        queuedInbox: {count: 1},
        outstanding: {count: 1, entries: [{kind: 'child', session: '222222', state: 'outstanding'}]},
      })
      expect(JSON.stringify(diagnosticsCalls())).not.toContain(CANARY)
      deadline.dispose()
    })

    it('logs nothing of the kind when the run finishes before the deadline', async () => {
      // #given a normal turn that ends well inside the deadline
      const deadline = createExecutionDeadline(600_000, logger)
      const {addEvent, span} = spanWith()
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(frame('session.compaction.started', {sessionID: ROOT_SESSION_ID, reason: 'auto'}))
          pipe.push(frame('session.compaction.ended', {sessionID: ROOT_SESSION_ID, reason: 'auto'}))
          pipe.push(SUCCEEDED)
        },
      })

      // #when
      const result = attempt(server, {deadline, traceSpan: span})
      await advance(2_000)
      expect(await result).toMatchObject({success: true})
      deadline.dispose()
      await advance(1_000)

      // #then
      expect(diagnosticsCalls()).toHaveLength(0)
      expect(logger.warning).not.toHaveBeenCalledWith('Execution timeout reached', expect.anything())
      expect(addEvent).not.toHaveBeenCalled()
    })

    it('emits no stall diagnostic for a result chosen before the deadline, even if the shutdown outlasts it', async () => {
      // #given a root that succeeded at once, and a stream that will not shut down for 2 s, past a 1.5 s deadline
      const deadline = createExecutionDeadline(1_500, logger)
      const {addEvent, span} = spanWith()
      const server = createFakeServer({})

      // #when
      const result = attempt(server, {
        deadline,
        traceSpan: span,
        eventStream: silentAfter([CONNECTED, STARTED, SUCCEEDED]),
      })
      await advance(5_000)

      // #then the result stands, and the deadline that fired during the shutdown explained nothing
      expect(await result).toMatchObject({success: true, settlement: {kind: 'completion-observed'}})
      expect(logger.warning).toHaveBeenCalledWith('Execution timeout reached', expect.anything())
      expect(diagnosticsCalls()).toHaveLength(0)
      expect(addEvent).not.toHaveBeenCalled()
      deadline.dispose()
    })

    it('emits none either for a prompt submission that failed first, while the stream shuts down past the deadline', async () => {
      // #given a prompt the server refuses, and a stream that will not shut down before the 1.5 s deadline
      const deadline = createExecutionDeadline(1_500, logger)
      const {addEvent, span} = spanWith()
      const server = createFakeServer({})

      // #when
      const result = attempt(server, {
        deadline,
        traceSpan: span,
        eventStream: silentAfter([CONNECTED]),
        startPrompt: async () => createSubmissionFailureV2('refused', {kind: 'http', status: 400}),
      })
      await advance(5_000)

      // #then
      expect(await result).toMatchObject({success: false, outcome: 'submit_failed'})
      expect(diagnosticsCalls()).toHaveLength(0)
      expect(addEvent).not.toHaveBeenCalled()
      deadline.dispose()
    })

    it('stops reporting once the attempt has handed its observation over, even if the clock then reaches the deadline', async () => {
      // #given a successful attempt that keeps observing, and a deadline nobody disposed
      const deadline = createExecutionDeadline(3_000, logger)
      const {addEvent, span} = spanWith()
      const ledger = createOwnershipLedger()
      const server = createFakeServer({
        onPrompt: (_, pipe) => {
          pipe.push(STARTED)
          pipe.push(SUCCEEDED)
        },
      })
      const result = attempt(server, {deadline, traceSpan: span, ownershipLedger: ledger, keepObserving: true})
      await advance(1_000)
      const outcome = await result
      expect(outcome.liveObservation).toBeDefined()

      // #when the deadline later fires
      await advance(5_000)

      // #then the timeout line is the deadline's own; this attempt adds nothing
      expect(diagnosticsCalls()).toHaveLength(0)
      expect(addEvent).not.toHaveBeenCalled()
      await outcome.liveObservation?.stop()
    })
  })
})

describe('observeRootTerminal', () => {
  const logger = createMockLogger()

  it('is null before a root result and for a success that owned work still blocks', () => {
    // #given
    const tracker = createActivityTrackerV2()
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'child')

    // #when / #then
    expect(observeRootTerminal(tracker, logger)).toBeNull()
    tracker.rootTerminal = {kind: 'succeeded'}
    expect(observeRootTerminal(tracker, logger, ledger)).toBeNull()
    expect(observeRootTerminal(tracker, logger)?.settlement.kind).toBe('completion-observed')
  })

  it('defers a success while a completion notice is queued, unless the stream is known to have lost events', () => {
    // #given
    const tracker = createActivityTrackerV2()
    tracker.rootTerminal = {kind: 'succeeded'}
    tracker.queuedNoticeInboxIds.add('msg_1')

    // #when / #then
    expect(observeRootTerminal(tracker, logger)).toBeNull()
    tracker.streamBlind = true
    expect(observeRootTerminal(tracker, logger)?.settlement.kind).toBe('completion-observed')
  })

  it('lets an accepted terminal provider failure win without a root result', () => {
    // #given
    const tracker = createActivityTrackerV2()
    tracker.terminalProviderError = {type: 'provider_auth_error', message: 'x', retryable: false}

    // #when / #then
    expect(observeRootTerminal(tracker, logger)?.settlement.kind).toBe('failure-observed')
  })
})

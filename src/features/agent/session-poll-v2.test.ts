import type {ActionOpenCodeV2Client, RemoteOpenCodeV2Client} from '@fro-bot/runtime'
import {createOwnershipLedger, shellLedgerKey} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMockLogger} from '../../shared/test-helpers.js'
import {createExecutionDeadline} from './execution-deadline.js'
import {
  observeRootTerminal,
  pollForSessionCompletionObservationV2,
  waitForEventProcessorShutdown,
} from './session-poll-v2.js'
import {createShellGraceV2} from './shell-grace-v2.js'
import {createActivityTrackerV2} from './streaming-v2.js'

const ROOT = 'ses_root'

interface Deferred<T> {
  readonly promise: Promise<T>
  readonly resolve: (value: T) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => {
    resolve = done
  })
  return {promise, resolve}
}

function client(overrides: {
  active?: () => Promise<Record<string, unknown>>
  outcome?: () => Promise<{success: true; data: {outcome: string | null}}>
}): RemoteOpenCodeV2Client {
  return {
    session: {active: vi.fn(overrides.active ?? (async () => ({})))},
    getSession: vi.fn(overrides.outcome ?? (async () => ({success: true as const, data: {outcome: 'succeeded'}}))),
  } as unknown as RemoteOpenCodeV2Client
}

const FAST = {pollIntervalMs: 5, restEveryTicks: 1}

/** A tracker for a root that ran, went idle, and whose wait route said so without a result: REST is trusted. */
function idleRoot() {
  const tracker = createActivityTrackerV2()
  tracker.firstMeaningfulEventReceived = true
  tracker.rootExecutionStarted = true
  tracker.idleHintWithoutTerminal = true
  return tracker
}

describe('pollForSessionCompletionObservationV2', () => {
  it('does not accept the previous turn persisted success in the gap between a queued notice and the next turn', async () => {
    // #given an idle root whose persisted outcome is the old turn's success, and a notice queued for it
    const tracker = idleRoot()
    tracker.queuedNoticeInboxIds.add('msg_notice')
    tracker.turnOwed = true
    const controller = new AbortController()
    const api = client({})

    // #when the poll runs through many ticks with the notice still waiting for its turn
    const poll = pollForSessionCompletionObservationV2({
      client: api,
      sessionId: ROOT,
      signal: controller.signal,
      logger: createMockLogger(),
      tracker,
      ...FAST,
    })
    await new Promise(resolve => setTimeout(resolve, 120))
    controller.abort()
    const observation = await poll

    // #then nothing authorized completion: the old success was not read back, and the poll ended only on the abort
    expect(tracker.rootTerminal).toBeNull()
    expect(observation.settlement.kind).toBe('cancelled')
  })

  it('accepts the persisted result once the owed turn has run and ended', async () => {
    // #given the same root, with the notice turn started and finished
    const tracker = idleRoot()
    tracker.turnOwed = true
    const controller = new AbortController()
    const poll = pollForSessionCompletionObservationV2({
      client: client({}),
      sessionId: ROOT,
      signal: controller.signal,
      logger: createMockLogger(),
      tracker,
      ...FAST,
    })
    await new Promise(resolve => setTimeout(resolve, 40))

    // #when the owed turn starts (the fence lifts) and its result is the persisted one
    tracker.turnOwed = false
    tracker.rootRevision += 1
    const observation = await poll

    // #then
    expect(observation.settlement.kind).toBe('completion-observed')
  })

  it('discards a persisted success read that was pending when execution restarted', async () => {
    // #given two inactive reads, so the poll asks for the persisted outcome, and that request stays pending
    const tracker = idleRoot()
    const outcomeRead = deferred<{success: true; data: {outcome: string | null}}>()
    let activeCalls = 0
    const api = client({
      // Reads after the restart see the root running again.
      active: async () => {
        activeCalls += 1
        return activeCalls <= 2 ? {} : {[ROOT]: {type: 'running'}}
      },
      outcome: async () => outcomeRead.promise,
    })
    const controller = new AbortController()
    const poll = pollForSessionCompletionObservationV2({
      client: api,
      sessionId: ROOT,
      signal: controller.signal,
      logger: createMockLogger(),
      tracker,
      pollIntervalMs: 5,
      restEveryTicks: 1,
    })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect(api.getSession).toHaveBeenCalledTimes(1)

    // #when execution restarts while that read is pending, then the read comes back with the OLD turn's success
    tracker.rootRunning = true
    tracker.rootRevision += 1
    tracker.rootTerminal = null
    outcomeRead.resolve({success: true, data: {outcome: 'succeeded'}})
    await new Promise(resolve => setTimeout(resolve, 60))
    controller.abort()
    const observation = await poll

    // #then the old success never became the run's result
    expect(tracker.rootTerminal).toBeNull()
    expect(observation.settlement.kind).toBe('cancelled')
  })

  it('needs fresh inactive reads after execution restarts before it trusts the persisted outcome', async () => {
    // #given one inactive read already counted for the old turn
    const tracker = idleRoot()
    let reads = 0
    const api = client({
      active: async () => {
        reads += 1
        return {}
      },
    })
    const controller = new AbortController()
    const poll = pollForSessionCompletionObservationV2({
      client: api,
      sessionId: ROOT,
      signal: controller.signal,
      logger: createMockLogger(),
      tracker,
      pollIntervalMs: 20,
      restEveryTicks: 1,
    })
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(reads).toBe(1)

    // #when execution restarts, so the next inactive read is the first of the new generation
    tracker.rootRevision += 1
    await new Promise(resolve => setTimeout(resolve, 25))

    // #then the second read since the start of the poll did not complete it
    expect(tracker.rootTerminal).toBeNull()
    controller.abort()
    await poll
  })
})

describe('observeRootTerminal', () => {
  it('defers a recorded success while a notice-triggered turn is owed, unless the stream is known to have lost events', () => {
    // #given a success on the tracker and a turn owed with nothing queued (the notice was delivered to the idle root)
    const tracker = createActivityTrackerV2()
    tracker.rootTerminal = {kind: 'succeeded'}
    tracker.turnOwed = true
    const logger = createMockLogger()

    // #when / #then
    expect(observeRootTerminal(tracker, logger)).toBeNull()
    tracker.streamBlind = true
    expect(observeRootTerminal(tracker, logger)?.settlement.kind).toBe('completion-observed')
  })

  it('does not defer a failure for an owed turn: a run that ended badly keeps its result', () => {
    // #given
    const tracker = createActivityTrackerV2()
    tracker.rootTerminal = {kind: 'failed'}
    tracker.turnOwed = true

    // #when / #then
    expect(observeRootTerminal(tracker, createMockLogger())?.settlement.kind).toBe('failure-observed')
  })
})

describe('the grace for a finished root that only background shells hold', () => {
  const SHELL = 'sh_job'
  const CHILD = 'ses_child'
  const GRACE = 600_000

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  const accepted = async () => ({success: true, data: undefined})

  function finishedRoot(
    cancel: () => Promise<unknown> = accepted,
    remove: (input: {readonly signal: AbortSignal}) => Promise<unknown> = accepted,
  ) {
    const tracker = createActivityTrackerV2()
    tracker.firstMeaningfulEventReceived = true
    tracker.rootTerminal = {kind: 'succeeded'}
    const ledger = createOwnershipLedger()
    ledger.adopt(shellLedgerKey(SHELL), 'background shell')
    const cancelJob = vi.fn(cancel)
    const deleteShell = vi.fn(remove)
    const api = {cancelJob, deleteShell} as unknown as ActionOpenCodeV2Client
    const logger = createMockLogger()
    const controller = new AbortController()
    const run = async (deadlineMs?: number) =>
      pollForSessionCompletionObservationV2({
        client: api,
        sessionId: ROOT,
        signal: controller.signal,
        logger,
        tracker,
        ownershipLedger: ledger,
        shellGrace: createShellGraceV2({client: api, directory: '/d', logger}),
        ...(deadlineMs === undefined ? {} : {deadline: createExecutionDeadline(deadlineMs, logger)}),
      })
    return {tracker, ledger, cancelJob, deleteShell, logger, controller, run}
  }

  it('does not start while a subagent entry is outstanding, and starts when it settles', async () => {
    // #given a shell and a child both unsettled
    const {ledger, cancelJob, controller, run} = finishedRoot()
    ledger.adopt(CHILD, 'child')
    const poll = run()

    // #when
    await vi.advanceTimersByTimeAsync(2 * GRACE)

    // #then
    expect(cancelJob).not.toHaveBeenCalled()

    // #when the child settles, the grace starts from here
    ledger.settle(CHILD)
    await vi.advanceTimersByTimeAsync(GRACE - 2_000)
    expect(cancelJob).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)

    // #then
    expect(cancelJob).toHaveBeenCalledTimes(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it.each([
    ['a turn is owed', (tracker: ReturnType<typeof createActivityTrackerV2>) => (tracker.turnOwed = true)],
    [
      'a notice is queued',
      (tracker: ReturnType<typeof createActivityTrackerV2>) => tracker.queuedNoticeInboxIds.add('msg_n'),
    ],
    [
      'the root is running again',
      (tracker: ReturnType<typeof createActivityTrackerV2>) => (tracker.rootTerminal = null),
    ],
  ])('does not run while %s, and restarts from zero afterwards', async (_name, disturb) => {
    // #given most of a grace already spent
    const {tracker, cancelJob, controller, run} = finishedRoot()
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE - 60_000)

    // #when the condition breaks for longer than the rest of it
    disturb(tracker)
    await vi.advanceTimersByTimeAsync(GRACE)
    expect(cancelJob).not.toHaveBeenCalled()
    tracker.turnOwed = false
    tracker.queuedNoticeInboxIds.clear()
    tracker.rootTerminal = {kind: 'succeeded'}
    await vi.advanceTimersByTimeAsync(GRACE - 2_000)

    // #then nothing of the earlier time counted
    expect(cancelJob).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(cancelJob).toHaveBeenCalledTimes(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it('restarts when a whole turn ran between two looks', async () => {
    // #given
    const {tracker, cancelJob, controller, run} = finishedRoot()
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE - 60_000)

    // #when the root moved and is succeeded again before the next tick
    tracker.rootRevision += 2
    await vi.advanceTimersByTimeAsync(120_000)

    // #then
    expect(cancelJob).not.toHaveBeenCalled()
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it('starts again for a shell it has not seen, so that one gets the full grace', async () => {
    // #given most of a grace spent on the first shell
    const {ledger, cancelJob, controller, run} = finishedRoot()
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE - 60_000)

    // #when a second one appears
    ledger.adopt(shellLedgerKey('sh_new'), 'background shell')
    await vi.advanceTimersByTimeAsync(GRACE - 2_000)

    // #then
    expect(cancelJob).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(3_000)
    expect(cancelJob).toHaveBeenCalledTimes(2)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it('looks again at the ledger after a delete, so a child adopted meanwhile keeps the other shells', async () => {
    // #given one shell cancelled without a notice, its delete held open, and a second shell that joined after the cancel
    let release: (() => void) | undefined
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    const {ledger, cancelJob, deleteShell, controller, run} = finishedRoot(accepted, async () => {
      await held
      return {success: true}
    })
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE + 1_000)
    ledger.adopt(shellLedgerKey('sh_second'), 'background shell')
    await vi.advanceTimersByTimeAsync(35_000)
    expect(deleteShell).toHaveBeenCalledTimes(1)

    // #when the second shell's grace runs out while the delete is pending, and a child is adopted before it answers
    await vi.advanceTimersByTimeAsync(GRACE)
    ledger.adopt(CHILD, 'child')
    release?.()
    await vi.advanceTimersByTimeAsync(5_000)

    // #then
    expect(cancelJob).toHaveBeenCalledTimes(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  const failedCancel = async () => ({success: false, error: {kind: 'network'}})

  it.each([
    ['is still running', 60_000],
    ['ran between two looks', 0],
  ])('after a failed cancel, deletes nothing when a new root turn %s', async (_name, turnMs) => {
    // #given a cancel that failed, its notice wait not over
    const {tracker, ledger, cancelJob, deleteShell, controller, run} = finishedRoot(failedCancel)
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE + 1_000)
    expect(cancelJob).toHaveBeenCalledTimes(1)

    // #when something else wakes the root, past the end of that wait
    tracker.rootTerminal = null
    tracker.rootRevision += 1
    await vi.advanceTimersByTimeAsync(turnMs)
    tracker.rootTerminal = {kind: 'succeeded'}
    tracker.rootRevision += 1
    await vi.advanceTimersByTimeAsync(GRACE - 2_000)

    // #then the shell is neither deleted nor settled, and has a whole new grace
    expect(deleteShell).not.toHaveBeenCalled()
    expect(ledger.outstanding()).toBe(1)
    expect(cancelJob).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(3_000)
    expect(cancelJob).toHaveBeenCalledTimes(2)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it('after a failed cancel, deletes nothing once the event stream is lost', async () => {
    // #given a cancel that failed, its notice wait not over
    const {tracker, ledger, cancelJob, deleteShell, controller, run} = finishedRoot(failedCancel)
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE + 1_000)

    // #when
    tracker.streamBlind = true
    await vi.advanceTimersByTimeAsync(GRACE)

    // #then
    expect(deleteShell).not.toHaveBeenCalled()
    expect(ledger.outstanding()).toBe(1)
    expect(cancelJob).toHaveBeenCalledTimes(1)
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it('cancels nothing once the event stream is lost', async () => {
    // #given a succeeded root with two shells, most of the grace spent
    const {tracker, ledger, cancelJob, controller, run} = finishedRoot()
    ledger.adopt(shellLedgerKey('sh_second'), 'background shell')
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE - 60_000)

    // #when the cached success can no longer be updated
    tracker.streamBlind = true
    await vi.advanceTimersByTimeAsync(GRACE)

    // #then
    expect(cancelJob).not.toHaveBeenCalled()
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it('keeps the time when one of the shells finishes', async () => {
    // #given two shells, most of the grace spent
    const {ledger, cancelJob, controller, run} = finishedRoot()
    ledger.adopt(shellLedgerKey('sh_quick'), 'background shell')
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE - 60_000)

    // #when
    ledger.settle(shellLedgerKey('sh_quick'))
    await vi.advanceTimersByTimeAsync(61_000)

    // #then
    expect(cancelJob).toHaveBeenCalledTimes(1)
    expect(cancelJob).toHaveBeenCalledWith(expect.objectContaining({jobId: SHELL}))
    controller.abort()
    await vi.advanceTimersByTimeAsync(1_000)
    await poll
  })

  it('cancels nothing for a shell that finishes in time', async () => {
    // #given
    const {ledger, cancelJob, run} = finishedRoot()
    const poll = run()
    await vi.advanceTimersByTimeAsync(GRACE - 2_000)

    // #when
    ledger.settle(shellLedgerKey(SHELL))
    await vi.advanceTimersByTimeAsync(2_000)

    // #then
    expect((await poll).settlement.kind).toBe('completion-observed')
    expect(cancelJob).not.toHaveBeenCalled()
  })

  it('leaves the execution deadline to win when it is closer', async () => {
    // #given
    const {cancelJob, run} = finishedRoot()
    const poll = run(60_000)

    // #when
    await vi.advanceTimersByTimeAsync(61_000)

    // #then
    expect((await poll).settlement.kind).toBe('deadline')
    expect(cancelJob).not.toHaveBeenCalled()
  })

  const failures: [string, () => Promise<unknown>][] = [
    ['a network error', async () => ({success: false, error: {kind: 'network'}})],
    ['a 404', async () => ({success: false, error: {kind: 'http', status: 404}})],
    ['a 500', async () => ({success: false, error: {kind: 'http', status: 500}})],
    [
      'a thrown request',
      async () => {
        throw new Error('socket hang up')
      },
    ],
  ]

  it.each(failures)('deletes the shell after the notice wait when the cancel is %s', async (_name, cancel) => {
    // #given
    const {logger, cancelJob, deleteShell, run} = finishedRoot(cancel)
    const poll = run()

    // #when the notice wait is not over
    await vi.advanceTimersByTimeAsync(GRACE + 25_000)
    expect(deleteShell).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(10_000)

    // #then
    expect((await poll).settlement.kind).toBe('completion-observed')
    expect(cancelJob).toHaveBeenCalledTimes(1)
    expect(deleteShell).toHaveBeenCalledWith(expect.objectContaining({directory: '/d', shellId: SHELL}))
    expect(logger.warning).toHaveBeenCalledWith('Background shell cancel failed', expect.anything())
  })

  it.each(failures)('completes all the same when the delete is %s', async (_name, remove) => {
    // #given
    const {logger, deleteShell, run} = finishedRoot(accepted, remove)
    const poll = run()

    // #when
    await vi.advanceTimersByTimeAsync(GRACE + 35_000)

    // #then
    expect((await poll).settlement.kind).toBe('completion-observed')
    expect(deleteShell).toHaveBeenCalledTimes(1)
    expect(logger.warning).toHaveBeenCalledWith('Background shell delete failed', expect.anything())
  })

  it('cuts a delete that never answers at its own timeout', async () => {
    // #given `AbortSignal.timeout` on the fake clock, and a delete that ends only when its signal does
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(), ms)
      return controller.signal
    })
    const {run} = finishedRoot(
      accepted,
      async ({signal}) =>
        new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({success: false, error: {kind: 'aborted'}}), {once: true})
        }),
    )
    const poll = run()

    // #when
    await vi.advanceTimersByTimeAsync(GRACE + 40_000)

    // #then
    expect((await poll).settlement.kind).toBe('completion-observed')
    timeout.mockRestore()
  })
})

describe('waitForEventProcessorShutdown', () => {
  it('resolves when processor completes quickly', async () => {
    // #given
    const processor = Promise.resolve()

    // #when / #then
    await expect(waitForEventProcessorShutdown(processor, 5000)).resolves.toBeUndefined()
  })

  it('resolves after timeout when processor hangs', async () => {
    // #given
    const processor = new Promise<void>(() => {
      // intentionally never resolves
    })
    vi.useFakeTimers()

    // #when
    const start = Date.now()
    const waitPromise = waitForEventProcessorShutdown(processor, 100)
    await vi.advanceTimersByTimeAsync(150)
    await waitPromise
    const elapsed = Date.now() - start
    vi.useRealTimers()

    // #then
    expect(elapsed).toBeGreaterThanOrEqual(90)
    expect(elapsed).toBeLessThan(1000)
  })
})

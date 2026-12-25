import type {CoordinationConfig} from '@fro-bot/runtime'
import type {RunTask} from './run.js'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
/* eslint-disable perfectionist/sort-imports -- ./test-helpers.js must import before any real module
   it mocks, to register vi.mock() side effects before those modules are evaluated */
import {
  buildMockRunState,
  CHANNEL_ID,
  makeBinding,
  makeDefaultConcurrency,
  makeDefaultQueue,
  makeDeps,
  makeMessage,
  makePendingTask,
  makeStopOpencodeFn,
  mockRunOpenCodeCoreV2,
  mockRuntime,
  setupHappyPath,
} from './test-helpers.js'
import * as promptModule from './prompt.js'
import * as runCoreModule from './run-core-shared.js'
/* eslint-enable perfectionist/sort-imports */

// ---------------------------------------------------------------------------
// Quarantine: a run whose server stop cannot be confirmed holds the lock/slot/heartbeat until a later stop is
// confirmed or the bounded hold window elapses, plus the quarantine-FAILED-transition-failure retry behavior.
// ---------------------------------------------------------------------------

describe('quarantine after an unconfirmed server stop', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('an unconfirmed stop skips heartbeat.stop, releaseLock, and hand-off entirely', async () => {
    // #given — a failed run whose server stop cannot be confirmed. setupHappyPath's heartbeat.stop/releaseLock/
    // handoff would all fire immediately after a confirmed stop; only the unconfirmed one holds them back.
    const {runMention} = await import('./run.js')
    const {RunCoreError} = runCoreModule
    const stopFn = vi.fn().mockResolvedValue({
      success: true,
      data: {runEtag: 'run-etag-after-heartbeat', lockEtag: 'lock-etag-after-heartbeat', runState: buildMockRunState()},
    })
    setupHappyPath({stop: stopFn})
    mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'Session error: LLM quota exceeded'))

    const sharedConcurrency = makeDefaultConcurrency()
    const queue = makeDefaultQueue()
    const deps = makeDeps({concurrency: sharedConcurrency, queue, stopOpencode: makeStopOpencodeFn('unconfirmed')})
    const message = makeMessage()

    // #when
    await runMention(message, makeBinding(), deps)

    // #then — heartbeat is never stopped: the lease must keep renewing so the reservation
    // cannot silently lapse via TTL expiry while owned background work is unconfirmed.
    expect(stopFn).not.toHaveBeenCalled()

    // #and — the repository lock is never released.
    expect(mockRuntime.releaseLock).not.toHaveBeenCalled()

    // #and — the concurrency slot is never released, and no queued task is started on it.
    const releaseFn = sharedConcurrency.release as ReturnType<typeof vi.fn>
    expect(releaseFn).not.toHaveBeenCalled()
    expect(mockRunOpenCodeCoreV2).toHaveBeenCalledOnce() // only this run — no hand-off dispatch

    // #and — the run still reports failure (never success): a FAILED transition still lands.
    const transitionPhases = mockRuntime.transitionRun.mock.calls.map((c: unknown[]) => c[4] as string)
    expect(transitionPhases).toContain('FAILED')
  })

  it('a quarantined run does not hand off to a queued task even though one is waiting', async () => {
    // #given — a second task is queued for the same channel; without the quarantine gate,
    // the outer handoff finally would start it on the still-held slot.
    const {runMention} = await import('./run.js')
    const {RunCoreError} = runCoreModule
    setupHappyPath()
    mockRunOpenCodeCoreV2.mockRejectedValueOnce(new RunCoreError('stream-ended', 'stream closed'))

    const sharedConcurrency = makeDefaultConcurrency()
    const queue = makeDefaultQueue()
    const pendingMessage = makeMessage()
    const pendingDeps = makeDeps({concurrency: sharedConcurrency, queue})
    const pendingTask: RunTask = makePendingTask(pendingMessage, makeBinding(), pendingDeps)
    // Bounded to one-shot (mockReturnValueOnce + mockReturnValue(undefined)): this stub feeds
    // a hand-off that this test asserts must NOT happen. If quarantine ever regresses into
    // handing off the slot, an unbounded stub here would make takeNext keep returning a task
    // forever, so the run loop would spin until the worker dies of heap exhaustion — the
    // regression would surface as a hang/OOM, not a failed assertion. Bounding it means a
    // regression fails fast and clearly instead of silently looping.
    ;(queue.takeNext as ReturnType<typeof vi.fn>).mockReturnValueOnce(pendingTask).mockReturnValue(undefined)

    const deps = makeDeps({concurrency: sharedConcurrency, queue, stopOpencode: makeStopOpencodeFn('unconfirmed')})
    const message = makeMessage()

    // #when
    await runMention(message, makeBinding(), deps)

    // LOAD-BEARING FLUSH — do not delete. A correctly-quarantined run never even calls
    // queue.takeNext (the outer finally's quarantine gate is synchronous and skips hand-off
    // entirely before runMention resolves), so there is nothing to settle in the passing
    // case. But the hand-off dispatch this test guards against (`void
    // executeWorkOnHeldSlot(nextTask)` in run.ts's outer finally) is fire-and-forget from
    // runMention's perspective: if quarantine ever regresses and the gate is skipped, that
    // promise chain (ensureClone → readyz → acquireLock → ACK/EXECUTING transitions →
    // runOpenCodeCoreV2) is still queued on the microtask queue the instant runMention
    // resolves — nowhere near far enough along to have called runOpenCodeCoreV2 a second
    // time yet. A bare assertion right after `await runMention(...)` would therefore pass
    // whether or not the hand-off actually happened, which is exactly the defect this test
    // exists to catch. Flushing across a macrotask boundary (setImmediate) drains the
    // microtask queue fully first, so the assertions below observe the settled state
    // instead of an artificially-early snapshot. The sibling test in 'bounded quarantine
    // hold' below sidesteps this by using fake timers + advanceTimersByTimeAsync, which
    // pumps microtasks as a side effect — this test uses real timers, so it needs an
    // explicit flush instead.
    await new Promise<void>(resolve => {
      setImmediate(resolve)
    })

    // #then — runOpenCodeCoreV2 was called exactly once: the queued task was never started.
    expect(mockRunOpenCodeCoreV2).toHaveBeenCalledOnce()
    const releaseFn = sharedConcurrency.release as ReturnType<typeof vi.fn>
    expect(releaseFn).not.toHaveBeenCalled()
  })

  it('a failed run whose server stop is confirmed behaves exactly as before — heartbeat stops, lock releases, hand-off proceeds', async () => {
    // #given — regression guard: the new quarantine branch must not swallow the ordinary
    // failure path for every other RunCoreError.
    const {runMention} = await import('./run.js')
    const {RunCoreError} = runCoreModule
    const stopFn = vi.fn().mockResolvedValue({
      success: true,
      data: {runEtag: 'run-etag-after-heartbeat', lockEtag: 'lock-etag-after-heartbeat', runState: buildMockRunState()},
    })
    setupHappyPath({stop: stopFn})
    mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'Session error: LLM quota exceeded'))

    const deps = makeDeps()
    const message = makeMessage()

    // #when
    await runMention(message, makeBinding(), deps)

    // #then
    expect(stopFn).toHaveBeenCalledOnce()
    expect(mockRuntime.releaseLock).toHaveBeenCalledOnce()
    const releaseFn = deps.concurrency.release as ReturnType<typeof vi.fn>
    expect(releaseFn).toHaveBeenCalledWith(CHANNEL_ID)
  })

  describe('bounded quarantine hold', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('a quarantined run keeps holding the lock and slot for the duration of the hold window (complement of the deadlock)', async () => {
      // #given — this is the load-bearing complement: without a bound, nothing would ever
      // release these resources. Advancing time short of the window must still change nothing.
      vi.useFakeTimers()
      const {runMention, QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')
      const {RunCoreError} = runCoreModule
      const stopFn = vi.fn().mockResolvedValue({
        success: true,
        data: {
          runEtag: 'run-etag-after-heartbeat',
          lockEtag: 'lock-etag-after-heartbeat',
          runState: buildMockRunState(),
        },
      })
      setupHappyPath({stop: stopFn})
      mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'Session error: LLM quota exceeded'))

      const sharedConcurrency = makeDefaultConcurrency()
      const queue = makeDefaultQueue()
      const deps = makeDeps({concurrency: sharedConcurrency, queue, stopOpencode: makeStopOpencodeFn('unconfirmed')})
      const message = makeMessage()

      // #when — the run settles (quarantined) and time advances short of the hold window.
      await runMention(message, makeBinding(), deps)
      await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS - 1_000)

      // #then — still held: no premature release, exactly what the barrier exists to prevent.
      expect(stopFn).not.toHaveBeenCalled()
      expect(mockRuntime.releaseLock).not.toHaveBeenCalled()
      const releaseFn = sharedConcurrency.release as ReturnType<typeof vi.fn>
      expect(releaseFn).not.toHaveBeenCalled()
    })

    it('a quarantined run stops renewing after the hold window and releases the concurrency slot — becoming recoverable without an operator or restart', async () => {
      // #given
      vi.useFakeTimers()
      const {runMention, QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')
      const {RunCoreError} = runCoreModule
      const stopFn = vi.fn().mockResolvedValue({
        success: true,
        data: {
          runEtag: 'run-etag-after-heartbeat',
          lockEtag: 'lock-etag-after-heartbeat',
          runState: buildMockRunState(),
        },
      })
      setupHappyPath({stop: stopFn})
      mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'Session error: LLM quota exceeded'))

      const sharedConcurrency = makeDefaultConcurrency()
      const queue = makeDefaultQueue()
      const deps = makeDeps({concurrency: sharedConcurrency, queue, stopOpencode: makeStopOpencodeFn('unconfirmed')})
      const message = makeMessage()

      // #when — the run settles quarantined, then the full hold window elapses.
      await runMention(message, makeBinding(), deps)
      await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS + 1_000)

      // #then — the heartbeat is stopped (the lease stops renewing) and the concurrency slot
      // is released: the gateway's capacity is not burned forever.
      expect(stopFn).toHaveBeenCalledOnce()
      const releaseFn = sharedConcurrency.release as ReturnType<typeof vi.fn>
      expect(releaseFn).toHaveBeenCalledWith(CHANNEL_ID)

      // #and — the repo lock is still never force-released directly by this module; it is
      // left to decay via its own lease TTL now that the heartbeat has stopped renewing it.
      expect(mockRuntime.releaseLock).not.toHaveBeenCalled()
    })

    it('a quarantined run hands the freed slot to a queued task once the hold window elapses', async () => {
      // #given — a second task is queued for the same channel.
      vi.useFakeTimers()
      const {runMention, QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')
      const {RunCoreError} = runCoreModule
      setupHappyPath()
      mockRunOpenCodeCoreV2.mockRejectedValueOnce(new RunCoreError('stream-ended', 'stream closed'))

      const sharedConcurrency = makeDefaultConcurrency()
      const queue = makeDefaultQueue()
      const pendingMessage = makeMessage()
      const pendingDeps = makeDeps({concurrency: sharedConcurrency, queue})
      const pendingTask: RunTask = makePendingTask(pendingMessage, makeBinding(), pendingDeps)
      ;(queue.takeNext as ReturnType<typeof vi.fn>).mockReturnValueOnce(pendingTask).mockReturnValue(undefined)

      const deps = makeDeps({concurrency: sharedConcurrency, queue, stopOpencode: makeStopOpencodeFn('unconfirmed')})
      const message = makeMessage()

      // #when
      await runMention(message, makeBinding(), deps)
      expect(mockRunOpenCodeCoreV2).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS + 1_000)

      // #then — the queued task started on the freed slot, and once IT finishes
      // draining with an empty queue, the slot is released exactly once.
      expect(mockRunOpenCodeCoreV2).toHaveBeenCalledTimes(2)
      const releaseFn = sharedConcurrency.release as ReturnType<typeof vi.fn>
      expect(releaseFn).toHaveBeenCalledExactlyOnceWith(CHANNEL_ID)
    })

    it('after the quarantine FAILED transition succeeds, no further conditional write (transitionRun or releaseLock) occurs before the hold window elapses', async () => {
      // #given — pins the invariant behind removing the dead `runEtag = quarantineResult.data.etag`
      // assignments: the quarantine path performs exactly one terminal write (the FAILED
      // transition itself) and then nothing else touches the coordination store until the
      // bounded hold window elapses. If a future change adds a conditional write here, it
      // would reach for a captured etag that is now stale/absent — this test catches the
      // extra write landing at all, independent of which etag it used.
      vi.useFakeTimers()
      const {runMention, QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')
      const {RunCoreError} = runCoreModule
      setupHappyPath()
      mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'Session error: LLM quota exceeded'))

      const deps = makeDeps({stopOpencode: makeStopOpencodeFn('unconfirmed')})
      const message = makeMessage()

      // #when — the run settles quarantined, then time advances past the hold window.
      await runMention(message, makeBinding(), deps)
      await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS + 1_000)

      // #then — exactly the three writes the ordinary path makes on its way into quarantine
      // (ACKNOWLEDGED, EXECUTING, the quarantine FAILED transition) and nothing else — neither
      // a synchronous extra write in the quarantine branch nor a deferred one from the bounded-
      // release callback once the hold window elapses. Exact-sequence assertion (not just a
      // count) so an extra write is caught regardless of where in the sequence it lands.
      const transitionPhases = mockRuntime.transitionRun.mock.calls.map((c: unknown[]) => c[4] as string)
      expect(transitionPhases).toEqual(['ACKNOWLEDGED', 'EXECUTING', 'FAILED'])
      expect(mockRuntime.releaseLock).not.toHaveBeenCalled()
    })
  })

  describe('quarantine FAILED transition failure — record must not silently stay unquarantined', () => {
    it('retries the FAILED (quarantine) transition with a fresh etag after a conditional-write conflict', async () => {
      // #given — the first quarantine FAILED write 412s (e.g. a heartbeat tick landed a write
      // in between); a re-read returns a fresh etag and the retry succeeds.
      const {runMention} = await import('./run.js')
      const {RunCoreError} = runCoreModule
      const executingState = buildMockRunState({phase: 'EXECUTING'})
      const failedState = buildMockRunState({phase: 'FAILED', details: {quarantined: true}})
      // The run id is generated per run; the stored record must be this run's for the retry to be allowed.
      const getObjectMock = vi.fn(async () => ({
        success: true as const,
        data: {
          data: JSON.stringify({...executingState, run_id: String(mockRuntime.transitionRun.mock.calls.at(-1)?.[3])}),
          etag: 'fresh-etag-after-quarantine-412',
        },
      }))
      const coordinationConfig = {
        storeAdapter: {upload: vi.fn(), download: vi.fn(), list: vi.fn(), getObject: getObjectMock},
        storeConfig: {enabled: true, bucket: 'test', region: 'us-east-1', prefix: 'state'},
        lockTtlSeconds: 900,
        heartbeatIntervalMs: 30_000,
        staleThresholdMs: 60_000,
        pendingStaleThresholdMs: 30 * 60_000,
      } as unknown as CoordinationConfig

      mockRuntime.acquireLock.mockResolvedValue({
        success: true as const,
        data: {acquired: true as const, outcome: 'acquired' as const, etag: 'lock-etag-v1', holder: null},
      })
      mockRuntime.releaseLock.mockResolvedValue({success: true as const, data: undefined})
      mockRuntime.createRun.mockResolvedValue({success: true as const, data: {etag: 'run-etag-v1'}})
      let failedAttempts = 0
      mockRuntime.transitionRun.mockImplementation(async (..._args: unknown[]) => {
        const phase = _args[4] as string
        if (phase === 'FAILED') {
          failedAttempts += 1
          if (failedAttempts === 1) {
            return {success: false as const, error: new Error('quarantine FAILED conditional write conflict')}
          }
          return {success: true as const, data: {etag: 'failed-etag-v2', state: failedState}}
        }
        return {success: true as const, data: {etag: 'admit-etag', state: executingState}}
      })
      mockRuntime.createHeartbeatController.mockReturnValue({
        start: vi.fn(),
        stop: vi.fn().mockResolvedValue({
          success: true,
          data: {runEtag: 'run-etag-after-heartbeat', lockEtag: 'lock-etag-after-heartbeat', runState: failedState},
        }),
        isRunning: false,
      })
      vi.mocked(promptModule.buildDiscordPrompt).mockReturnValue('Repository: acme/widget\n\ndo the thing')
      mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'quota exceeded'))

      const deps = makeDeps({coordinationConfig, stopOpencode: makeStopOpencodeFn('unconfirmed')})
      const message = makeMessage()

      // #when — must not throw despite the initial 412.
      await expect(runMention(message, makeBinding(), deps)).resolves.toBeUndefined()

      // #then — two FAILED attempts observed: the initial 412 and the retry with a fresh etag.
      expect(failedAttempts).toBe(2)
      const failedCalls = mockRuntime.transitionRun.mock.calls.filter((c: unknown[]) => c[4] === 'FAILED')
      expect(failedCalls[1]?.[5]).toBe('fresh-etag-after-quarantine-412')
    })

    it('logs clearly and still applies the bounded hold when both the transition and its retry fail', async () => {
      // #given — the re-read succeeds but the retried write also fails. The run must not
      // throw, and the bounded hold must still be scheduled regardless of the persisted record.
      vi.useFakeTimers()
      const {runMention, QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')
      const {RunCoreError} = runCoreModule
      const executingState = buildMockRunState({phase: 'EXECUTING'})
      const getObjectMock = vi.fn(async () => ({
        success: true as const,
        data: {
          data: JSON.stringify({...executingState, run_id: String(mockRuntime.transitionRun.mock.calls.at(-1)?.[3])}),
          etag: 'fresh-etag-that-also-conflicts',
        },
      }))
      const coordinationConfig = {
        storeAdapter: {upload: vi.fn(), download: vi.fn(), list: vi.fn(), getObject: getObjectMock},
        storeConfig: {enabled: true, bucket: 'test', region: 'us-east-1', prefix: 'state'},
        lockTtlSeconds: 900,
        heartbeatIntervalMs: 30_000,
        staleThresholdMs: 60_000,
        pendingStaleThresholdMs: 30 * 60_000,
      } as unknown as CoordinationConfig

      mockRuntime.acquireLock.mockResolvedValue({
        success: true as const,
        data: {acquired: true as const, outcome: 'acquired' as const, etag: 'lock-etag-v1', holder: null},
      })
      mockRuntime.releaseLock.mockResolvedValue({success: true as const, data: undefined})
      mockRuntime.createRun.mockResolvedValue({success: true as const, data: {etag: 'run-etag-v1'}})
      mockRuntime.transitionRun.mockImplementation(async (..._args: unknown[]) => {
        const phase = _args[4] as string
        if (phase === 'FAILED') {
          return {success: false as const, error: new Error('quarantine FAILED conditional write conflict')}
        }
        return {success: true as const, data: {etag: 'admit-etag', state: executingState}}
      })
      const stopFn = vi.fn().mockResolvedValue({
        success: true,
        data: {runEtag: 'run-etag-after-heartbeat', lockEtag: 'lock-etag-after-heartbeat', runState: executingState},
      })
      mockRuntime.createHeartbeatController.mockReturnValue({start: vi.fn(), stop: stopFn, isRunning: false})
      vi.mocked(promptModule.buildDiscordPrompt).mockReturnValue('Repository: acme/widget\n\ndo the thing')
      mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'quota exceeded'))

      const sharedConcurrency = makeDefaultConcurrency()
      const queue = makeDefaultQueue()
      const deps = makeDeps({
        coordinationConfig,
        concurrency: sharedConcurrency,
        queue,
        stopOpencode: makeStopOpencodeFn('unconfirmed'),
      })
      const message = makeMessage()

      // #when — must not throw even though every write failed (the retries wait 500 ms then 1 s).
      const running = runMention(message, makeBinding(), deps)
      await vi.advanceTimersByTimeAsync(10_000)
      await expect(running).resolves.toBeUndefined()

      // #then — the bounded hold is scheduled regardless of the persisted record's fate, and
      // still fires the deferred release once the window elapses.
      await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS + 1_000)
      expect(stopFn).toHaveBeenCalledOnce()
      const releaseFn = sharedConcurrency.release as ReturnType<typeof vi.fn>
      expect(releaseFn).toHaveBeenCalledWith(CHANNEL_ID)
    })

    it('releases the slot one stop-grace after the window when a real heartbeat tick never settles, and never deletes the lock', async () => {
      // #given — the REAL heartbeat controller over a store whose reads never resolve: its first tick hangs
      // forever, so stop() at the quarantine-window boundary can only return by hitting its grace bound.
      vi.useFakeTimers()
      const {runMention, QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')
      const {RunCoreError} = runCoreModule
      const {createHeartbeatController: realCreateHeartbeatController, HEARTBEAT_STOP_GRACE_MS} =
        await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
      const executingState = buildMockRunState({phase: 'EXECUTING'})
      const getObject = vi.fn(async () => new Promise<never>(() => {}))
      const coordinationConfig = {
        storeAdapter: {
          upload: vi.fn(),
          download: vi.fn(),
          list: vi.fn(),
          getObject,
          conditionalPut: vi.fn(),
        },
        storeConfig: {enabled: true, bucket: 'test', region: 'us-east-1', prefix: 'state'},
        lockTtlSeconds: 900,
        // A tick now times out 10 s after it starts, so a hung tick only blocks stop() if it started shortly before the
        // window ends: the interval is chosen so its tick starts 3 s before the window does.
        heartbeatIntervalMs: QUARANTINE_HOLD_WINDOW_MS - 3_000,
        staleThresholdMs: 60_000,
        pendingStaleThresholdMs: 30 * 60_000,
      } as unknown as CoordinationConfig

      mockRuntime.acquireLock.mockResolvedValue({
        success: true as const,
        data: {acquired: true as const, outcome: 'acquired' as const, etag: 'lock-etag-v1', holder: null},
      })
      mockRuntime.releaseLock.mockResolvedValue({success: true as const, data: undefined})
      mockRuntime.createRun.mockResolvedValue({success: true as const, data: {etag: 'run-etag-v1'}})
      mockRuntime.transitionRun.mockResolvedValue({
        success: true as const,
        data: {etag: 'failed-etag', state: executingState},
      })
      mockRuntime.createHeartbeatController.mockImplementation(realCreateHeartbeatController)
      vi.mocked(promptModule.buildDiscordPrompt).mockReturnValue('Repository: acme/widget\n\ndo the thing')
      mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'quota exceeded'))

      const sharedConcurrency = makeDefaultConcurrency()
      const releaseFn = sharedConcurrency.release as ReturnType<typeof vi.fn>
      const deps = makeDeps({
        coordinationConfig,
        concurrency: sharedConcurrency,
        queue: makeDefaultQueue(),
        stopOpencode: makeStopOpencodeFn('unconfirmed'),
      })

      // #when — the window elapses: stop() starts waiting on the hung tick
      await runMention(makeMessage(), makeBinding(), deps)
      await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS - 1_000)

      // #then — exactly one heartbeat tick reached the store and is hung there, so the interval choice above is what is
      // observed: a shorter interval would have started (and timed out) earlier ticks
      expect(getObject).toHaveBeenCalledOnce()

      // #when — the window ends
      await vi.advanceTimersByTimeAsync(1_000)

      // #then — the slot is still held while stop() waits inside its grace period
      expect(releaseFn).not.toHaveBeenCalled()

      // #when — the grace period elapses
      await vi.advanceTimersByTimeAsync(HEARTBEAT_STOP_GRACE_MS)

      // #then — the slot is released, and the lock is left to lapse rather than deleted
      expect(releaseFn).toHaveBeenCalledWith(CHANNEL_ID)
      expect(mockRuntime.releaseLock).not.toHaveBeenCalled()
    })
  })
})

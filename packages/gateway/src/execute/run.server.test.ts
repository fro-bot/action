import type {StartOpencodeError} from '../workspace-api/types.js'
import type {RunMentionDeps} from './run.js'

import {err, ok} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {abortRegistry} from './abort-registry.js'
import {createConcurrencyRegistry} from './concurrency.js'
import {createChannelQueue} from './queue.js'
import {
  awaitLaunchWorkRun,
  buildMockRunState,
  makeDefaultConcurrency,
  makeDefaultQueue,
  makeDeps,
  makeInMemoryRequest,
  makeStartOpencodeFn,
  makeStopOpencodeFn,
  mockRunOpenCodeCoreV2,
  mockRuntime,
  setupHappyPath,
} from './test-helpers.js'

// The class `run.ts` sees (test-helpers mocks the module). A static import here gets the real one instead, which
// `instanceof` does not match, so the failure would be classified as unknown.
const {RunCoreError} = await import('./run-core-shared.js')

// ---------------------------------------------------------------------------
// One OpenCode server per run: started under the repo lock, stopped on every way out, and the lock released only
// after a confirmed stop.
// ---------------------------------------------------------------------------

async function launch(overrides: Partial<RunMentionDeps> = {}) {
  const {launchWork} = await import('./run.js')
  const request = makeInMemoryRequest()
  const deps = makeDeps(overrides)
  const admission = await awaitLaunchWorkRun(launchWork, request, deps)
  const runId = admission.accepted === true ? admission.runId : ''
  return {request, deps, runId}
}

const replies = (request: Awaited<ReturnType<typeof launch>>['request']): string =>
  request._replySink._sends.map(send => send.content).join('\n')

const phases = (): string[] => mockRuntime.transitionRun.mock.calls.map((call: unknown[]) => call[4] as string)

const patchFor = (phase: string): Record<string, unknown> | undefined =>
  mockRuntime.transitionRun.mock.calls.find((call: unknown[]) => call[4] === phase)?.[7]?.detailsPatch

const lockReleases = (): number => mockRuntime.releaseLock.mock.calls.length

const firstOrder = (mock: unknown): number => vi.mocked(mock as () => void).mock.invocationCallOrder[0] ?? 0

/** A run whose stop cannot be confirmed, driven on fake timers until the hold begins. */
async function launchHeld(overrides: Partial<RunMentionDeps> = {}) {
  vi.useFakeTimers()
  const heartbeatStop = vi.fn().mockResolvedValue({
    success: true,
    data: {runEtag: 'run-etag', lockEtag: 'lock-etag-final', runState: buildMockRunState()},
  })
  mockRuntime.createHeartbeatController.mockReturnValue({start: vi.fn(), stop: heartbeatStop, isRunning: false})
  const concurrency = makeDefaultConcurrency()
  const stopOpencode = makeStopOpencodeFn('unconfirmed')
  const {launchWork} = await import('./run.js')
  const request = makeInMemoryRequest()
  const done = awaitLaunchWorkRun(
    launchWork,
    request,
    makeDeps({concurrency, queue: makeDefaultQueue(), stopOpencode, ...overrides}),
  )
  await vi.advanceTimersByTimeAsync(100)
  await done
  return {request, concurrency, stopOpencode, heartbeatStop}
}

/** Deps with the real per-channel slot and queue, whose turns end only when the test says so. */
function oneAtATime(overrides: Partial<RunMentionDeps> = {}) {
  const turns: (() => void)[] = []
  mockRunOpenCodeCoreV2.mockImplementation(
    async () =>
      new Promise<void>(resolve => {
        turns.push(resolve)
      }),
  )
  const deps = makeDeps({concurrency: createConcurrencyRegistry(3), queue: createChannelQueue(), ...overrides})
  return {deps, turns}
}

/** Whether everything a shutdown would wait for right now has settled. */
async function drainSnapshot() {
  const {getInFlightRuns} = await import('./run.js')
  let settled = false
  const drained = Promise.all(getInFlightRuns()).then(() => {
    settled = true
  })
  return {drained, settled: () => settled, size: getInFlightRuns().size}
}

describe('a shutdown sees every run', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setupHappyPath()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('waits for, and aborts, a run started from the queue', async () => {
    // #given a second run queued behind the first
    const shutdown = new AbortController()
    const {launchWork} = await import('./run.js')
    const {deps, turns} = oneAtATime({shutdownSignal: shutdown.signal})
    const first = await launchWork(makeInMemoryRequest(), deps)
    const second = await launchWork(makeInMemoryRequest(), deps)
    expect(second.accepted === true && second.runPromise === undefined).toBe(true)
    await vi.waitFor(() => expect(turns).toHaveLength(1))

    // #when the first ends and hands its slot to the second
    turns[0]?.()
    await (first.accepted === true ? first.runPromise : undefined)
    await vi.waitFor(() => expect(turns).toHaveLength(2))
    const waiting = await drainSnapshot()

    // #then a shutdown waits for it
    expect(waiting.size).toBe(1)
    expect(waiting.settled()).toBe(false)

    // #and its turn is aborted with the others
    const turnSignal = mockRunOpenCodeCoreV2.mock.calls[1]?.[0].signal
    shutdown.abort()
    expect(turnSignal?.aborted).toBe(true)
    turns[1]?.()
    await waiting.drained
    await vi.waitFor(async () => expect((await drainSnapshot()).size).toBe(0))
  })

  it('waits for a run started when a quarantine hold ends', async () => {
    // #given a run held on an unconfirmed stop, with another queued behind it
    vi.useFakeTimers()
    const stopOpencode = makeStopOpencodeFn('unconfirmed')
    const {launchWork} = await import('./run.js')
    const {deps, turns} = oneAtATime({stopOpencode})
    await launchWork(makeInMemoryRequest(), deps)
    await launchWork(makeInMemoryRequest(), deps)
    await vi.advanceTimersByTimeAsync(100)
    turns[0]?.()
    await vi.advanceTimersByTimeAsync(100)
    expect(turns).toHaveLength(1)

    // #when a retried stop is confirmed, which hands the slot on
    stopOpencode.mockImplementation(async () => ok('stopped'))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(turns).toHaveLength(2)
    const waiting = await drainSnapshot()

    // #then
    expect(waiting.size).toBe(1)
    expect(waiting.settled()).toBe(false)
    turns[1]?.()
    await vi.advanceTimersByTimeAsync(100)
    await waiting.drained
  })
})

/** A gateway that begins shutting down during the turn, which then fails before anything aborts it. */
async function launchFailingDuringShutdown(overrides: Partial<RunMentionDeps> = {}) {
  let shuttingDown = false
  mockRunOpenCodeCoreV2.mockImplementation(async () => {
    shuttingDown = true
    throw new RunCoreError('stream-ended', 'lost')
  })
  return launch({isShuttingDown: () => shuttingDown, shutdownSignal: new AbortController().signal, ...overrides})
}

describe('the run’s OpenCode server', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setupHappyPath()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('is started under the lock, stopped after the turn, and only then is the lock released', async () => {
    // #given a stop whose answer the test holds back
    const startOpencode = makeStartOpencodeFn()
    const stopped = Promise.withResolvers<undefined>()
    const stopOpencode = vi.fn<RunMentionDeps['stopOpencode']>(async () => {
      await stopped.promise
      return ok('stopped')
    })
    const deps = makeDeps({startOpencode, stopOpencode})
    const {launchWork} = await import('./run.js')

    // #when the turn is over and the stop has not answered
    const admission = await launchWork(makeInMemoryRequest(), deps)
    const runId = admission.accepted === true ? admission.runId : ''
    await vi.waitFor(() => expect(stopOpencode).toHaveBeenCalledExactlyOnceWith(runId))
    await new Promise(resolve => setTimeout(resolve, 50))

    // #then the run waits for it: nothing is let go and nothing is recorded as done
    expect(lockReleases()).toBe(0)
    expect(phases()).not.toContain('COMPLETED')

    // #when
    stopped.resolve(undefined)
    await (admission.accepted === true ? admission.runPromise : undefined)

    // #then
    expect(phases()).toContain('COMPLETED')
    expect(lockReleases()).toBe(1)
    expect(startOpencode).toHaveBeenCalledExactlyOnceWith({owner: 'acme', repo: 'widget', runId})
    const order = [
      firstOrder(mockRuntime.acquireLock),
      firstOrder(deps.update),
      firstOrder(startOpencode),
      firstOrder(mockRunOpenCodeCoreV2),
      firstOrder(stopOpencode),
      firstOrder(mockRuntime.releaseLock),
    ]
    expect(order).toEqual([...order].sort((x, y) => x - y))
  })

  it.each<[StartOpencodeError, RegExp]>([
    [{kind: 'start-refused', code: 'server-start-failed'}, /OpenCode did not start\. Please try again\./],
    [{kind: 'start-refused', code: 'server-exited'}, /stopped while it was starting/],
    [{kind: 'start-refused', code: 'not-ready'}, /not ready to start tasks/],
    [{kind: 'start-refused', code: 'no-checkout'}, /lost this repository’s checkout/],
    [{kind: 'start-refused', code: 'prepare-failed'}, /could not start OpenCode/],
    [{kind: 'start-refused', code: 'permission-gate'}, /could not start OpenCode/],
    [{kind: 'start-refused', code: 'run-mismatch'}, /could not start OpenCode/],
    [{kind: 'start-refused', code: 'stopped'}, /could not start OpenCode/],
    [{kind: 'start-refused', code: 'credential-missing'}, /no credentials for its model\. The operator needs/],
    [{kind: 'start-refused', code: 'model-config-invalid'}, /model configuration is invalid\. The operator needs/],
    [{kind: 'start-refused', code: 'exit-unconfirmed'}, /operator needs to restart the workspace container/],
    [{kind: 'repository-busy', runId: 'run-other'}, /Another task is still using this repository/],
    [{kind: 'timeout'}, /did not start in time/],
    [{kind: 'network-error'}, /not reachable/],
    [{kind: 'parse-error'}, /not reachable/],
    [{kind: 'http-error', status: 401}, /operator needs to check the workspace configuration/],
  ])('a start failure (%o) sends a stop, releases the lock and says why', async (failure, message) => {
    // #given
    const startOpencode = vi.fn<RunMentionDeps['startOpencode']>(async () => err(failure))
    const stopOpencode = makeStopOpencodeFn('none')

    // #when
    const {request, runId} = await launch({startOpencode, stopOpencode})

    // #then — a request the workspace never read needs no stop; every other failure sends one
    const sent = failure.kind === 'http-error' ? [] : [...new Set(['run-other', runId])]
    const expected = failure.kind === 'repository-busy' ? sent : sent.filter(id => id === runId)
    expect(new Set(stopOpencode.mock.calls.map(([id]) => id))).toEqual(new Set(expected))
    expect(mockRunOpenCodeCoreV2).not.toHaveBeenCalled()
    expect(phases()).toContain('FAILED')
    expect(lockReleases()).toBe(1)
    expect(replies(request)).toMatch(message)
    // no internal detail reaches the thread
    expect(replies(request)).not.toContain(runId)
    expect(replies(request)).not.toContain('run-other')
  })

  // The workspace can stop before this gateway has heard anything: a deploy stops it first.
  it('tells the thread the service is restarting when the workspace closes during a turn', async () => {
    // #given the stream is lost, and the stop is answered by a workspace that is shutting down
    mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('stream-ended', 'lost'))

    // #when
    const {request} = await launch({isShuttingDown: () => false, stopOpencode: makeStopOpencodeFn('shutting-down')})

    // #then
    expect(replies(request)).toMatch(/interrupted because the service is restarting/)
    expect(replies(request)).not.toMatch(/failed|closed unexpectedly|stopped unexpectedly/)
    expect(phases()).toContain('FAILED')
    expect(patchFor('FAILED')).toBeUndefined()
    expect(lockReleases()).toBe(1)
  })

  it('says the same, and holds nothing, when the workspace closes during a start', async () => {
    // #given a start refused by the shutdown, and a workspace that can no longer be reached
    const startOpencode = vi.fn<RunMentionDeps['startOpencode']>(async () =>
      err({kind: 'start-refused', code: 'shutting-down'}),
    )
    const stopOpencode = vi.fn<RunMentionDeps['stopOpencode']>(async () => err({kind: 'network-error'}))

    // #when
    const {request} = await launch({startOpencode, stopOpencode, isShuttingDown: () => false})

    // #then
    expect(replies(request)).toMatch(/interrupted because the service is restarting/)
    expect(replies(request)).not.toMatch(/not ready|could not/)
    expect(patchFor('FAILED')).toBeUndefined()
    expect(stopOpencode).not.toHaveBeenCalled()
    expect(lockReleases()).toBe(1)
  })

  it('keeps a cancel’s own outcome when the workspace is closing', async () => {
    // #given
    mockRunOpenCodeCoreV2.mockImplementation(async ({runId = ''}) => {
      abortRegistry.abort(runId, 'operator cancel')
      throw new RunCoreError('timeout', 'aborted')
    })

    // #when
    const {request} = await launch({stopOpencode: makeStopOpencodeFn('shutting-down')})

    // #then
    expect(phases()).toContain('CANCELLED')
    expect(phases()).not.toContain('FAILED')
    expect(replies(request)).toBe('')
  })

  it('keeps a finished answer when the workspace is closing', async () => {
    const {request} = await launch({stopOpencode: makeStopOpencodeFn('shutting-down')})

    expect(phases()).toContain('COMPLETED')
    expect(replies(request)).not.toMatch(/restarting/)
    expect(lockReleases()).toBe(1)
  })

  it('stops a leftover server holding the repository and then starts', async () => {
    // #given
    const startOpencode = makeStartOpencodeFn()
    startOpencode.mockResolvedValueOnce(err({kind: 'repository-busy', runId: 'run-left'}))
    const stopOpencode = makeStopOpencodeFn()

    // #when
    await launch({startOpencode, stopOpencode})

    // #then
    expect(stopOpencode.mock.calls[0]).toEqual(['run-left'])
    expect(startOpencode).toHaveBeenCalledTimes(2)
    expect(mockRunOpenCodeCoreV2).toHaveBeenCalledOnce()
    expect(lockReleases()).toBe(1)
  })

  /** A start that never answers, for a run cancelled as soon as the start is sent. */
  const startCancelledAtOnce = () =>
    vi.fn<RunMentionDeps['startOpencode']>(async ({runId}) => {
      queueMicrotask(() => abortRegistry.abort(runId, 'operator cancel'))
      return new Promise<never>(() => undefined)
    })

  it('a cancel during the start stops the server and ends CANCELLED without waiting for the start', async () => {
    // #given
    const startOpencode = startCancelledAtOnce()
    const stopOpencode = makeStopOpencodeFn('none')

    // #when
    const {request, runId} = await launch({startOpencode, stopOpencode})

    // #then
    expect(stopOpencode).toHaveBeenCalledExactlyOnceWith(runId)
    expect(mockRunOpenCodeCoreV2).not.toHaveBeenCalled()
    expect(phases()).toContain('CANCELLED')
    expect(phases()).not.toContain('FAILED')
    expect(lockReleases()).toBe(1)
    expect(replies(request)).toBe('')
  })

  it('a cancel during the turn stops the server before the lock is released', async () => {
    // #given
    mockRunOpenCodeCoreV2.mockImplementation(async ({runId}) => {
      abortRegistry.abort(runId ?? '', 'operator cancel')
      throw new RunCoreError('timeout', 'aborted')
    })
    const stopOpencode = makeStopOpencodeFn()

    // #when
    await launch({stopOpencode})

    // #then
    expect(phases()).toContain('CANCELLED')
    expect(firstOrder(stopOpencode)).toBeLessThan(firstOrder(mockRuntime.releaseLock))
  })

  it('counts the start toward the run’s budget: the deadline during it stops the server', async () => {
    // #given a start that outlasts the whole budget
    let answer: (() => void) | undefined
    const startOpencode = vi.fn<RunMentionDeps['startOpencode']>(
      async () =>
        new Promise(resolve => {
          answer = () => resolve(err({kind: 'start-refused', code: 'stopped'}))
        }),
    )
    const stopOpencode = vi.fn<RunMentionDeps['stopOpencode']>(async () => {
      answer?.()
      return ok('stopped')
    })

    // #when
    const {request} = await launch({startOpencode, stopOpencode, runTimeoutMs: 200})

    // #then
    expect(mockRunOpenCodeCoreV2).not.toHaveBeenCalled()
    expect(replies(request)).toMatch(/time limit/)
    expect(lockReleases()).toBe(1)
  })

  it.each([
    [false, /OpenCode stopped unexpectedly before the task finished/],
    [true, /OpenCode stopped unexpectedly after posting updates above/],
  ])('says that the server died mid-run (visible output: %s)', async (visible, message) => {
    // #given the stream is lost and the stop finds the server already dead
    mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('stream-ended', 'lost'))
    const {launchWork} = await import('./run.js')
    const request = makeInMemoryRequest()
    Object.assign(request._replySink, {hasVisibleOutput: () => visible})

    // #when
    await awaitLaunchWorkRun(launchWork, request, makeDeps({stopOpencode: makeStopOpencodeFn('exited')}))

    // #then
    expect(replies(request)).toMatch(message)
    expect(lockReleases()).toBe(1)
  })

  it('a gateway shutdown stops the server, says the task was interrupted and releases the lock', async () => {
    // #given
    const shutdown = new AbortController()
    // Recorded here and asserted below: an expectation thrown inside the turn would just fail the run.
    let turnAborted: boolean | undefined
    mockRunOpenCodeCoreV2.mockImplementation(async ({signal}) => {
      shutdown.abort()
      turnAborted = signal.aborted
      throw new RunCoreError('timeout', 'aborted')
    })
    const stopOpencode = makeStopOpencodeFn()

    // #when
    const {request} = await launch({stopOpencode, shutdownSignal: shutdown.signal})

    // #then — the turn is aborted, and not reported as a timeout on the record or in the thread
    expect(turnAborted).toBe(true)
    expect(stopOpencode).toHaveBeenCalledOnce()
    expect(replies(request)).toMatch(/interrupted because the service is restarting/)
    expect(replies(request)).not.toMatch(/time limit/)
    expect(patchFor('FAILED')).toBeUndefined()
    expect(lockReleases()).toBe(1)
  })

  it.each(['stopped', 'exited'] as const)(
    'reports a server lost while shutting down, before the abort, as an interruption (stop: %s)',
    async outcome => {
      // #given a deploy: the workspace ends the server before the gateway aborts its runs
      const {request} = await launchFailingDuringShutdown({stopOpencode: makeStopOpencodeFn(outcome)})

      // #then
      expect(replies(request)).toMatch(/interrupted because the service is restarting/)
      expect(replies(request)).not.toMatch(/failed|stopped unexpectedly|closed unexpectedly/)
      expect(phases()).toContain('FAILED')
      expect(patchFor('FAILED')).toBeUndefined()
      expect(lockReleases()).toBe(1)
    },
  )

  it('reports the same failure as itself when not shutting down', async () => {
    // #given
    mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('stream-ended', 'lost'))

    // #when
    const {request} = await launch({isShuttingDown: () => false})

    // #then
    expect(replies(request)).toMatch(/The task stream closed unexpectedly/)
    expect(replies(request)).not.toMatch(/restarting/)
    expect(patchFor('FAILED')).toMatchObject({failureKind: 'stream-ended'})
  })

  it('keeps a cancel’s own outcome while shutting down', async () => {
    // #given
    mockRunOpenCodeCoreV2.mockImplementation(async ({runId = ''}) => {
      abortRegistry.abort(runId, 'operator cancel')
      throw new RunCoreError('timeout', 'aborted')
    })

    // #when
    const {request} = await launch({isShuttingDown: () => true})

    // #then
    expect(phases()).toContain('CANCELLED')
    expect(phases()).not.toContain('FAILED')
    expect(replies(request)).toBe('')
  })

  describe('a stop that cannot be confirmed', () => {
    const thread = (held: Awaited<ReturnType<typeof launchHeld>>): string =>
      replies(held.request) + held.request._replySink._appended.join('')

    it.each([
      {
        turn: 'a failed turn',
        says: /interrupted because the service is restarting/,
        neverSays: /retries|The task failed/,
        phase: 'FAILED',
      },
      {
        turn: 'a completed turn',
        says: /The service is restarting/,
        neverSays: /retries|The task failed|interrupted/,
        phase: 'COMPLETED',
      },
      {
        turn: 'a cancelled turn',
        says: /The service is restarting/,
        neverSays: /retries|The task failed|interrupted/,
        phase: 'FAILED',
      },
    ])('while shutting down, holds after $turn and promises no retries', async ({turn, says, neverSays, phase}) => {
      // #given
      mockRunOpenCodeCoreV2.mockImplementation(async ({runId = ''}) => {
        if (turn === 'a completed turn') return
        if (turn === 'a cancelled turn') abortRegistry.abort(runId, 'operator cancel')
        throw new RunCoreError('session-error', 'boom')
      })

      // #when
      const held = await launchHeld({isShuttingDown: () => true})

      // #then the hold is unchanged
      expect(patchFor(phase)).toMatchObject({quarantined: true})
      expect(lockReleases()).toBe(0)
      // #and the thread is told about the restart, not about retries; only a failure is called an interruption
      expect(thread(held)).toMatch(says)
      expect(thread(held)).toMatch(/restart the workspace container/)
      expect(thread(held)).not.toMatch(neverSays)
    })

    it('records no failure kind for a run held while shutting down', async () => {
      // #given
      mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'boom'))

      // #when
      await launchHeld({isShuttingDown: () => true})

      // #then
      expect(patchFor('FAILED')).toMatchObject({quarantined: true})
      expect(patchFor('FAILED')).not.toHaveProperty('failureKind')
    })

    it('keeps the lock after a cancel during the start', async () => {
      // #given a start that never answers, cancelled, with a stop the workspace cannot confirm
      const startOpencode = vi.fn<RunMentionDeps['startOpencode']>(async ({runId}) => {
        queueMicrotask(() => abortRegistry.abort(runId, 'operator cancel'))
        return new Promise<never>(() => undefined)
      })

      // #when
      const held = await launchHeld({startOpencode})

      // #then
      expect(patchFor('FAILED')).toMatchObject({quarantined: true})
      expect(lockReleases()).toBe(0)

      // #when the workspace can confirm it
      held.stopOpencode.mockImplementation(async () => ok('none'))
      await vi.advanceTimersByTimeAsync(10_000)

      // #then
      expect(lockReleases()).toBe(1)
    })

    it.each([
      ['a completed turn', 'COMPLETED'],
      ['a failed turn', 'FAILED'],
    ])('keeps the lock after %s until a later stop is confirmed, then releases it', async (_label, phase) => {
      // #given
      if (phase === 'FAILED') mockRunOpenCodeCoreV2.mockRejectedValue(new RunCoreError('session-error', 'boom'))
      const held = await launchHeld()

      // #then — recorded as held, the thread is told, and nothing is let go
      expect(patchFor(phase)).toMatchObject({quarantined: true})
      expect(
        held.request._replySink._sends.map(send => send.content).join('\n') +
          held.request._replySink._appended.join(''),
      ).toMatch(/restart the workspace container/)
      expect(lockReleases()).toBe(0)
      expect(held.heartbeatStop).not.toHaveBeenCalled()
      expect(held.concurrency.release).not.toHaveBeenCalled()

      // #when — the hold asks again and the workspace still cannot confirm
      const asked = held.stopOpencode.mock.calls.length
      await vi.advanceTimersByTimeAsync(10_000)
      expect(held.stopOpencode.mock.calls.length).toBeGreaterThan(asked)
      expect(lockReleases()).toBe(0)

      // #when — then it can
      held.stopOpencode.mockImplementation(async () => ok('exited'))
      await vi.advanceTimersByTimeAsync(10_000)

      // #then
      expect(held.heartbeatStop).toHaveBeenCalledOnce()
      expect(mockRuntime.releaseLock).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        'acme/widget',
        'lock-etag-final',
        expect.anything(),
      )
      expect(held.concurrency.release).toHaveBeenCalledOnce()

      // #then — the hold is over: it asks no more
      const after = held.stopOpencode.mock.calls.length
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(held.stopOpencode.mock.calls.length).toBe(after)
    })

    it('after the hold window stops asking, frees the slot and leaves the lock to lapse', async () => {
      // #given
      const held = await launchHeld()
      const {QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')

      // #when
      await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS)

      // #then
      expect(held.concurrency.release).toHaveBeenCalledOnce()
      expect(lockReleases()).toBe(0)
      const asked = held.stopOpencode.mock.calls.length
      await vi.advanceTimersByTimeAsync(60_000)
      expect(held.stopOpencode.mock.calls.length).toBe(asked)
    })
  })
})

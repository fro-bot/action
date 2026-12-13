import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import type {ReleaseOutcomeV2} from '../../features/agent/drain-v2.js'
import type {ExecutePhaseResult} from './execute.js'
import {createOwnershipLedger} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {PRE_SHUTDOWN_REQUEST_TIMEOUT_MS} from '../../features/agent/drain-v2.js'
import {createActivityTrackerV2} from '../../features/agent/streaming-v2.js'
import {USAGE_READ_BUDGET_MS} from '../../features/agent/usage-v2.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {mergeObservedTurn, withSettledUsage} from './observed-turn-v2.js'
import {boundRequests} from './release-v2.js'

const mocks = vi.hoisted(() => ({
  releaseRunV2: vi.fn(),
  pruneSessionsV2: vi.fn(),
  createClient: vi.fn(),
}))

vi.mock('../../features/agent/drain-v2.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../features/agent/drain-v2.js')>()),
  releaseRunV2: mocks.releaseRunV2,
}))
vi.mock('../../features/agent/execution-v2.js', () => ({
  createActionClientV2: (handle: unknown): unknown => mocks.createClient(handle),
}))
vi.mock('./prune-v2.js', () => ({pruneSessionsV2: mocks.pruneSessionsV2}))

const handle = {
  url: 'http://127.0.0.1:1',
  directory: '/workspace',
  fetch: vi.fn(),
  shutdown: vi.fn(),
} as unknown as OpenCodeV2ServerHandle

function outcome(overrides: Partial<ReleaseOutcomeV2> = {}): ReleaseOutcomeV2 {
  return {
    quiet: true,
    drain: 'quiet',
    stopped: false,
    unknownCount: 0,
    shutdown: {
      interrupts: {stopped: [], notRunning: [], unconfirmed: []},
      exit: {outcome: 'graceful', code: 0, signal: null},
    },
    declineReason: null,
    ...overrides,
  }
}

async function release(overrides: Partial<Parameters<typeof import('./release-v2.js').runReleaseV2>[0]> = {}) {
  const {runReleaseV2} = await import('./release-v2.js')
  return runReleaseV2({
    serverHandle: handle,
    executionSucceeded: true,
    rootSessionId: 'ses_root',
    ledger: createOwnershipLedger(),
    runStartedAt: 1,
    deadlineMs: 60_000,
    sessionRetention: 7,
    logger: createMockLogger(),
    ...overrides,
  })
}

function liveFor(order: string[]) {
  const tracker = createActivityTrackerV2()
  tracker.rootTerminal = {kind: 'failed'}
  tracker.genericError = {type: 'api_error', message: 'notice turn failed', retryable: false}
  const result = {
    tokens: null,
    model: null,
    cost: null,
    prsCreated: [],
    commitsCreated: [],
    commentsPosted: 0,
    llmError: null,
  }
  const observation = {
    tracker,
    snapshot: () => result,
    stop: async () => {
      order.push('stop')
      return result
    },
  }
  return {observation}
}

const SOURCE = {rootSessionId: 'ses_root', baseline: null, since: 1_000, vouched: true} as const

/** The server's answers for one tree: `ses_root`'s record, and an empty list of children. */
function serveTree(
  record: unknown = {
    data: {
      id: 'ses_root',
      cost: 0.2,
      tokens: {input: 10, output: 5, reasoning: 0, cache: {read: 1, write: 2}},
      model: {providerID: 'p', id: 'm'},
    },
  },
) {
  return vi.fn(async (path: string, _init?: RequestInit): Promise<Response> =>
    path.startsWith('/api/session?')
      ? new Response(JSON.stringify({data: [], cursor: {}}), {status: 200})
      : new Response(JSON.stringify(record), {status: 200}),
  )
}

/** A request that hangs until it is aborted, like a stalled server. */
function hangUntilAborted(): ReturnType<typeof serveTree> {
  return vi.fn(
    async (_path: string, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
      }),
  )
}

function settledOnce(quiet = true, signal: AbortSignal = new AbortController().signal) {
  return async (options: {onSettled?: (quiet: boolean, signal: AbortSignal) => Promise<void>}) => {
    await options.onSettled?.(quiet, signal)
    return outcome()
  }
}

function executed(overrides: Partial<ExecutePhaseResult> = {}): ExecutePhaseResult {
  return {
    success: true,
    exitCode: 0,
    sessionId: 'ses_root',
    error: null,
    tokenUsage: null,
    model: null,
    cost: null,
    prsCreated: [],
    commitsCreated: [],
    commentsPosted: 0,
    llmError: null,
    resolvedOutputMode: 'working-dir',
    outputModeMigration: {requested: 'omitted', resolved: 'working-dir'},
    observationGap: false,
    recoveryBoundaryUnresolved: false,
    executionDurationMs: 10,
    ...overrides,
  }
}

describe('runReleaseV2', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.pruneSessionsV2.mockResolvedValue({prunedCount: 0, remainingCount: 0})
    mocks.createClient.mockImplementation(() => ({}))
  })

  it('reports a drained run as complete and allows persistence', async () => {
    // #given
    mocks.releaseRunV2.mockResolvedValue(outcome())

    // #when
    const result = await release()

    // #then
    expect(result).toMatchObject({
      drain: {expired: false, cancelledCount: 0, settledCount: 0, unknownCount: 0},
      persistenceDeclineReason: undefined,
      serverExitUnconfirmed: false,
    })
    expect(mocks.releaseRunV2.mock.calls[0]?.[0]).toMatchObject({
      directory: '/workspace',
      rootSessionId: 'ses_root',
      executionSucceeded: true,
      deadlineMs: 60_000,
    })
  })

  it('reports an exit that could not be confirmed, and declines persistence for it, when the drain itself was clean', async () => {
    // #given a quiet directory, settled ownership, and a shutdown that came back unconfirmed, threw, or confirmed
    const unconfirmed = {
      interrupts: {stopped: [], notRunning: [], unconfirmed: []},
      exit: {outcome: 'unconfirmed' as const, code: null, signal: null},
    }
    const graceful = {...unconfirmed, exit: {outcome: 'graceful' as const, code: 0, signal: null}}

    // #when
    mocks.releaseRunV2.mockResolvedValueOnce(outcome({shutdown: unconfirmed}))
    const unconfirmedResult = await release()
    mocks.releaseRunV2.mockResolvedValueOnce(outcome({shutdown: null}))
    const threw = await release()
    mocks.releaseRunV2.mockResolvedValueOnce(outcome({shutdown: graceful}))
    const clean = await release()

    // #then
    expect(unconfirmedResult.serverExitUnconfirmed).toBe(true)
    expect(unconfirmedResult.persistenceDeclineReason).toContain('exit')
    expect(threw.serverExitUnconfirmed).toBe(true)
    expect(threw.persistenceDeclineReason).toContain('exit')
    expect(clean.serverExitUnconfirmed).toBe(false)
    expect(clean.persistenceDeclineReason).toBeUndefined()
  })

  it('reports a drain that ran out as expired, and an unconfirmed directory as a reason not to save', async () => {
    // #given
    mocks.releaseRunV2.mockResolvedValue(
      outcome({
        quiet: false,
        drain: 'expired',
        stopped: true,
        declineReason: 'the directory could not be confirmed quiet',
      }),
    )

    // #when
    const result = await release()

    // #then at least one unresolved entry is reported even though the ledger was empty
    expect(result.drain).toMatchObject({expired: true, unknownCount: 1})
    expect(result.persistenceDeclineReason).toBe('the directory could not be confirmed quiet')
  })

  it('does not call a stop after a failed execution an expired drain', async () => {
    // #given
    mocks.releaseRunV2.mockResolvedValue(outcome({drain: 'not-attempted', stopped: true}))

    // #when
    const result = await release({executionSucceeded: false})

    // #then
    expect(result.drain.expired).toBe(false)
    expect(result.persistenceDeclineReason).toBeUndefined()
  })

  it('prunes to the configured retention while the server is still up, through the release step', async () => {
    // #given the release runs its pre-shutdown step
    mocks.releaseRunV2.mockImplementation(
      async (options: {beforeShutdown?: (signal: AbortSignal) => Promise<void>}) => {
        await options.beforeShutdown?.(new AbortController().signal)
        return outcome()
      },
    )

    // #when
    await release({sessionRetention: 7})
    await release({sessionRetention: null})

    // #then
    expect(mocks.pruneSessionsV2.mock.calls[0]?.[0]).toMatchObject({
      directory: '/workspace',
      config: {maxSessions: 7, maxAgeDays: 30},
    })
    expect(mocks.pruneSessionsV2.mock.calls[1]?.[0]).toMatchObject({config: {maxSessions: 50, maxAgeDays: 30}})
  })

  it('prunes once the directory is quiet and before the server goes down, and writes nothing into the session (#2029)', async () => {
    // #given a quiet release whose server would answer any route
    const order: string[] = []
    const answering = vi.fn(async () => new Response(null, {status: 204}))
    const answeringHandle = {...handle, fetch: answering} as unknown as OpenCodeV2ServerHandle
    mocks.pruneSessionsV2.mockImplementation(async () => {
      order.push('prune')
      return {prunedCount: 0, remainingCount: 0}
    })
    mocks.releaseRunV2.mockImplementation(
      async (options: {beforeShutdown?: (signal: AbortSignal) => Promise<void>}) => {
        order.push('quiet')
        await options.beforeShutdown?.(new AbortController().signal)
        order.push('shutdown')
        return outcome()
      },
    )

    // #when
    await release({serverHandle: answeringHandle})

    // #then pruning runs in the pre-shutdown step, and nothing is posted to a session: a synthetic input would be
    // admitted to its inbox and, with the server about to exit, stay queued in the saved database
    expect(order).toEqual(['quiet', 'prune', 'shutdown'])
    expect(answering).not.toHaveBeenCalled()
  })

  describe('the event observation kept through the wait', () => {
    it('stops after the directory is decided, before the server goes down, and reports the last root turn', async () => {
      // #given an observation handed over in the execute result
      const order: string[] = []
      const {observation} = liveFor(order)
      mocks.releaseRunV2.mockImplementation(
        async (options: {onSettled?: (quiet: boolean, signal: AbortSignal) => Promise<void>}) => {
          order.push('decided')
          await options.onSettled?.(true, new AbortController().signal)
          order.push('shutdown')
          return outcome()
        },
      )

      // #when
      const result = await release({liveObservation: observation})

      // #then
      expect(order).toEqual(['decided', 'stop', 'shutdown'])
      expect(result.observed).toMatchObject({
        rootTerminal: {kind: 'failed'},
        failure: {message: 'notice turn failed'},
      })
    })

    it('reports nothing observed for a run that handed nothing over', async () => {
      // #given
      mocks.releaseRunV2.mockImplementation(settledOnce())

      // #when
      const result = await release()

      // #then
      expect(result.observed).toBeUndefined()
    })
  })

  describe('the accounting read', () => {
    afterEach(() => {
      vi.restoreAllMocks()
    })

    it('reads the settled tree once the directory is quiet, for a run with no observation too', async () => {
      // #given a failed run: nothing to stop, one session tree to read
      const fetch = serveTree()
      vi.mocked(handle.fetch).mockImplementation(fetch)
      mocks.releaseRunV2.mockImplementation(settledOnce())

      // #when
      const result = await release({executionSucceeded: false, usageSources: [SOURCE]})

      // #then
      expect(result.usage).toEqual({
        tokens: {input: 10, output: 5, reasoning: 0, cache: {read: 1, write: 2}},
        cost: 0.2,
        model: 'p/m',
      })
      expect(result.observed).toBeUndefined()
    })

    it('reads nothing from a directory that was not confirmed quiet, or when there is nothing to read', async () => {
      // #given
      const fetch = serveTree()
      vi.mocked(handle.fetch).mockImplementation(fetch)

      // #when / #then
      mocks.releaseRunV2.mockImplementation(settledOnce(false))
      expect((await release({usageSources: [SOURCE]})).usage).toBeNull()
      mocks.releaseRunV2.mockImplementation(settledOnce(true))
      expect((await release()).usage).toBeNull()
      expect(fetch).not.toHaveBeenCalled()
    })

    it('saves the observation before it reads: a read that never finishes cannot cost the terminal turn', async () => {
      // #given a failed final turn captured by the observer, a server that never answers and ignores aborts, and a
      // hook that gives up on its step as the real one does when its bound passes
      const {observation} = liveFor([])
      vi.mocked(handle.fetch).mockImplementation(async () => new Promise<Response>(() => undefined))
      mocks.releaseRunV2.mockImplementation(
        async (options: {onSettled?: (quiet: boolean, signal: AbortSignal) => Promise<void>}) => {
          await Promise.race([
            options.onSettled?.(true, new AbortController().signal),
            new Promise(resolve => {
              setTimeout(resolve, 20)
            }),
          ])
          return outcome()
        },
      )

      // #when
      const result = await release({liveObservation: observation, usageSources: [SOURCE]})

      // #then the failure is there for the harness, and the usage is simply unknown
      expect(result.usage).toBeNull()
      expect(result.observed).toMatchObject({rootTerminal: {kind: 'failed'}, failure: {message: 'notice turn failed'}})
      const merged = mergeObservedTurn(executed(), result.observed as NonNullable<typeof result.observed>)
      expect(merged).toMatchObject({success: false, exitCode: 1, error: 'notice turn failed'})
    })

    it('ends the whole read at the shared deadline, with blank usage, shutdown going on and the failure kept as the outcome', async () => {
      // #given a failed final turn, a server whose requests hang until aborted, and a deadline that fires mid-read
      const deadline = new AbortController()
      // Only the budget (the first timeout the release makes) is ours to fire; every request keeps its own real bound.
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() => deadline.signal)
      const fetch = hangUntilAborted()
      vi.mocked(handle.fetch).mockImplementation(fetch)
      setTimeout(() => {
        deadline.abort()
      }, 10)
      const order: string[] = []
      const {observation} = liveFor(order)
      mocks.releaseRunV2.mockImplementation(
        async (options: {onSettled?: (quiet: boolean, signal: AbortSignal) => Promise<void>}) => {
          await options.onSettled?.(true, new AbortController().signal)
          order.push('shutdown')
          return outcome()
        },
      )

      // #when
      const startedAt = Date.now()
      const result = await release({liveObservation: observation, usageSources: [SOURCE]})

      // #then the read ended with the shared deadline (not a request's own bound, seconds later)
      expect(Date.now() - startedAt).toBeLessThan(2_000)

      // #and the budget was the declared one, the read ended with it, and shutdown and the outcome were unaffected
      expect(timeoutSpy).toHaveBeenCalledWith(USAGE_READ_BUDGET_MS)
      expect(fetch).toHaveBeenCalled()
      expect(result.usage).toEqual({tokens: null, cost: null, model: null})
      expect(order).toEqual(['stop', 'shutdown'])
      const merged = mergeObservedTurn(executed(), result.observed as NonNullable<typeof result.observed>)
      expect(merged).toMatchObject({success: false, error: 'notice turn failed'})
      expect(withSettledUsage(merged, result.usage ?? null)).toMatchObject({tokenUsage: null, cost: null})
    })
  })

  it('shares nothing between two runs released together: each stops its own observation', async () => {
    // #given two runs in one process, each with its own observation
    const order: string[] = []
    const first = liveFor(order)
    const second = liveFor(order)
    mocks.releaseRunV2.mockImplementation(
      async (options: {
        onSettled?: (quiet: boolean, signal: AbortSignal) => Promise<void>
        beforeShutdown?: (signal: AbortSignal) => Promise<void>
      }) => {
        await options.onSettled?.(true, new AbortController().signal)
        await options.beforeShutdown?.(new AbortController().signal)
        return outcome()
      },
    )

    // #when
    const [a, b] = await Promise.all([
      release({liveObservation: first.observation}),
      release({liveObservation: second.observation}),
    ])

    // #then
    expect(order).toEqual(['stop', 'stop'])
    expect(a.observed).not.toBe(b.observed)
  })

  describe('the pre-shutdown step is bounded', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('cuts a pre-shutdown request that never answers at its request bound and still prunes', async () => {
      // #given a fetch that only ends when its signal aborts, and a prune whose request goes through the bounded route
      vi.useFakeTimers()
      const hanging = vi.fn(
        async (_path: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {once: true})
          }),
      )
      const hangingHandle = {...handle, fetch: hanging} as unknown as OpenCodeV2ServerHandle
      mocks.pruneSessionsV2.mockImplementation(async (options: {fetchRoute: OpenCodeV2ServerHandle['fetch']}) => {
        await options.fetchRoute('/api/session').catch(() => undefined)
        return {prunedCount: 0, remainingCount: 0}
      })
      mocks.releaseRunV2.mockImplementation(
        async (options: {beforeShutdown?: (signal: AbortSignal) => Promise<void>}) => {
          await options.beforeShutdown?.(new AbortController().signal)
          return outcome()
        },
      )
      let done = false

      // #when the request goes out and never answers
      const pending = release({serverHandle: hangingHandle}).then(() => {
        done = true
      })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(done).toBe(false)
      await vi.advanceTimersByTimeAsync(PRE_SHUTDOWN_REQUEST_TIMEOUT_MS)
      await pending

      // #then it was aborted at the bound, and the release went on
      expect(hanging).toHaveBeenCalledTimes(1)
      expect(mocks.pruneSessionsV2).toHaveBeenCalledTimes(1)
    })

    it('aborts a request when the phase signal aborts, whatever the request bound', async () => {
      // #given
      const phase = new AbortController()
      const seen: AbortSignal[] = []
      const bounded = boundRequests(
        async (_path, init) => {
          seen.push(init?.signal as AbortSignal)
          return new Response(null, {status: 204})
        },
        phase.signal,
        60_000,
      )

      // #when
      await bounded('/api/x')
      phase.abort()

      // #then
      expect(seen[0]?.aborted).toBe(true)
    })
  })
})

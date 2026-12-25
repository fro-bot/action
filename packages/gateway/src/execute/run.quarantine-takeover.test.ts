import type {CoordinationConfig, LockRecord, Result} from '@fro-bot/runtime'
import type {StopOpencodeError, StoppedServer} from '../workspace-api/types.js'

import {err, ok} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
/* eslint-disable perfectionist/sort-imports -- ./test-helpers.js must import before any real module
   it mocks, to register vi.mock() side effects before those modules are evaluated */
import {
  buildMockRunState,
  makeBinding,
  makeDefaultConcurrency,
  makeDefaultQueue,
  makeDeps,
  makeMessage,
  makeStopOpencodeFn,
  mockRunOpenCodeCoreV2,
  mockRuntime,
  setupHappyPath,
} from './test-helpers.js'
import * as runCoreModule from './run-core-shared.js'
import {createRepoQuiescenceChecker} from './repo-quiescence.js'
/* eslint-enable perfectionist/sort-imports */

// ---------------------------------------------------------------------------
// Composed: a quarantined run's lock decays past its TTL; a NEW acquisition for the same repo goes through the
// REAL acquireLock (in-memory store with real ETag semantics) and the REAL workspace checker. Only the workspace's
// stop answer is faked. An unconfirmed stop must keep the old lock in place and the new run unexecuted.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-04-24T18:00:00.000Z')
const LEASE_TTL_MS = 900_000

function createInMemoryLockConfig() {
  const objects = new Map<string, {data: string; etag: string}>()
  let version = 0
  const config: CoordinationConfig = {
    storeAdapter: {
      upload: vi.fn(async () => ok(undefined)),
      download: vi.fn(async () => ok(undefined)),
      list: vi.fn(async () => ok([])),
      getObject: vi.fn(async (key: string) => {
        const found = objects.get(key)
        return found === undefined ? err(new Error('NoSuchKey')) : ok({...found})
      }),
      conditionalPut: vi.fn(async (key: string, data: string, options: {ifNoneMatch?: string; ifMatch?: string}) => {
        const found = objects.get(key)
        if (options.ifNoneMatch === '*' && found !== undefined) return err(new Error('precondition failed'))
        if (options.ifMatch !== undefined && options.ifMatch !== found?.etag) {
          return err(new Error('precondition failed'))
        }
        version += 1
        const etag = `etag-${version}`
        objects.set(key, {data, etag})
        return ok({etag})
      }),
    },
    storeConfig: {enabled: true, bucket: 'test-bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
    lockTtlSeconds: 900,
    heartbeatIntervalMs: 30_000,
    staleThresholdMs: 60_000,
    pendingStaleThresholdMs: 30 * 60_000,
  }
  const lock = (): LockRecord | null => {
    const key = [...objects.keys()].find(candidate => candidate.includes('/locks/'))
    return key === undefined ? null : (JSON.parse(objects.get(key)?.data ?? 'null') as LockRecord)
  }
  return {config, lock}
}

function checkerAnswering(answer: Result<StoppedServer, StopOpencodeError>) {
  const stopServer = vi.fn(async (_runId: string) => answer)
  const check = createRepoQuiescenceChecker({
    stopServer,
    isRunOwned: () => false,
    logger: {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()},
  })
  return {check, stopServer}
}

async function quarantineThenExpire() {
  const {runMention, QUARANTINE_HOLD_WINDOW_MS} = await import('./run.js')
  const actual = await vi.importActual<typeof import('@fro-bot/runtime')>('@fro-bot/runtime')
  const stopFn = vi.fn().mockResolvedValue({
    success: true,
    data: {runEtag: 'run-etag', lockEtag: 'lock-etag', runState: buildMockRunState()},
  })
  setupHappyPath({stop: stopFn})
  mockRuntime.acquireLock.mockImplementation(actual.acquireLock)
  mockRunOpenCodeCoreV2.mockRejectedValueOnce(
    new runCoreModule.RunCoreError('session-error', 'Session error: LLM quota exceeded'),
  )
  const store = createInMemoryLockConfig()

  // First run: acquires the lock, quarantines, holds, then stops renewing after the hold window.
  await runMention(
    makeMessage(),
    makeBinding(),
    makeDeps({coordinationConfig: store.config, stopOpencode: makeStopOpencodeFn('unconfirmed')}),
  )
  await vi.advanceTimersByTimeAsync(QUARANTINE_HOLD_WINDOW_MS + 1_000)
  const firstHolder = store.lock()

  // Lease TTL then elapses with nobody renewing.
  await vi.advanceTimersByTimeAsync(LEASE_TTL_MS)

  return {runMention, store, stopFn, firstHolder}
}

describe('quarantined lock decay → new acquisition (composed)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['the exit cannot be confirmed', err({kind: 'exit-unconfirmed' as const})],
    ['the workspace cannot be reached', err({kind: 'network-error' as const})],
  ])('keeps the expired lock in place when %s, and the new run never executes', async (_label, answer) => {
    // #given — quarantined run held its window, heartbeat stopped, lock was not released, TTL has passed
    const {runMention, store, stopFn, firstHolder} = await quarantineThenExpire()
    expect(stopFn).toHaveBeenCalledOnce()
    expect(mockRuntime.releaseLock).not.toHaveBeenCalled()
    expect(firstHolder).not.toBeNull()
    const logger = {debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn()}
    const checker = checkerAnswering(answer)
    const deps = makeDeps({
      coordinationConfig: store.config,
      checkRepoQuiescence: checker.check,
      concurrency: makeDefaultConcurrency(),
      queue: makeDefaultQueue(),
      logger,
    })

    // #when — a NEW run for the same repo tries to acquire
    await runMention(makeMessage(), makeBinding(), deps)

    // #then — it asked to stop the recorded run, and left its lock
    expect(checker.stopServer).toHaveBeenCalledExactlyOnceWith(firstHolder?.run_id)
    expect(store.lock()).toEqual(firstHolder)
    expect(mockRunOpenCodeCoreV2).toHaveBeenCalledOnce()
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({outcome: 'expired-holder'}),
      'run: expired lease not corroborated — not taking over',
    )
  })

  it('a confirmed stop lets the same new acquisition replace the expired lock', async () => {
    // #given
    const {runMention, store, firstHolder} = await quarantineThenExpire()
    const checker = checkerAnswering(ok('stopped'))
    const deps = makeDeps({
      coordinationConfig: store.config,
      checkRepoQuiescence: checker.check,
      concurrency: makeDefaultConcurrency(),
      queue: makeDefaultQueue(),
    })

    // #when
    await runMention(makeMessage(), makeBinding(), deps)

    // #then
    expect(checker.stopServer).toHaveBeenCalledExactlyOnceWith(firstHolder?.run_id)
    expect(mockRunOpenCodeCoreV2).toHaveBeenCalledTimes(2)
  })
})

import type {OpenCodeV2ServerHandle, OwnershipLedger} from '@fro-bot/runtime'
import type {LeaseController} from './phases/acquire-lock.js'
import type {BootstrapPhaseResult} from './phases/bootstrap.js'
import type {RoutingPhaseResult} from './phases/routing.js'
import {beforeEach, describe, expect, it, vi} from 'vitest'
import {createLogger} from '../shared/logger.js'
import {setActionOutputs, setUsageOutputs} from './config/outputs.js'
import {run} from './run.js'

vi.mock('@actions/core', () => ({
  getInput: vi.fn(() => ''),
  saveState: vi.fn(),
  setFailed: vi.fn(),
}))

vi.mock('../features/agent/index.js', () => ({
  applyTerminalReaction: vi.fn(),
}))

vi.mock('../features/observability/index.js', () => ({
  createMetricsCollector: vi.fn(() => ({
    start: vi.fn(),
    end: vi.fn(),
    recordError: vi.fn(),
  })),
  writeInvocationOutcomeSummary: vi.fn(),
}))

vi.mock('../shared/logger.js', () => ({
  createLogger: vi.fn(() => ({
    info: vi.fn(),
    debug: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
  })),
}))

vi.mock('./config/outputs.js', () => ({
  setActionOutputs: vi.fn(),
  setInvocationOutcomeOutput: vi.fn(),
  setUsageOutputs: vi.fn(),
}))

vi.mock('./config/state-keys.js', () => ({
  STATE_KEYS: {
    SHOULD_SAVE_CACHE: 'should-save-cache',
    CACHE_SAVED: 'cache-saved',
  },
}))

vi.mock('./phases/acknowledge.js', () => ({
  runAcknowledge: vi.fn(),
}))

vi.mock('./phases/bootstrap.js', () => ({
  runBootstrap: vi.fn(),
}))

vi.mock('./phases/cache-restore.js', () => ({
  runCacheRestore: vi.fn(),
}))

vi.mock('./phases/gh-config.js', () => ({
  releaseRunGhConfig: vi.fn(async () => undefined),
}))

vi.mock('./phases/cleanup.js', () => ({
  runCleanup: vi.fn().mockResolvedValue({quiescenceConfirmed: true, continuityUnverified: false}),
}))

vi.mock('./phases/coordination-decline.js', () => ({
  runCoordinationDecline: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./phases/coordination-clear.js', () => ({
  runBlockedLabelClear: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('./phases/dedup.js', () => ({
  runDedup: vi.fn(),
  saveDedupMarker: vi.fn(),
}))

vi.mock('./phases/acquire-lock.js', () => ({
  runAcquireLock: vi.fn(),
}))

// Lets one test drive the REAL runAcquireLock against a rejecting lock primitive.
vi.mock('@fro-bot/runtime', async importOriginal => {
  const original = await importOriginal<typeof import('@fro-bot/runtime')>()
  return {...original, acquireLock: vi.fn(), createS3Adapter: vi.fn(() => ({}))}
})

vi.mock('./phases/execute.js', () => ({
  computeDrainDeadlineMs: vi.fn(() => 60_000),
  runExecute: vi.fn(),
  resolveRequestedOutputModeState: vi.fn(() => 'omitted'),
}))

vi.mock('./phases/finalize.js', () => ({
  runFinalize: vi.fn(),
  runFinalizeWithResult: vi.fn().mockResolvedValue({exitCode: 0, deliveryKind: 'none'}),
}))

// Only the release itself is faked: the options builder stays real, so these tests assert the handoff `run.ts` makes.
vi.mock('./phases/release-v2.js', async importOriginal => ({
  ...(await importOriginal<typeof import('./phases/release-v2.js')>()),
  runReleaseV2: vi.fn(async () => ({
    drain: {expired: false, cancelledCount: 0, settledCount: 0, unknownCount: 0},
    persistenceDeclineReason: undefined,
  })),
}))

vi.mock('./phases/review-reconciliation.js', () => ({
  runReviewReconciliation: vi.fn().mockResolvedValue(undefined),
}))

const reviewDeliveryReceiptOpsMocks = vi.hoisted(() => ({
  createReviewDeliveryReceiptOperations: vi.fn(() => ({
    reserve: vi.fn(),
    recordDelivered: vi.fn(),
    release: vi.fn(),
  })),
}))

vi.mock('../services/github/review-delivery-receipt.js', () => ({
  createReviewDeliveryReceiptOperations: reviewDeliveryReceiptOpsMocks.createReviewDeliveryReceiptOperations,
}))

vi.mock('./phases/routing.js', () => ({
  runRouting: vi.fn(),
}))

vi.mock('./phases/session-prep.js', () => ({
  runSessionPrep: vi.fn(),
}))

function createBootstrap(): BootstrapPhaseResult {
  return {
    inputs: {
      githubToken: 'github-token',
      authJson: '{}',
      trustedHeadSha: '',
      prompt: null,
      systemPromptAppend: null,
      outputMode: 'auto',
      sessionRetention: 50,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
      agent: null,
      model: null,
      timeoutMs: 1_000,
      serverBootstrapTimeoutMs: 5000,
      opencodeVersion: '2.2.6',
      skipCache: false,
      systematicVersion: '1.0.0',
      opencodeConfig: null,
      systematicConfig: null,
      dedupWindow: 0,
      responseMode: 'github',
      credentialEvents: [],
      expectDelivery: {kind: 'off'},
      reviewSkipLabel: null,
      brokeredPushExtraPaths: [],
      repoSkills: false,
      isolateAgent: false,
      agentStateHome: null,
      tracing: {enabled: false},
    },
    logger: createLogger({phase: 'test'}),
    opencodeResult: {path: 'opencode', version: '2.2.6'},
    delivery: 'model-gh',
    credential: 'provision',
    responseFilePath: null,
    expectDelivery: {kind: 'off'},
    responseFilePathCandidates: null,
    trustedHeadSha: '',
    sandboxTools: null,
  }
}

function createRouting(): RoutingPhaseResult {
  return {
    githubClient: {} as RoutingPhaseResult['githubClient'],
    triggerResult: {
      shouldProcess: true,
      context: {
        eventType: 'pull_request',
        eventName: 'pull_request',
        repo: {owner: 'owner', repo: 'repo'},
        ref: 'refs/pull/42/merge',
        sha: 'sha',
        runId: 123,
        actor: 'actor',
        action: 'opened',
        author: {login: 'author', association: 'CONTRIBUTOR', isBot: false},
        target: null,
        commentBody: null,
        commentId: null,
        hasMention: false,
        command: null,
        isBotReviewRequested: false,
        raw: {},
      },
    },
    agentContext: {
      eventName: 'pull_request',
      repo: 'owner/repo',
      ref: 'refs/pull/42/merge',
      actor: 'actor',
      runId: '123',
      issueNumber: 42,
      issueTitle: 'Review pull request',
      issueType: 'pr',
      commentBody: null,
      commentAuthor: null,
      commentId: null,
      defaultBranch: 'main',
      diffContext: null,
      hydratedContext: null,
      authorAssociation: 'CONTRIBUTOR',
      isRequestedReviewer: false,
    },
    botLogin: 'fro-bot',
  }
}

async function runWithFailedCacheRestore() {
  const {runBootstrap} = await import('./phases/bootstrap.js')
  const {runRouting} = await import('./phases/routing.js')
  const {runDedup} = await import('./phases/dedup.js')
  const {runAcquireLock} = await import('./phases/acquire-lock.js')
  const {runAcknowledge} = await import('./phases/acknowledge.js')
  const {runCacheRestore} = await import('./phases/cache-restore.js')

  const bootstrap = createBootstrap()
  vi.mocked(runBootstrap).mockResolvedValue(bootstrap)
  vi.mocked(runRouting).mockResolvedValue(createRouting())
  vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: {entityType: 'pr', entityNumber: 42}})
  vi.mocked(runAcquireLock).mockResolvedValue({outcome: 's3-disabled'})
  vi.mocked(runAcknowledge).mockResolvedValue({
    repo: 'owner/repo',
    eventType: 'issue_comment',
    commentId: 99,
    issueNumber: 42,
    issueType: 'pr',
    botLogin: 'fro-bot',
  })
  vi.mocked(runCacheRestore).mockResolvedValue(null)
  return run()
}

describe('run', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  const unavailableOutputModeMigration = {
    requested: 'omitted' as const,
    resolved: null,
  }

  function expectUnavailableOutputs(): void {
    expect(vi.mocked(setActionOutputs)).toHaveBeenCalledWith({
      sessionId: null,
      resolvedOutputMode: null,
      outputModeMigration: unavailableOutputModeMigration,
      deliveryKind: 'none',
      cacheStatus: 'miss',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      duration: expect.any(Number),
    })
    expect(vi.mocked(setActionOutputs)).toHaveBeenCalledTimes(1)
    // No turn ran, so there is no usage to report.
    expect(vi.mocked(setUsageOutputs)).toHaveBeenCalledWith(null)
  }

  it('emits empty resolved-output-mode when bootstrap fails', async () => {
    const {runBootstrap} = await import('./phases/bootstrap.js')

    vi.mocked(runBootstrap).mockResolvedValue(null)

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(setActionOutputs)).toHaveBeenCalledWith({
      sessionId: null,
      resolvedOutputMode: null,
      outputModeMigration: unavailableOutputModeMigration,
      deliveryKind: 'none',
      cacheStatus: 'miss',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      duration: expect.any(Number),
    })
  })

  it('preserves the requested output-mode state when bootstrap fails before resolution', async () => {
    // #given an explicit output-mode input that is available before bootstrap completes
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {resolveRequestedOutputModeState} = await import('./phases/execute.js')

    vi.mocked(resolveRequestedOutputModeState).mockReturnValueOnce('explicit')
    vi.mocked(runBootstrap).mockResolvedValue(null)

    // #when bootstrap fails before an event-bound mode can be resolved
    const exitCode = await run()

    // #then the unavailable result preserves the request while keeping resolution null
    expect(exitCode).toBe(1)
    expect(vi.mocked(setActionOutputs)).toHaveBeenCalledWith(
      expect.objectContaining({
        outputModeMigration: {requested: 'explicit', resolved: null},
      }),
    )
  })

  it('emits empty resolved-output-mode when an unhandled error reaches the catch block', async () => {
    const {runBootstrap} = await import('./phases/bootstrap.js')

    vi.mocked(runBootstrap).mockRejectedValue(new Error('boom'))

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(setActionOutputs)).toHaveBeenCalledWith({
      sessionId: null,
      resolvedOutputMode: null,
      outputModeMigration: unavailableOutputModeMigration,
      deliveryKind: 'none',
      cacheStatus: 'miss',
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      duration: expect.any(Number),
    })
  })

  it('emits the unavailable output contract when routing skips before execution', async () => {
    // #given bootstrap succeeds but routing intentionally declines the event
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {setInvocationOutcomeOutput} = await import('./config/outputs.js')
    const {saveDedupMarker} = await import('./phases/dedup.js')
    const {writeInvocationOutcomeSummary} = await import('../features/observability/index.js')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue({
      skipped: true,
      skipReason: 'unauthorized_author',
      skipMessage: "Author association 'CONTRIBUTOR' is not authorized",
      context: createRouting().triggerResult.context,
    })

    // #when the run reaches the pre-execute routing skip
    const exitCode = await run()

    // #then the skip remains successful and publishes the stable empty contract
    expect(exitCode).toBe(0)
    expectUnavailableOutputs()
    // #and this invocation attempted no delivery, so it is reported as 'skipped' -- not the
    // 'succeeded' a stale exitCode===0 read would previously have produced, and not the
    // 'incomplete' that would force the exit code to 1 for every routine skip
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('skipped')
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    // #and the routing skip reason is carried into the outcome summary
    expect(vi.mocked(writeInvocationOutcomeSummary)).toHaveBeenCalledWith('skipped', [], expect.anything(), {
      reason: 'unauthorized_author',
      message: "Author association 'CONTRIBUTOR' is not authorized",
    })
  })

  it('emits the unavailable output contract when dedup suppresses execution', async () => {
    // #given routing succeeds but the dedup sentinel suppresses this run
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {setInvocationOutcomeOutput} = await import('./config/outputs.js')
    const {saveDedupMarker} = await import('./phases/dedup.js')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: false, entity: null})

    // #when the run reaches the dedup skip
    const exitCode = await run()

    // #then the run exits successfully, publishes outputs, and does not acquire a lock
    expect(exitCode).toBe(0)
    expectUnavailableOutputs()
    expect(runAcquireLock).not.toHaveBeenCalled()
    // #and a deduplicated repeat is reported as 'skipped', not 'succeeded'
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('skipped')
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
  })

  it('emits the unavailable output contract when the coordination lock is held', async () => {
    // #given routing and dedup succeed but another surface holds the coordination lock --
    // dedup succeeding first means both dedupEntity and triggerContext are already
    // populated by the time the lock check short-circuits the run, so only the 'skipped'
    // outcome (not a stale 'succeeded') stops the dedup marker from being saved below
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup, saveDedupMarker} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {setInvocationOutcomeOutput} = await import('./config/outputs.js')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: {entityType: 'pr', entityNumber: 42}})
    const holder = {
      repo: 'owner/repo',
      holder_id: 'action:999:1',
      surface: 'github' as const,
      acquired_at: '2026-10-05T00:00:00.000Z',
      ttl_seconds: 900,
      run_id: '999',
    }
    vi.mocked(runAcquireLock).mockResolvedValue({outcome: 'held-by-other', holder, reason: 'active-holder'})

    // #when the run reaches the coordination-lock skip
    const exitCode = await run()

    // #then the run exits successfully with outputs and does not acknowledge or execute
    expect(exitCode).toBe(0)
    expectUnavailableOutputs()
    const {runAcknowledge} = await import('./phases/acknowledge.js')
    const {runExecute} = await import('./phases/execute.js')
    expect(runAcknowledge).not.toHaveBeenCalled()
    expect(runExecute).not.toHaveBeenCalled()
    // #and a lock-contended run is reported as 'skipped', not 'succeeded' -- and, because a
    // contended run delivered nothing, it must not mark itself deduplicated even though a
    // dedup entity was already assigned before the lock check ran
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('skipped')
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    // #and the decline is made visible (summary + warning + label) with the lock outcome and holder
    const {runCoordinationDecline} = await import('./phases/coordination-decline.js')
    expect(vi.mocked(runCoordinationDecline)).toHaveBeenCalledWith(
      expect.objectContaining({holder, reason: 'active-holder', responseMode: 'github'}),
    )
    // #and session persistence is blocked: cleanup is told to decline the save, and the post hook is disabled
    const {runCleanup} = await import('./phases/cleanup.js')
    expect(vi.mocked(runCleanup)).toHaveBeenCalledWith(expect.objectContaining({skipSessionPersistence: true}))
    const core = await import('@actions/core')
    expect(vi.mocked(core.saveState)).toHaveBeenLastCalledWith('should-save-cache', 'false')
  })

  it('fails closed without acknowledging, restoring cache, or executing when S3 lock acquisition errors', async () => {
    // #given S3 coordination is configured but acquisition returned an error (store/config/network)
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup, saveDedupMarker} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runAcknowledge} = await import('./phases/acknowledge.js')
    const {runCacheRestore} = await import('./phases/cache-restore.js')
    const {runExecute} = await import('./phases/execute.js')
    const {setInvocationOutcomeOutput} = await import('./config/outputs.js')
    const {runCoordinationDecline} = await import('./phases/coordination-decline.js')
    const core = await import('@actions/core')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: {entityType: 'pr', entityNumber: 42}})
    vi.mocked(runAcquireLock).mockResolvedValue({outcome: 'error', error: new Error('S3 unreachable')})

    // #when the run reaches the lock phase
    const exitCode = await run()

    // #then it exits 1 with invocation-outcome=failed and an error annotation, and nothing runs after it
    expect(exitCode).toBe(1)
    expect(vi.mocked(core.setFailed)).toHaveBeenCalledWith(expect.stringContaining('S3 unreachable'))
    expectUnavailableOutputs()
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('failed')
    expect(runAcknowledge).not.toHaveBeenCalled()
    expect(runCacheRestore).not.toHaveBeenCalled()
    expect(runExecute).not.toHaveBeenCalled()
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(runCoordinationDecline)).not.toHaveBeenCalled()
    // #and the fail-closed run must not persist session state either
    const {runCleanup} = await import('./phases/cleanup.js')
    expect(vi.mocked(runCleanup)).toHaveBeenCalledWith(expect.objectContaining({skipSessionPersistence: true}))
    expect(vi.mocked(core.saveState)).toHaveBeenLastCalledWith('should-save-cache', 'false')
  })

  it('passes response-mode none to the coordination decline so it skips labeling', async () => {
    // #given a contended lock under response-mode none
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runCoordinationDecline} = await import('./phases/coordination-decline.js')
    const bootstrap = createBootstrap()
    vi.mocked(runBootstrap).mockResolvedValue({...bootstrap, inputs: {...bootstrap.inputs, responseMode: 'none'}})
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: null})
    vi.mocked(runAcquireLock).mockResolvedValue({outcome: 'held-by-other', holder: null, reason: 'conflict'})

    // #when the run is declined
    expect(await run()).toBe(0)

    // #then the parsed response mode reaches the decline
    expect(vi.mocked(runCoordinationDecline)).toHaveBeenCalledWith(expect.objectContaining({responseMode: 'none'}))
  })

  it('fails closed when the lock primitive rejects (thrown, not returned, error)', async () => {
    // #given S3 is configured and the lock primitive itself rejects, driven through the real runAcquireLock
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runCacheRestore} = await import('./phases/cache-restore.js')
    const {runCleanup} = await import('./phases/cleanup.js')
    const {setInvocationOutcomeOutput} = await import('./config/outputs.js')
    const {acquireLock} = await import('@fro-bot/runtime')
    const core = await import('@actions/core')
    const actual = await vi.importActual<typeof import('./phases/acquire-lock.js')>('./phases/acquire-lock.js')

    const bootstrap = createBootstrap()
    vi.mocked(runBootstrap).mockResolvedValue({
      ...bootstrap,
      inputs: {...bootstrap.inputs, storeConfig: {enabled: true, bucket: 'b', region: 'us-east-1', prefix: 'p'}},
    })
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: null})
    vi.mocked(runAcquireLock).mockImplementation(actual.runAcquireLock)
    vi.mocked(acquireLock).mockRejectedValue(new Error('socket hang up'))

    // #when the run reaches the lock phase
    const exitCode = await run()

    // #then the throw is treated like any other lock error: exit 1, failed, no persistence, nothing restored
    expect(exitCode).toBe(1)
    expect(vi.mocked(core.setFailed)).toHaveBeenCalledWith(expect.stringContaining('socket hang up'))
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('failed')
    expect(runCacheRestore).not.toHaveBeenCalled()
    expect(vi.mocked(runCleanup)).toHaveBeenCalledWith(expect.objectContaining({skipSessionPersistence: true}))
    expect(vi.mocked(core.saveState)).toHaveBeenLastCalledWith('should-save-cache', 'false')
  })

  it('emits failed (not succeeded) when bootstrap fails, matching the returned exit code', async () => {
    // #given bootstrap fails -- an early `return 1` whose value `finally` cannot see or
    // change (return expressions evaluate before `finally` runs)
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {setInvocationOutcomeOutput} = await import('./config/outputs.js')
    const {saveDedupMarker} = await import('./phases/dedup.js')

    vi.mocked(runBootstrap).mockResolvedValue(null)

    // #when the run fails to bootstrap
    const exitCode = await run()

    // #then the run reports failed -- not the 'succeeded' the stale exitCode===0 read in
    // `finally` used to produce for this exact path
    expect(exitCode).toBe(1)
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('failed')
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
  })

  it('emits failed (not succeeded) when cache restore fails', async () => {
    // #given bootstrap, routing, dedup, and lock acquisition all succeed, but cache restore
    // fails -- another early `return 1` with the same finally-cannot-see-the-return shape
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runAcknowledge} = await import('./phases/acknowledge.js')
    const {runCacheRestore} = await import('./phases/cache-restore.js')
    const {setInvocationOutcomeOutput} = await import('./config/outputs.js')
    const {saveDedupMarker} = await import('./phases/dedup.js')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: {entityType: 'pr', entityNumber: 42}})
    vi.mocked(runAcquireLock).mockResolvedValue({outcome: 's3-disabled'})
    vi.mocked(runAcknowledge).mockResolvedValue({
      repo: 'owner/repo',
      eventType: 'issue_comment',
      commentId: 99,
      issueNumber: 42,
      issueType: 'pr',
      botLogin: 'fro-bot',
    })
    vi.mocked(runCacheRestore).mockResolvedValue(null)

    // #when the run fails to restore cache
    const exitCode = await run()

    // #then the run reports failed -- not 'succeeded', and no dedup marker is written for a
    // run that never delivered anything
    expect(exitCode).toBe(1)
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('failed')
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
  })

  describe('when cache restore fails', () => {
    it('declines to persist session state when the OpenCode V2 start failed, so nothing is saved', async () => {
      // #given a V2 run whose start failed (credentials, a gate, or the V1 import wait)
      const core = await import('@actions/core')
      const {runCleanup} = await import('./phases/cleanup.js')

      // #when
      const exitCode = await runWithFailedCacheRestore()

      // #then cleanup is told not to save, with the reason, and the post hook is disabled
      expect(exitCode).toBe(1)
      const options = vi.mocked(runCleanup).mock.calls[0]?.[0]
      expect(options?.skipSessionPersistence).toBe(true)
      expect(options?.persistenceDeclineReason).toContain('OpenCode V2 server did not complete its start')
      expect(vi.mocked(core.saveState)).toHaveBeenLastCalledWith('should-save-cache', 'false')
    })
  })

  it('drains owned work after execution and strictly before review reconciliation, finalize (publish), and cleanup (prune/shutdown/persist/release)', async () => {
    // #given a full happy path through every phase up to and past execution, with an
    // acquired coordination lock so the lease renewal controller has a real identity to
    // trace into cleanup
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runAcknowledge} = await import('./phases/acknowledge.js')
    const {runCacheRestore} = await import('./phases/cache-restore.js')
    const {runSessionPrep} = await import('./phases/session-prep.js')
    const {runExecute, computeDrainDeadlineMs} = await import('./phases/execute.js')
    const {runReleaseV2} = await import('./phases/release-v2.js')
    const {runReviewReconciliation} = await import('./phases/review-reconciliation.js')
    const {runFinalizeWithResult} = await import('./phases/finalize.js')
    const {runCleanup} = await import('./phases/cleanup.js')

    const callOrder: string[] = []
    // Identity markers, not shapes: the wiring under test is "does the same instance reach
    // the next phase", which a same-shaped stand-in would not catch.
    const ledgerInstance = {} as OwnershipLedger
    const renewalController: LeaseController = {
      hasFailed: () => false,
      currentEtag: () => 'lock-etag-renewed',
      stop: vi.fn().mockResolvedValue(undefined),
    }
    // A deliberately arbitrary, non-round value: if the release's deadline were ever pinned
    // to a hardcoded literal instead of derived from `computeDrainDeadlineMs`'s return, this
    // value would not appear and the assertion below would fail for the right reason.
    const derivedDeadlineMs = 741_213
    vi.stubEnv('GITHUB_WORKSPACE', '/github/workspace')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: null})
    vi.mocked(runAcquireLock).mockResolvedValue({
      outcome: 'acquired',
      lockEtag: 'lock-etag',
      renewal: renewalController,
    })
    vi.mocked(runAcknowledge).mockResolvedValue({
      repo: 'owner/repo',
      eventType: 'issue_comment',
      commentId: null,
      issueNumber: 42,
      issueType: 'pr',
      botLogin: 'fro-bot',
    })
    vi.mocked(runCacheRestore).mockImplementation(async () => {
      callOrder.push('cache-restore')
      return {
        cacheResult: {hit: false, key: 'cache-key', restoredPath: '', corrupted: false, source: 'cache'},
        cacheStatus: 'miss',
        serverHandle: {
          url: 'http://127.0.0.1:4096',
          shutdown: vi.fn(),
        } as unknown as OpenCodeV2ServerHandle,
      }
    })
    vi.mocked(runSessionPrep).mockResolvedValue({
      recentSessions: [],
      priorWorkContext: [],
      attachmentResult: null,
      normalizedWorkspace: '/workspace',
      logicalKey: null,
      continueSessionId: null,
      isContinuation: false,
      sessionTitle: null,
    })
    vi.mocked(runExecute).mockImplementation(async () => {
      callOrder.push('execute')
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
        resolvedOutputMode: 'branch-pr',
        outputModeMigration: {requested: 'omitted', resolved: 'branch-pr'},
        observationGap: false,
        recoveryBoundaryUnresolved: false,
        executionDurationMs: 10,
        ownershipLedger: ledgerInstance,
      }
    })
    vi.mocked(computeDrainDeadlineMs).mockReturnValue(derivedDeadlineMs)
    vi.mocked(runReleaseV2).mockImplementation(async () => {
      callOrder.push('drain')
      return {
        drain: {expired: false, cancelledCount: 0, settledCount: 0, unknownCount: 0},
        persistenceDeclineReason: undefined,
      }
    })
    vi.mocked(runReviewReconciliation).mockImplementation(async () => {
      callOrder.push('review-reconciliation')
      return {reconciled: false, reason: 'not-applicable'}
    })
    vi.mocked(runFinalizeWithResult).mockImplementation(async () => {
      callOrder.push('finalize')
      return {exitCode: 0, deliveryKind: 'none'}
    })
    vi.mocked(runCleanup).mockImplementation(async () => {
      callOrder.push('cleanup')
      return {quiescenceConfirmed: true, continuityUnverified: false}
    })

    // #when the run executes end to end
    const exitCode = await run()

    // #then drain runs after execution and strictly before review reconciliation
    // (which can post a review), finalize (which publishes the response), and
    // cleanup (prune, shutdown, persist, lock release) -- matching cleanup.test.ts's
    // ordering-assertion style
    expect(exitCode).toBe(0)
    expect(callOrder).toEqual(['cache-restore', 'execute', 'drain', 'review-reconciliation', 'finalize', 'cleanup'])

    // #then drain receives the same ledger instance execution produced (identity, not shape)
    // and the parent session id from the execute result -- a regression that dropped either
    // wire would silently disable drain while this test's ordering assertion stayed green
    expect(vi.mocked(runReleaseV2)).toHaveBeenCalledWith(
      expect.objectContaining({
        ledger: ledgerInstance,
        rootSessionId: 'ses_root',
      }),
    )
    vi.unstubAllEnvs()

    // #then drain's deadline is derived through computeDrainDeadlineMs from the remaining
    // timeout budget, not a hardcoded value -- assert both that the deadline actually used
    // is the function's return value, and that the function was fed the run's real timeout
    // and execution-duration inputs
    expect(vi.mocked(computeDrainDeadlineMs)).toHaveBeenCalledWith(1_000, 10)
    expect(vi.mocked(runReleaseV2)).toHaveBeenCalledWith(expect.objectContaining({deadlineMs: derivedDeadlineMs}))

    // #then cleanup receives the same ledger instance and the lease controller acquired
    // during the lock phase -- dropping either would silently disable persistence gating
    // or lease renewal while every other assertion in this run stayed green
    expect(vi.mocked(runCleanup)).toHaveBeenCalledWith(
      expect.objectContaining({
        ownershipLedger: ledgerInstance,
        leaseRenewal: renewalController,
      }),
    )
  })

  it('passes no lease to cleanup when no coordination lock was acquired', async () => {
    // #given the lock-free path: S3 coordination is disabled, so runAcquireLock never
    // produces a lease renewal controller
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runAcknowledge} = await import('./phases/acknowledge.js')
    const {runCacheRestore} = await import('./phases/cache-restore.js')
    const {runSessionPrep} = await import('./phases/session-prep.js')
    const {runExecute} = await import('./phases/execute.js')
    const {runCleanup} = await import('./phases/cleanup.js')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: null})
    vi.mocked(runAcquireLock).mockResolvedValue({outcome: 's3-disabled'})
    vi.mocked(runAcknowledge).mockResolvedValue({
      repo: 'owner/repo',
      eventType: 'issue_comment',
      commentId: null,
      issueNumber: 42,
      issueType: 'pr',
      botLogin: 'fro-bot',
    })
    vi.mocked(runCacheRestore).mockResolvedValue({
      cacheResult: {hit: false, key: 'cache-key', restoredPath: '', corrupted: false, source: 'cache'},
      cacheStatus: 'miss',
      serverHandle: {
        url: 'http://127.0.0.1:4096',
        shutdown: vi.fn(),
      } as unknown as OpenCodeV2ServerHandle,
    })
    vi.mocked(runSessionPrep).mockResolvedValue({
      recentSessions: [],
      priorWorkContext: [],
      attachmentResult: null,
      normalizedWorkspace: '/workspace',
      logicalKey: null,
      continueSessionId: null,
      isContinuation: false,
      sessionTitle: null,
    })
    vi.mocked(runExecute).mockResolvedValue({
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
      resolvedOutputMode: 'branch-pr',
      outputModeMigration: {requested: 'omitted', resolved: 'branch-pr'},
      observationGap: false,
      recoveryBoundaryUnresolved: false,
      executionDurationMs: 10,
    })

    // #when the run executes end to end without ever acquiring a lock
    const exitCode = await run()

    // #then the run still completes successfully, and cleanup is told explicitly that
    // there is no lease to renew or release -- it must not fail for want of one it never held
    expect(exitCode).toBe(0)
    expect(vi.mocked(runCleanup)).toHaveBeenCalledWith(
      expect.objectContaining({leaseRenewal: null, skipSessionPersistence: false}),
    )
  })
})

// Shared happy-path wiring for every phase up to and including drain -- each test below
// overrides only the specific fact under test (execution.observationGap, drain's
// unknownCount, finalize's exitCode, or cleanup's teardown safety evidence), so a test
// failing here fails for that one fact, not because the scaffolding drifted. Module-scoped
// (not nested in the describe below) since it closes over nothing test-local.
async function mockHappyPathThrough(overrides?: {
  readonly executionSuccess?: boolean
  readonly observationGap?: boolean
  readonly drainUnknownCount?: number
  readonly finalizeExitCode?: number
  readonly deliveryKind?: 'none' | 'comment' | 'review'
  readonly cleanupSafety?: {readonly quiescenceConfirmed: boolean; readonly continuityUnverified: boolean}
}): Promise<{
  readonly saveDedupMarker: typeof import('./phases/dedup.js').saveDedupMarker
  readonly applyTerminalReaction: typeof import('../features/agent/index.js').applyTerminalReaction
  readonly setInvocationOutcomeOutput: typeof import('./config/outputs.js').setInvocationOutcomeOutput
}> {
  const {runBootstrap} = await import('./phases/bootstrap.js')
  const {runRouting} = await import('./phases/routing.js')
  const {runDedup, saveDedupMarker} = await import('./phases/dedup.js')
  const {runAcquireLock} = await import('./phases/acquire-lock.js')
  const {runAcknowledge} = await import('./phases/acknowledge.js')
  const {runCacheRestore} = await import('./phases/cache-restore.js')
  const {runSessionPrep} = await import('./phases/session-prep.js')
  const {runExecute} = await import('./phases/execute.js')
  const {runReleaseV2} = await import('./phases/release-v2.js')
  const {runReviewReconciliation} = await import('./phases/review-reconciliation.js')
  const {runFinalizeWithResult} = await import('./phases/finalize.js')
  const {runCleanup} = await import('./phases/cleanup.js')
  const {applyTerminalReaction} = await import('../features/agent/index.js')
  const {setInvocationOutcomeOutput} = await import('./config/outputs.js')

  vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
  vi.mocked(runRouting).mockResolvedValue(createRouting())
  vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: {entityType: 'pr', entityNumber: 42}})
  vi.mocked(runAcquireLock).mockResolvedValue({outcome: 's3-disabled'})
  vi.mocked(runAcknowledge).mockResolvedValue({
    repo: 'owner/repo',
    eventType: 'issue_comment',
    commentId: 99,
    issueNumber: 42,
    issueType: 'pr',
    botLogin: 'fro-bot',
  })
  vi.mocked(runCacheRestore).mockResolvedValue({
    cacheResult: {hit: false, key: 'cache-key', restoredPath: '', corrupted: false, source: 'cache'},
    cacheStatus: 'miss',
    serverHandle: {
      url: 'http://127.0.0.1:4096',
      shutdown: vi.fn(),
    } as unknown as OpenCodeV2ServerHandle,
  })
  vi.mocked(runSessionPrep).mockResolvedValue({
    recentSessions: [],
    priorWorkContext: [],
    attachmentResult: null,
    normalizedWorkspace: '/workspace',
    logicalKey: null,
    continueSessionId: null,
    isContinuation: false,
    sessionTitle: null,
  })
  vi.mocked(runExecute).mockResolvedValue({
    success: overrides?.executionSuccess ?? true,
    exitCode: overrides?.executionSuccess === false ? 1 : 0,
    sessionId: 'ses_root',
    error: overrides?.executionSuccess === false ? 'boom' : null,
    tokenUsage: null,
    model: null,
    cost: null,
    prsCreated: [],
    commitsCreated: [],
    commentsPosted: 0,
    llmError: null,
    resolvedOutputMode: 'branch-pr',
    outputModeMigration: {requested: 'omitted', resolved: 'branch-pr'},
    observationGap: overrides?.observationGap ?? false,
    recoveryBoundaryUnresolved: false,
    executionDurationMs: 10,
    ownershipLedger: {} as OwnershipLedger,
  })
  const unknownCount = overrides?.drainUnknownCount ?? 0
  vi.mocked(runReleaseV2).mockResolvedValue({
    drain: {
      expired: unknownCount > 0,
      cancelledCount: 0,
      settledCount: 0,
      unknownCount,
    },
    persistenceDeclineReason: undefined,
  })
  vi.mocked(runReviewReconciliation).mockResolvedValue({reconciled: false, reason: 'not-applicable'})
  vi.mocked(runFinalizeWithResult).mockResolvedValue({
    exitCode: overrides?.finalizeExitCode ?? (overrides?.executionSuccess === false ? 1 : 0),
    deliveryKind: overrides?.deliveryKind ?? 'comment',
  })
  vi.mocked(runCleanup).mockResolvedValue(
    overrides?.cleanupSafety ?? {quiescenceConfirmed: true, continuityUnverified: false},
  )

  return {saveDedupMarker, applyTerminalReaction, setInvocationOutcomeOutput}
}

describe('invocation outcome cross-product (src/harness/outcome.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('useful response + observation gap -> incomplete, no dedup marker, no success reaction', async () => {
    // #given a clean, successful delivery, but the execution recorded an observation gap
    const {saveDedupMarker, applyTerminalReaction, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      observationGap: true,
    })

    // #when the run executes end to end
    const exitCode = await run()

    // #then exit code is forced non-zero, dedup is withheld, and the reaction reflects
    // incomplete -- not success, even though delivery itself succeeded
    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(applyTerminalReaction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'incomplete',
      expect.anything(),
    )
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('useful response + unresolved ownership (drain unknownCount > 0) -> incomplete, no dedup, no success reaction', async () => {
    // #given a clean, successful delivery, but drain could not confirm all owned work
    const {saveDedupMarker, applyTerminalReaction, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      drainUnknownCount: 2,
    })

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(applyTerminalReaction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'incomplete',
      expect.anything(),
    )
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('useful response + unconfirmed server quiescence (learned only from cleanup) -> incomplete, no dedup', async () => {
    // #given every execution/drain fact clean, but cleanup could not confirm the OpenCode
    // server actually quiesced before the checkpoint -- learned only AFTER finalize published
    const {saveDedupMarker, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      cleanupSafety: {quiescenceConfirmed: false, continuityUnverified: false},
    })

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('useful response + unverified lease continuity (learned only from cleanup) -> incomplete, no dedup', async () => {
    // #given every execution/drain fact clean, but the coordination lease's continuity was
    // never verified for this invocation
    const {saveDedupMarker, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      cleanupSafety: {quiescenceConfirmed: true, continuityUnverified: true},
    })

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('incomplete + review already delivered -> NO dedup marker (the old review carve-out is removed now that the receipt independently protects review delivery)', async () => {
    // #given an incomplete outcome (observation gap) whose finalize call already delivered a
    // review -- this case used to write the dedup marker anyway (a carve-out this repo has
    // since removed: services/github/review-delivery-receipt.ts now independently protects
    // every irreversible review submission with its own at-most-once reservation, so this
    // ordinary marker no longer needs to stand in for review idempotency)
    const {saveDedupMarker, applyTerminalReaction, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      observationGap: true,
      deliveryKind: 'review',
    })

    // #when the run executes end to end
    const exitCode = await run()

    // #then the marker is withheld like any other incomplete outcome -- deduplicatable is
    // strictly 'succeeded' now -- while the exit code and invocation-outcome/reaction still
    // report 'incomplete'
    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(applyTerminalReaction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'incomplete',
      expect.anything(),
    )
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('incomplete + comment already delivered (not review) -> no dedup marker, same withholding as the review case above (both now follow the ordinary rule)', async () => {
    // #given the same incomplete outcome, but finalize delivered only a comment
    const {saveDedupMarker, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      observationGap: true,
      deliveryKind: 'comment',
    })

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('incomplete + nothing delivered -> no dedup marker, complement of the review exception', async () => {
    // #given the same incomplete outcome, but finalize delivered nothing at all
    const {saveDedupMarker, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      observationGap: true,
      deliveryKind: 'none',
    })

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('the same response with no uncertainty -> existing successful behavior, unchanged: dedup saved, success reaction, exit 0', async () => {
    // #given every verification fact clean and delivery succeeded -- the complement of every
    // incomplete case above
    const {saveDedupMarker, applyTerminalReaction, setInvocationOutcomeOutput} = await mockHappyPathThrough({})

    const exitCode = await run()

    expect(exitCode).toBe(0)
    expect(vi.mocked(saveDedupMarker)).toHaveBeenCalledTimes(1)
    expect(vi.mocked(applyTerminalReaction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'succeeded',
      expect.anything(),
    )
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('succeeded')
  })

  it('hands the final outcome and response mode to the blocked-label clear after a succeeded run', async () => {
    // #given a clean successful run
    const {runBlockedLabelClear} = await import('./phases/coordination-clear.js')
    await mockHappyPathThrough({})

    // #when the run finishes
    expect(await run()).toBe(0)

    // #then the clear step receives the final 'succeeded' outcome and the parsed response mode
    expect(vi.mocked(runBlockedLabelClear)).toHaveBeenCalledWith(
      expect.objectContaining({outcome: 'succeeded', responseMode: 'github'}),
    )
  })

  it('hands a non-succeeded outcome to the blocked-label clear so it can no-op (incomplete run)', async () => {
    // #given an incomplete run (observation gap)
    const {runBlockedLabelClear} = await import('./phases/coordination-clear.js')
    await mockHappyPathThrough({observationGap: true})

    // #when the run finishes
    await run()

    // #then the outcome passed is not 'succeeded'
    expect(vi.mocked(runBlockedLabelClear)).toHaveBeenCalledWith(expect.objectContaining({outcome: 'incomplete'}))
  })

  it('hands a skipped outcome to the blocked-label clear when this run was lock-declined', async () => {
    // #given the lock is held by another run
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runBlockedLabelClear} = await import('./phases/coordination-clear.js')
    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: null})
    vi.mocked(runAcquireLock).mockResolvedValue({outcome: 'held-by-other', holder: null, reason: 'conflict'})

    // #when the run is declined
    expect(await run()).toBe(0)

    // #then the clear step is told the run was skipped (so it must not clear)
    expect(vi.mocked(runBlockedLabelClear)).toHaveBeenCalledWith(expect.objectContaining({outcome: 'skipped'}))
  })

  it('genuine failure + uncertainty -> failure preserved, incompleteness retained (still reports incomplete, not failed)', async () => {
    // #given execution failed AND verification is also incomplete
    const {saveDedupMarker, applyTerminalReaction, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      executionSuccess: false,
      observationGap: true,
      finalizeExitCode: 1,
    })

    const exitCode = await run()

    // #then incomplete (the stricter axis) wins the reported outcome, exit stays non-zero
    // either way, no dedup, no success reaction
    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(applyTerminalReaction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'incomplete',
      expect.anything(),
    )
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })

  it('genuine failure with no verification uncertainty -> failed (not incomplete), no dedup, no success reaction', async () => {
    // #given execution failed but every verification fact is clean -- the complement proving
    // incompleteness (not mere failure) is what selects 'incomplete' above
    const {saveDedupMarker, applyTerminalReaction, setInvocationOutcomeOutput} = await mockHappyPathThrough({
      executionSuccess: false,
      finalizeExitCode: 1,
    })

    const exitCode = await run()

    expect(exitCode).toBe(1)
    expect(vi.mocked(saveDedupMarker)).not.toHaveBeenCalled()
    expect(vi.mocked(applyTerminalReaction)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'failed',
      expect.anything(),
    )
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('failed')
  })
})

describe('knownExecutionVeto threading (src/harness/run.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  // The four-row matrix: knownExecutionVeto = observationGap || ownershipUnresolved
  // (ownershipUnresolved here is driven by drain's unknownCount > 0, its only lever in this
  // scaffolding). Each row asserts what BOTH consumers received, in one test per row.
  it.each([
    {observationGap: false, drainUnknownCount: 0, expectedVeto: false, label: 'false/false -> no veto'},
    {observationGap: true, drainUnknownCount: 0, expectedVeto: true, label: 'true/false -> veto'},
    {observationGap: false, drainUnknownCount: 1, expectedVeto: true, label: 'false/true -> veto'},
    {observationGap: true, drainUnknownCount: 1, expectedVeto: true, label: 'true/true -> veto'},
  ])(
    '$label: reconciliation and finalize both receive knownExecutionVeto=$expectedVeto',
    async ({observationGap, drainUnknownCount, expectedVeto}) => {
      // #given execution/drain produce the given observationGap/ownershipUnresolved combination
      const {runReviewReconciliation} = await import('./phases/review-reconciliation.js')
      const {runFinalizeWithResult} = await import('./phases/finalize.js')
      await mockHappyPathThrough({observationGap, drainUnknownCount})

      // #when the run executes end to end
      await run()

      // #then both consumers receive the identical derived boolean
      expect(vi.mocked(runReviewReconciliation)).toHaveBeenCalledWith(
        expect.objectContaining({knownExecutionVeto: expectedVeto}),
        expect.anything(),
      )
      expect(vi.mocked(runFinalizeWithResult)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({knownExecutionVeto: expectedVeto}),
      )
    },
  )

  it('an unresolved recovery boundary (execution.recoveryBoundaryUnresolved) alone reaches the veto', async () => {
    // #given drain itself settles cleanly (unknownCount: 0), but the overflow-recovery
    // boundary carries its own unresolved ownership fact forward -- run.ts ORs this into
    // ownershipUnresolved separately from drain's own unknownCount
    const {runBootstrap} = await import('./phases/bootstrap.js')
    const {runRouting} = await import('./phases/routing.js')
    const {runDedup} = await import('./phases/dedup.js')
    const {runAcquireLock} = await import('./phases/acquire-lock.js')
    const {runAcknowledge} = await import('./phases/acknowledge.js')
    const {runCacheRestore} = await import('./phases/cache-restore.js')
    const {runSessionPrep} = await import('./phases/session-prep.js')
    const {runExecute} = await import('./phases/execute.js')
    const {runReleaseV2} = await import('./phases/release-v2.js')
    const {runReviewReconciliation} = await import('./phases/review-reconciliation.js')
    const {runFinalizeWithResult} = await import('./phases/finalize.js')
    const {runCleanup} = await import('./phases/cleanup.js')

    vi.mocked(runBootstrap).mockResolvedValue(createBootstrap())
    vi.mocked(runRouting).mockResolvedValue(createRouting())
    vi.mocked(runDedup).mockResolvedValue({shouldProceed: true, entity: {entityType: 'pr', entityNumber: 42}})
    vi.mocked(runAcquireLock).mockResolvedValue({outcome: 's3-disabled'})
    vi.mocked(runAcknowledge).mockResolvedValue({
      repo: 'owner/repo',
      eventType: 'issue_comment',
      commentId: 99,
      issueNumber: 42,
      issueType: 'pr',
      botLogin: 'fro-bot',
    })
    vi.mocked(runCacheRestore).mockResolvedValue({
      cacheResult: {hit: false, key: 'cache-key', restoredPath: '', corrupted: false, source: 'cache'},
      cacheStatus: 'miss',
      serverHandle: {
        url: 'http://127.0.0.1:4096',
        shutdown: vi.fn(),
      } as unknown as OpenCodeV2ServerHandle,
    })
    vi.mocked(runSessionPrep).mockResolvedValue({
      recentSessions: [],
      priorWorkContext: [],
      attachmentResult: null,
      normalizedWorkspace: '/workspace',
      logicalKey: null,
      continueSessionId: null,
      isContinuation: false,
      sessionTitle: null,
    })
    vi.mocked(runExecute).mockResolvedValue({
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
      resolvedOutputMode: 'branch-pr',
      outputModeMigration: {requested: 'omitted', resolved: 'branch-pr'},
      observationGap: false,
      recoveryBoundaryUnresolved: true,
      executionDurationMs: 10,
      ownershipLedger: {} as OwnershipLedger,
    })
    vi.mocked(runReleaseV2).mockResolvedValue({
      drain: {expired: false, cancelledCount: 0, settledCount: 0, unknownCount: 0},
      persistenceDeclineReason: undefined,
    })
    vi.mocked(runReviewReconciliation).mockResolvedValue({reconciled: false, reason: 'not-applicable'})
    vi.mocked(runFinalizeWithResult).mockResolvedValue({exitCode: 0, deliveryKind: 'comment'})
    vi.mocked(runCleanup).mockResolvedValue({quiescenceConfirmed: true, continuityUnverified: false})

    // #when the run executes end to end
    await run()

    // #then the veto fires even though drain's own unknownCount was 0
    expect(vi.mocked(runReviewReconciliation)).toHaveBeenCalledWith(
      expect.objectContaining({knownExecutionVeto: true}),
      expect.anything(),
    )
    expect(vi.mocked(runFinalizeWithResult)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({knownExecutionVeto: true}),
    )
  })

  it('a later cleanup-reported teardown failure (quiescence/continuity) is not attributed to this earlier veto', async () => {
    // #given knownExecutionVeto is false (both observationGap and ownershipUnresolved clean),
    // but cleanup, which runs strictly AFTER this veto was computed and consumed, later
    // reports unconfirmed quiescence -- proving the earlier veto neither caused nor prevented
    // this final outcome
    const {runReviewReconciliation} = await import('./phases/review-reconciliation.js')
    const {runFinalizeWithResult} = await import('./phases/finalize.js')
    const {setInvocationOutcomeOutput} = await mockHappyPathThrough({
      cleanupSafety: {quiescenceConfirmed: false, continuityUnverified: false},
    })

    // #when the run executes end to end
    const exitCode = await run()

    // #then the earlier veto was false (both consumers ran/were offered normally) --
    // this test does not, and must not, claim that veto prevented the later-discovered
    // teardown failure; the FINAL outcome (computed only after cleanup) is what reports it
    expect(vi.mocked(runReviewReconciliation)).toHaveBeenCalledWith(
      expect.objectContaining({knownExecutionVeto: false}),
      expect.anything(),
    )
    expect(vi.mocked(runFinalizeWithResult)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({knownExecutionVeto: false}),
    )
    // The final outcome (a separate, later assessment) still correctly reports incomplete --
    // this is `assessInvocationOutcome`'s job, never the earlier veto's.
    expect(exitCode).toBe(1)
    expect(vi.mocked(setInvocationOutcomeOutput)).toHaveBeenCalledWith('incomplete')
  })
})

describe('reviewDeliveryReceiptOps construction and threading (src/harness/run.ts)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('builds the receipt operations once and threads the SAME instance into both review reconciliation and finalize', async () => {
    // #given a normal happy-path run
    const {runReviewReconciliation} = await import('./phases/review-reconciliation.js')
    const {runFinalizeWithResult} = await import('./phases/finalize.js')
    const sentinelOps = {reserve: vi.fn(), recordDelivered: vi.fn(), release: vi.fn()}
    reviewDeliveryReceiptOpsMocks.createReviewDeliveryReceiptOperations.mockReturnValue(sentinelOps)
    await mockHappyPathThrough({})

    // #when the run executes end to end
    await run()

    // #then both consumers receive the exact same injected instance -- built once per
    // invocation, not reconstructed per call site
    expect(reviewDeliveryReceiptOpsMocks.createReviewDeliveryReceiptOperations).toHaveBeenCalledTimes(1)
    const reconciliationCallArgs = vi.mocked(runReviewReconciliation).mock.calls[0]?.[0]
    expect(reconciliationCallArgs?.receipt?.ops).toBe(sentinelOps)
    expect(vi.mocked(runFinalizeWithResult)).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({reviewDeliveryReceiptOps: sentinelOps}),
    )
  })
})

describe('object-store read outcome reaches cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  async function cleanupOptionsAfterRestore(
    objectStoreRead: 'restored' | 'empty' | 'failed' | undefined,
    objectStoreEtag?: string,
  ) {
    await mockHappyPathThrough()
    const {runCacheRestore} = await import('./phases/cache-restore.js')
    const {runCleanup} = await import('./phases/cleanup.js')
    vi.mocked(runCacheRestore).mockResolvedValue({
      cacheResult: {
        hit: true,
        key: 'cache-key',
        restoredPath: '/storage',
        corrupted: false,
        source: 'cache',
        ...(objectStoreRead === undefined ? {} : {objectStoreRead}),
        ...(objectStoreEtag === undefined ? {} : {objectStoreEtag}),
      },
      cacheStatus: 'hit',
      serverHandle: {url: 'http://127.0.0.1:4096', shutdown: vi.fn()} as unknown as OpenCodeV2ServerHandle,
    })

    await run()

    return vi.mocked(runCleanup).mock.calls[0]?.[0]
  }

  it('tells cleanup the object-store read failed when the restore reports a failed read', async () => {
    // #given a restore that fell back to the Actions cache after the store could not be read
    // #when the run reaches cleanup
    const options = await cleanupOptionsAfterRestore('failed')

    // #then cleanup is told to withhold the publish
    expect(options?.objectStoreReadFailed).toBe(true)
  })

  it.each([
    ['restored', '"etag-1"'],
    ['empty', undefined],
    [undefined, undefined],
  ] as const)(
    'tells cleanup the read did not fail when the restore reports %s',
    async (objectStoreRead, objectStoreEtag) => {
      // #given a restore whose object-store read did not fail
      // #when the run reaches cleanup
      const options = await cleanupOptionsAfterRestore(objectStoreRead, objectStoreEtag)

      // #then publishing is not withheld
      expect(options?.objectStoreReadFailed).toBe(false)
    },
  )

  it('tells cleanup the read failed when the restore got the database but no ETag to condition the upload on', async () => {
    // #given a restored database with no ETag, so the upload could only be unconditional
    // #when the run reaches cleanup
    const options = await cleanupOptionsAfterRestore('restored')

    // #then the publish is withheld like a failed read, and nothing is conditioned on a missing generation
    expect(options?.objectStoreReadFailed).toBe(true)
    expect(options?.objectStoreBase).toBeUndefined()
  })

  it('hands cleanup the restored ETag as the base the session upload is conditional on', async () => {
    // #given a restore that read the database at one ETag
    // #when the run reaches cleanup
    const options = await cleanupOptionsAfterRestore('restored', '"etag-1"')

    // #then cleanup carries it, so the save's upload is `ifMatch` that ETag
    expect(options?.objectStoreBase).toEqual({kind: 'restored', etag: '"etag-1"'})
  })

  it('hands cleanup a create-only base after a confirmed-empty restore', async () => {
    // #given a restore that found the store empty
    // #when the run reaches cleanup
    const options = await cleanupOptionsAfterRestore('empty')

    // #then the save's upload is `ifNoneMatch: '*'`
    expect(options?.objectStoreBase).toEqual({kind: 'empty'})
  })
})

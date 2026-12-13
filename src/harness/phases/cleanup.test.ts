import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import type {LeaseController} from './acquire-lock.js'
import type {CleanupPhaseOptions} from './cleanup.js'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createMetricsCollector} from '../../features/observability/index.js'
import {createMockLogger} from '../../shared/test-helpers.js'
import {err, ok} from '../../shared/types.js'

function createV2Handle(quiesced: boolean): OpenCodeV2ServerHandle {
  return {
    url: 'http://127.0.0.1:4096',
    pid: 1,
    directory: '/tmp/workspace',
    fetch: vi.fn(),
    authorizationHeader: () => 'Basic x',
    exited: Promise.resolve({code: 0, signal: null}),
    registerOwnedSession: vi.fn(),
    endStdin: vi.fn(),
    shutdown: vi.fn().mockResolvedValue({
      interrupts: {stopped: [], notRunning: [], unconfirmed: []},
      exit: {outcome: quiesced ? 'graceful' : 'unconfirmed', code: 0, signal: null},
    }),
  }
}

vi.mock('@actions/core', () => ({
  saveState: vi.fn(),
  setOutput: vi.fn(),
  warning: vi.fn(),
  summary: {
    addHeading: vi.fn().mockReturnThis(),
    addTable: vi.fn().mockReturnThis(),
    addRaw: vi.fn().mockReturnThis(),
    write: vi.fn().mockResolvedValue(undefined),
  },
}))

vi.mock('../../features/agent/index.js', () => ({
  completeAcknowledgment: vi.fn(),
}))

vi.mock('../../features/attachments/index.js', () => ({
  cleanupTempFiles: vi.fn(),
}))

vi.mock('node:fs/promises', () => ({
  rm: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../shared/env.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../shared/env.js')>()
  return {
    ...original,
    // Wraps (not replaces) the real implementation so every existing test keeps reading
    // process.env.GITHUB_WORKSPACE unchanged; only tests that explicitly override it via
    // mockImplementationOnce see different behavior.
    getGitHubWorkspace: vi.fn(original.getGitHubWorkspace),
  }
})

vi.mock('../../services/artifact/index.js', () => ({
  uploadLogArtifact: vi.fn(),
}))

vi.mock('../../services/cache/index.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../services/cache/index.js')>()
  return {
    ...original,
    buildCacheKeyComponents: vi.fn(() => ({agentIdentity: 'github'})),
    saveCache: vi.fn(async () => ({cachePersisted: true, storePersisted: false, outcome: 'persisted'})),
  }
})

vi.mock('@fro-bot/runtime', async importOriginal => {
  const original = await importOriginal<typeof import('@fro-bot/runtime')>()
  return {
    ...original,
    createS3Adapter: vi.fn(),
    syncArtifactsToStore: vi.fn(async () => ({uploaded: 0, failed: 0})),
    syncMetadataToStore: vi.fn(async () => ({success: true})),
    releaseLock: vi.fn(async () => ok(undefined)),
  }
})

describe('runCleanup', () => {
  const createServerHandle = (): NonNullable<CleanupPhaseOptions['serverHandleV2']> => createV2Handle(true)

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    process.env.GITHUB_WORKSPACE = '/tmp/workspace'
    process.env.GITHUB_RUN_ID = '12345'
    process.env.GITHUB_RUN_ATTEMPT = '2'
    delete process.env.OPENCODE_PROMPT_ARTIFACT
    // Deleted, not merely left alone: the attachment-directory cleanup step reads this directly
    // (not through a mocked env helper), so an ambient real value from an actual GitHub Actions
    // runner running this suite would make it attempt a real `fs.rm` against a real path. Tests
    // that need it set do so explicitly.
    delete process.env.RUNNER_TEMP
  })

  afterEach(() => {
    delete process.env.GITHUB_WORKSPACE
    delete process.env.GITHUB_RUN_ID
    delete process.env.GITHUB_RUN_ATTEMPT
    delete process.env.OPENCODE_PROMPT_ARTIFACT
    delete process.env.RUNNER_TEMP
  })

  it('uploads artifacts and metadata with metrics when storeConfig is enabled', async () => {
    const {createS3Adapter, syncArtifactsToStore, syncMetadataToStore} = await import('@fro-bot/runtime')
    vi.mocked(createS3Adapter).mockReturnValue({
      upload: async () => ok(undefined),
      download: async () => ok(undefined),
      list: async () => ok([]),
    })

    const metrics = createMetricsCollector()
    metrics.start()
    metrics.setCacheStatus('hit')
    metrics.setCacheSource('storage')
    metrics.addSessionUsed('ses_existing')
    metrics.addSessionCreated('ses_new')
    metrics.setTokenUsage({input: 1, output: 2, reasoning: 3, cache: {read: 4, write: 5}}, 'model-x', 1.25)
    metrics.end()

    const {runCleanup} = await import('./cleanup.js')
    await runCleanup({
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      metrics,
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    expect(createS3Adapter).toHaveBeenCalled()
    expect(syncArtifactsToStore).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({enabled: true}),
      'github',
      'owner/repo',
      'run-123',
      expect.any(String),
      expect.any(Object),
    )
    expect(syncMetadataToStore).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({enabled: true}),
      'github',
      'owner/repo',
      'run-123',
      expect.objectContaining({
        runId: 'run-123',
        cacheStatus: 'hit',
        cacheSource: 'storage',
        tokenUsage: {input: 1, output: 2, reasoning: 3, cache: {read: 4, write: 5}},
        sessionIds: ['ses_existing', 'ses_new'],
      }),
      expect.any(Object),
    )

    // #then the marker is saved after the metadata upload succeeds -- this is what lets
    // post.ts's retry branch tell "cleanup ran and uploaded the rich payload" apart from
    // "cleanup never ran", where CACHE_SAVED's not-persisted value alone is ambiguous
    const {saveState} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cleanupMetadataWritten', 'true')
  })

  it('reads and publishes no sandbox-writable log path when the sandbox output is untrusted, but still writes metadata', async () => {
    // #given an unsafe sandbox release, S3 on and prompt-artifact upload on
    const {createS3Adapter, syncArtifactsToStore, syncMetadataToStore} = await import('@fro-bot/runtime')
    const {uploadLogArtifact} = await import('../../services/artifact/index.js')
    vi.mocked(createS3Adapter).mockReturnValue({
      upload: async () => ok(undefined),
      download: async () => ok(undefined),
      list: async () => ok([]),
    })
    process.env.OPENCODE_PROMPT_ARTIFACT = 'true'
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs with the sandbox flagged
    await runCleanup({
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
      sandboxOutputUntrusted: true,
    })

    // #then neither the object-store artifact sync nor the log artifact upload touched the log directory
    expect(syncArtifactsToStore).not.toHaveBeenCalled()
    expect(uploadLogArtifact).not.toHaveBeenCalled()
    // #and the runner-generated metadata still went out
    expect(syncMetadataToStore).toHaveBeenCalled()
  })

  describe('log reads on an isolated run (the shared log directory is re-handed to every later sandbox)', () => {
    const arrange = async () => {
      const {createS3Adapter} = await import('@fro-bot/runtime')
      vi.mocked(createS3Adapter).mockReturnValue({
        upload: async () => ok(undefined),
        download: async () => ok(undefined),
        list: async () => ok([]),
      })
      process.env.OPENCODE_PROMPT_ARTIFACT = 'true'
      const {runCleanup} = await import('./cleanup.js')
      return runCleanup
    }
    const base = {
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    } as const

    it("publishes only this invocation's snapshot, never the shared log directory", async () => {
      // #given a restored isolated run that took a snapshot
      const runCleanup = await arrange()
      const {syncArtifactsToStore} = await import('@fro-bot/runtime')
      const {getOpenCodeLogPath} = await import('../../shared/env.js')
      const {uploadLogArtifact} = await import('../../services/artifact/index.js')

      // #when
      await runCleanup({...base, isolatedRun: true, logSnapshotPath: '/runner-temp/fro-bot-logs-A'})

      // #then both backends read the snapshot
      expect(vi.mocked(syncArtifactsToStore).mock.calls[0]?.[5]).toBe('/runner-temp/fro-bot-logs-A')
      expect(vi.mocked(uploadLogArtifact).mock.calls[0]?.[0].logPath).toBe('/runner-temp/fro-bot-logs-A')
      expect(vi.mocked(uploadLogArtifact).mock.calls[0]?.[0].logPath).not.toBe(getOpenCodeLogPath())
    })

    it('publishes no logs, and still writes metadata, when an isolated run has no snapshot (its sandbox never started)', async () => {
      // #given an isolated run whose sandbox never started: the lifecycle reports it restored, but no snapshot exists
      const runCleanup = await arrange()
      const {syncArtifactsToStore, syncMetadataToStore} = await import('@fro-bot/runtime')
      const {uploadLogArtifact} = await import('../../services/artifact/index.js')

      // #when
      await runCleanup({...base, isolatedRun: true, sandboxOutputUntrusted: false})

      // #then nothing read the shared log directory
      expect(syncArtifactsToStore).not.toHaveBeenCalled()
      expect(uploadLogArtifact).not.toHaveBeenCalled()
      expect(syncMetadataToStore).toHaveBeenCalled()
    })
  })

  it('does not mark cleanup metadata written when the upload fails', async () => {
    // #given the metadata upload itself fails -- the rich payload never landed, so post.ts
    // must still be free to write its own placeholder rather than silently skipping
    const {createS3Adapter, syncMetadataToStore} = await import('@fro-bot/runtime')
    vi.mocked(createS3Adapter).mockReturnValue({
      upload: async () => ok(undefined),
      download: async () => ok(undefined),
      list: async () => ok([]),
    })
    vi.mocked(syncMetadataToStore).mockResolvedValueOnce({success: false})

    const {runCleanup} = await import('./cleanup.js')
    await runCleanup({
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    // #then
    const {saveState} = await import('@actions/core')
    expect(saveState).not.toHaveBeenCalledWith('cleanupMetadataWritten', 'true')
  })

  it('skips artifact and metadata uploads when storeConfig is disabled', async () => {
    const {createS3Adapter, syncArtifactsToStore, syncMetadataToStore} = await import('@fro-bot/runtime')
    const {runCleanup} = await import('./cleanup.js')

    await runCleanup({
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    expect(createS3Adapter).not.toHaveBeenCalled()
    expect(syncArtifactsToStore).not.toHaveBeenCalled()
    expect(syncMetadataToStore).not.toHaveBeenCalled()
  })

  it.each([
    {missing: 'repo', repo: '', runId: 'run-123'},
    {missing: 'runId', repo: 'owner/repo', runId: ''},
  ])(
    'skips object-store sync when $missing is missing while preserving cache and prompt artifact cleanup',
    async ({repo, runId}) => {
      const {createS3Adapter, syncArtifactsToStore, syncMetadataToStore} = await import('@fro-bot/runtime')
      const {saveCache} = await import('../../services/cache/index.js')
      const {uploadLogArtifact} = await import('../../services/artifact/index.js')
      const {runCleanup} = await import('./cleanup.js')
      process.env.OPENCODE_PROMPT_ARTIFACT = 'true'

      await runCleanup({
        bootstrapLogger: createMockLogger(),
        reactionCtx: null,
        githubClient: null,
        attachmentResult: null,
        storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
        metrics: createMetricsCollector(),
        agentIdentity: 'github',
        repo,
        runId,
        lockEtag: null,
      })

      expect(createS3Adapter).not.toHaveBeenCalled()
      expect(syncArtifactsToStore).not.toHaveBeenCalled()
      expect(syncMetadataToStore).not.toHaveBeenCalled()
      expect(saveCache).toHaveBeenCalled()
      expect(uploadLogArtifact).toHaveBeenCalled()
    },
  )

  it('does not fail cleanup when artifact upload fails', async () => {
    const {createS3Adapter, syncArtifactsToStore, syncMetadataToStore} = await import('@fro-bot/runtime')
    vi.mocked(createS3Adapter).mockReturnValue({
      upload: async () => ok(undefined),
      download: async () => ok(undefined),
      list: async () => ok([]),
    })
    vi.mocked(syncArtifactsToStore).mockResolvedValue({uploaded: 0, failed: 1})

    const {runCleanup} = await import('./cleanup.js')
    await expect(
      runCleanup({
        bootstrapLogger: createMockLogger(),
        reactionCtx: null,
        githubClient: null,
        attachmentResult: null,
        storeConfig: {
          enabled: true,
          bucket: 'bucket',
          region: 'us-east-1',
          prefix: 'fro-bot-state',
        },
        metrics: createMetricsCollector(),
        agentIdentity: 'github',
        repo: 'owner/repo',
        runId: 'run-123',
        lockEtag: null,
      }),
    ).resolves.toEqual({quiescenceConfirmed: true, continuityUnverified: false, cacheSaveOutcome: 'persisted'})

    expect(syncMetadataToStore).toHaveBeenCalled()
  })

  it('warns when shutdown() cannot confirm quiescence, so an operator can see the checkpoint that follows may have raced a writer', async () => {
    // #given a server handle whose shutdown() times out without confirming the child
    // exited — every other test in this suite mocks shutdown as quiesced: true, so this
    // branch (cleanup.ts's `if (!shutdownResult.quiesced)`) is otherwise never observed
    const logger = createMockLogger()
    const serverHandle = createV2Handle(false)
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup shuts the server down
    await runCleanup({
      bootstrapLogger: logger,
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      serverHandleV2: serverHandle,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    // #then the unconfirmed quiescence is surfaced as a warning, distinct from the
    // separate 'Server shutdown failed' warning that only fires when shutdown() itself
    // throws
    expect(serverHandle.shutdown).toHaveBeenCalledTimes(1)
    expect(logger.warning).toHaveBeenCalledWith(
      'OpenCode server did not confirm shutdown within the quiescence window; the checkpoint that follows may race a still-live writer',
    )
    expect(logger.warning).not.toHaveBeenCalledWith('Server shutdown failed (non-fatal)', expect.any(Object))
  })

  it('defaults quiescenceConfirmed to false (not true) when a server handle exists but a pre-shutdown step throws before shutdown can run', async () => {
    // #given getGitHubWorkspace throws synchronously before the shutdown block is ever
    // reached -- the outer catch swallows it, so the ONLY thing that decides the reported
    // value is the initial default. Before the fix this default was `true` (false
    // certification of a server that was never even asked to shut down); after the fix a
    // server handle existing at all means the default is the conservative `false`.
    const {getGitHubWorkspace} = await import('../../shared/env.js')
    vi.mocked(getGitHubWorkspace).mockImplementationOnce(() => {
      throw new Error('workspace unavailable')
    })
    const serverHandle = createServerHandle()
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs and the pre-shutdown step throws
    const result = await runCleanup({
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      serverHandleV2: serverHandle,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    // #then shutdown was never reached, and the returned fact is the honest unconfirmed
    // default, not a stale success
    expect(serverHandle.shutdown).not.toHaveBeenCalled()
    expect(result.quiescenceConfirmed).toBe(false)
  })

  it('shutdown still runs when an earlier best-effort cleanup step (attachment cleanup) throws', async () => {
    // #given attachment temp-file cleanup throws
    const {cleanupTempFiles} = await import('../../features/attachments/index.js')
    vi.mocked(cleanupTempFiles).mockRejectedValueOnce(new Error('cleanup failed'))
    const serverHandle = createServerHandle()
    const logger = createMockLogger()
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    const result = await runCleanup({
      bootstrapLogger: logger,
      reactionCtx: null,
      githubClient: null,
      attachmentResult: {processed: [], skipped: [], modifiedBody: '', fileParts: [], tempFiles: ['/tmp/a']},
      serverHandleV2: serverHandle,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    // #then shutdown still ran and confirmed quiescence despite the earlier throw, which
    // was caught and logged locally rather than propagating past shutdown to the outer catch
    expect(serverHandle.shutdown).toHaveBeenCalledTimes(1)
    expect(result.quiescenceConfirmed).toBe(true)
  })

  it('complement: a clean cleanup with a confirming shutdown still reports confirmed', async () => {
    // #given no earlier step throws and shutdown confirms quiescence
    const serverHandle = createServerHandle()
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs end to end cleanly
    const result = await runCleanup({
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      serverHandleV2: serverHandle,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    // #then the ordinary happy path is unaffected by the conservative default
    expect(result).toEqual({quiescenceConfirmed: true, continuityUnverified: false, cacheSaveOutcome: 'persisted'})
  })

  it('complement: a run with no server handle at all is not forced unconfirmed', async () => {
    // #given no server handle (e.g. SKIP_AGENT_EXECUTION=true) -- nothing to confirm
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    const result = await runCleanup({
      bootstrapLogger: createMockLogger(),
      reactionCtx: null,
      githubClient: null,
      attachmentResult: null,
      storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
      metrics: createMetricsCollector(),
      agentIdentity: 'github',
      repo: 'owner/repo',
      runId: 'run-123',
      lockEtag: null,
    })

    // #then the conservative default only applies when there is a writer to be unconfirmed
    // about -- a run with no server at all must not be forced into a false 'incomplete'
    expect(result.quiescenceConfirmed).toBe(true)
  })

  it('continues past a throwing cache-save-result output write to still upload artifacts and save state', async () => {
    // #given core.setOutput throws (e.g. no GITHUB_OUTPUT file available) -- this must not
    // short-circuit the summary write, artifact upload, or the CACHE_SAVED state handoff
    // the post hook depends on
    const {saveState, setOutput, warning} = await import('@actions/core')
    vi.mocked(setOutput).mockImplementationOnce(() => {
      throw new Error('no GITHUB_OUTPUT file')
    })
    process.env.OPENCODE_PROMPT_ARTIFACT = 'true'
    const {uploadLogArtifact} = await import('../../services/artifact/index.js')
    vi.mocked(uploadLogArtifact).mockResolvedValueOnce(true)

    const logger = createMockLogger()
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs and the output write throws
    await expect(
      runCleanup({
        bootstrapLogger: logger,
        reactionCtx: null,
        githubClient: null,
        attachmentResult: null,
        storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
        metrics: createMetricsCollector(),
        agentIdentity: 'github',
        repo: 'owner/repo',
        runId: 'run-123',
        lockEtag: null,
      }),
    ).resolves.toEqual({quiescenceConfirmed: true, continuityUnverified: false, cacheSaveOutcome: 'persisted'})

    // #then the throw is caught and logged via cacheLogger (core.warning), not left to
    // crash cleanup
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('Failed to set cache-save-result output (non-fatal)'))
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('no GITHUB_OUTPUT file'))
    // #and CACHE_SAVED state was still saved for the post hook to read back
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'durable')
    // #and the artifact upload still ran afterward
    expect(uploadLogArtifact).toHaveBeenCalled()
  })
})

describe('runCleanup persistence safety gate (plan Unit 12)', () => {
  const createServerHandle = (quiesced = true): NonNullable<CleanupPhaseOptions['serverHandleV2']> =>
    createV2Handle(quiesced)

  const createLeaseController = (overrides?: Partial<LeaseController>): LeaseController => ({
    hasFailed: () => false,
    currentEtag: () => '"etag-initial"',
    stop: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  })

  const baseOptions = (overrides?: Partial<CleanupPhaseOptions>): CleanupPhaseOptions => ({
    bootstrapLogger: createMockLogger(),
    reactionCtx: null,
    githubClient: null,
    attachmentResult: null,
    storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
    metrics: createMetricsCollector(),
    agentIdentity: 'github',
    repo: 'owner/repo',
    runId: 'run-123',
    lockEtag: null,
    ...overrides,
  })

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    process.env.GITHUB_WORKSPACE = '/tmp/workspace'
    process.env.GITHUB_RUN_ID = '12345'
    process.env.GITHUB_RUN_ATTEMPT = '1'
    delete process.env.RUNNER_TEMP
  })

  afterEach(() => {
    delete process.env.GITHUB_WORKSPACE
    delete process.env.GITHUB_RUN_ID
    delete process.env.GITHUB_RUN_ATTEMPT
    delete process.env.RUNNER_TEMP
  })

  describe('the lifecycle trace', () => {
    it.each([
      {
        saved: {cachePersisted: true, storePersisted: false, outcome: 'persisted'},
        outcome: 'succeeded',
        reason: 'persisted',
      },
      {
        saved: {cachePersisted: false, storePersisted: false, outcome: 'cache-error'},
        outcome: 'failed',
        reason: 'cache-error',
      },
      {
        saved: {cachePersisted: false, storePersisted: false, outcome: 'skipped-empty'},
        outcome: 'skipped',
        reason: 'skipped-empty',
      },
    ] as const)(
      'ends the cache save span $outcome with the save’s own outcome as the reason, and returns it',
      async ({saved, outcome, reason}) => {
        // #given a save that ends with `saved`, under a recording tracer
        const {saveCache} = await import('../../services/cache/index.js')
        vi.mocked(saveCache).mockResolvedValueOnce(saved)
        const {createRecordingTracer, spanNamed} = await import('../../shared/lifecycle-tracer.testing.js')
        const {tracer, exported} = createRecordingTracer()
        const cleanupSpan = tracer.startSpan('cleanup')
        const {runCleanup} = await import('./cleanup.js')

        // #when
        const result = await runCleanup({...baseOptions(), traceSpan: cleanupSpan})
        cleanupSpan.end()
        tracer.root.end()
        await tracer.flush()

        // #then the save is a child of cleanup with the outcome and the reason, and the phase returns the outcome
        const save = spanNamed(exported, 'cache save')
        expect(save.parentSpanId).toBe(spanNamed(exported, 'cleanup').spanId)
        expect(save.attributes['fro_bot.outcome']).toBe(outcome)
        expect(save.attributes['fro_bot.reason']).toBe(reason)
        expect(result.cacheSaveOutcome).toBe(saved.outcome)
      },
    )

    it('records a declined save as a skipped span, and returns ownership-declined', async () => {
      // #given a ledger that cannot vouch for the session
      const {createOwnershipLedger} = await import('@fro-bot/runtime')
      const ledger = createOwnershipLedger()
      ledger.adopt('ses_child', 'reviewer')
      ledger.markUnknown('ses_child')
      const {createRecordingTracer, spanNamed} = await import('../../shared/lifecycle-tracer.testing.js')
      const {tracer, exported} = createRecordingTracer()
      const cleanupSpan = tracer.startSpan('cleanup')
      const {runCleanup} = await import('./cleanup.js')

      // #when
      const result = await runCleanup({...baseOptions({ownershipLedger: ledger}), traceSpan: cleanupSpan})
      cleanupSpan.end()
      tracer.root.end()
      await tracer.flush()

      // #then
      const save = spanNamed(exported, 'cache save')
      expect(save.attributes['fro_bot.outcome']).toBe('skipped')
      expect(save.attributes['fro_bot.reason']).toBe('ownership-declined')
      expect(result.cacheSaveOutcome).toBe('ownership-declined')
    })
  })

  it('declines cache persistence when the ownership ledger has an unknown entry', async () => {
    // #given a ledger with a session that was adopted and never confirmed settled
    const {createOwnershipLedger} = await import('@fro-bot/runtime')
    const {saveCache} = await import('../../services/cache/index.js')
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'reviewer')
    ledger.markUnknown('ses_child')
    expect(ledger.isPersistenceSafe()).toBe(false)

    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(baseOptions({ownershipLedger: ledger}))

    // #then saveCache is never attempted -- persistence is declined, not merely retried.
    // 'declined-for-safety', not 'not-persisted': that value tells the post hook to honor
    // the decline instead of silently retrying it (see cache-save-result.ts).
    expect(saveCache).not.toHaveBeenCalled()
    const {saveState, setOutput} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
    // #and the public cache-save-result Action output reflects the same decline, not just
    // the internal CACHE_SAVED state handoff -- a caller watching only the output would
    // otherwise never see a real safety decline happen
    expect(setOutput).toHaveBeenCalledWith('cache-save-result', 'declined-for-safety')
  })

  it('still reports declined-for-safety when skip-cache is on and the safety gate declines', async () => {
    // #given skip-cache on and a ledger with an unsettled session
    const {createOwnershipLedger} = await import('@fro-bot/runtime')
    const {saveCache} = await import('../../services/cache/index.js')
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'reviewer')
    ledger.markUnknown('ses_child')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(baseOptions({ownershipLedger: ledger, skipCache: true}))

    // #then the safety gate runs before the save, where the skip is checked, so the decline is what is reported
    expect(saveCache).not.toHaveBeenCalled()
    const {saveState, setOutput} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
    expect(setOutput).toHaveBeenCalledWith('cache-save-result', 'declined-for-safety')
  })

  it('persists normally when the ownership ledger is empty (every run today, unchanged behavior)', async () => {
    // #given an empty ledger -- persistence-safe by definition
    const {createOwnershipLedger} = await import('@fro-bot/runtime')
    const {saveCache} = await import('../../services/cache/index.js')
    const ledger = createOwnershipLedger()
    expect(ledger.isPersistenceSafe()).toBe(true)

    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(baseOptions({ownershipLedger: ledger}))

    // #then saveCache proceeds as normal
    expect(saveCache).toHaveBeenCalledTimes(1)
  })

  it.each([
    {label: 'true', options: {skipCache: true}, expected: true},
    {label: 'false', options: {skipCache: false}, expected: false},
    {label: 'omitted', options: {}, expected: false},
  ])('hands skip-cache ($label) to the cache save', async ({options, expected}) => {
    // #given cleanup options with or without skip-cache
    const {saveCache} = await import('../../services/cache/index.js')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(baseOptions(options))

    // #then the save receives it as an explicit option
    expect(saveCache).toHaveBeenCalledWith(expect.objectContaining({skipCache: expected}))
  })

  it('declines cache persistence when server shutdown could not confirm quiescence', async () => {
    // #given shutdown() reports quiesced: false
    const {saveCache} = await import('../../services/cache/index.js')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(baseOptions({serverHandleV2: createServerHandle(false)}))

    // #then saveCache is never attempted, and the state is 'declined-for-safety' so the
    // post hook honors the decline instead of retrying it
    expect(saveCache).not.toHaveBeenCalled()
    const {saveState} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
  })

  it('declines cache persistence when the lease renewal has failed, without stopping renewal first', async () => {
    // #given a coordination lease held by this run whose renewal has already failed --
    // "fails closed": this run can no longer be certain no other surface is writing
    const {saveCache} = await import('../../services/cache/index.js')
    const lease = createLeaseController({hasFailed: () => true})
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(
      baseOptions({
        storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
        lockEtag: '"etag-initial"',
        leaseRenewal: lease,
      }),
    )

    // #then saveCache is never attempted, and the decline reason names the lease
    expect(saveCache).not.toHaveBeenCalled()
    const core = await import('@actions/core')
    const remediationText = vi.mocked(core.summary.addRaw).mock.calls.flat().join(' ')
    expect(remediationText).toContain('lease could not verify uninterrupted coverage')
    // #and the state is 'declined-for-safety' -- the post hook must honor this decline,
    // not retry it, since a failed lease is exactly the case the process boundary can't help
    const {saveState} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
    // #and stop() is still called exactly once, after the decision, not to make it
    expect(lease.stop).toHaveBeenCalledTimes(1)
  })

  it('declines persistence when a renewal tick in flight at gate time resolves unverified (the race the fix closes)', async () => {
    // #given a lease whose renewal health looks clean right now, but has a tick in flight at
    // gate time -- settle() simulates that tick resolving unverified while the gate awaits it,
    // exactly the race described in acquire-lock.ts's `LeaseController.settle` doc: without
    // settling first, the gate would read the clean pre-tick state and let the save proceed
    const {saveCache} = await import('../../services/cache/index.js')
    let unverified = false
    const lease = createLeaseController({
      continuityUnverified: () => unverified,
      settle: vi.fn().mockImplementation(async () => {
        unverified = true
      }),
    })
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(
      baseOptions({
        storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
        lockEtag: '"etag-initial"',
        leaseRenewal: lease,
      }),
    )

    // #then settle() was awaited before the decision, and the now-latched continuity failure
    // declines the save -- the race is closed, not merely narrowed
    expect(lease.settle).toHaveBeenCalledTimes(1)
    expect(saveCache).not.toHaveBeenCalled()
    const {saveState} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
  })

  it('complement: a renewal tick in flight at gate time that resolves cleanly still persists', async () => {
    // #given the same in-flight-at-gate-time shape as above, but the tick settle() awaits
    // resolves cleanly -- without this complement, a fix that simply always declines after
    // settling would pass the race test above for the wrong reason
    const {saveCache} = await import('../../services/cache/index.js')
    const unverified = false
    const lease = createLeaseController({
      continuityUnverified: () => unverified,
      settle: vi.fn().mockImplementation(async () => {
        // tick resolves cleanly -- continuity stays verified
      }),
    })
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(
      baseOptions({
        storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
        lockEtag: '"etag-initial"',
        leaseRenewal: lease,
      }),
    )

    // #then settle() was awaited, and the clean reading lets persistence proceed normally
    expect(lease.settle).toHaveBeenCalledTimes(1)
    expect(saveCache).toHaveBeenCalledTimes(1)
  })

  it('persists normally when the lease has no renewal trouble at all (no in-flight tick, nothing latched)', async () => {
    // #given a fully healthy lease -- settle() is a no-op no-in-flight-tick case
    const {saveCache} = await import('../../services/cache/index.js')
    const lease = createLeaseController({
      continuityUnverified: () => false,
      settle: vi.fn().mockResolvedValue(undefined),
    })
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(
      baseOptions({
        storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
        lockEtag: '"etag-initial"',
        leaseRenewal: lease,
      }),
    )

    // #then persistence proceeds as normal
    expect(lease.settle).toHaveBeenCalledTimes(1)
    expect(saveCache).toHaveBeenCalledTimes(1)
  })

  it('still declines when continuity was already latched before the gate, and still works for the legacy hasFailed()-only test double with no settle()', async () => {
    // #given a legacy hand-built LeaseController double that predates continuityUnverified()
    // and settle() -- neither is provided, only the required hasFailed()
    const {saveCache} = await import('../../services/cache/index.js')
    const legacyLease: LeaseController = {
      hasFailed: () => true,
      currentEtag: () => '"etag-initial"',
      stop: vi.fn().mockResolvedValue(undefined),
    }
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs -- the optional-chained `leaseRenewal?.settle?.()` must not throw for
    // a double that has no settle() at all
    await runCleanup(
      baseOptions({
        storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
        lockEtag: '"etag-initial"',
        leaseRenewal: legacyLease,
      }),
    )

    // #then the fallback to hasFailed() still declines, exactly as before this change
    expect(saveCache).not.toHaveBeenCalled()
    const {saveState} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
  })

  it('persists normally when this run holds no lock (leaseRenewal is null) -- never fails for want of a lease it never held', async () => {
    // #given S3 disabled or acquisition failed: no LeaseController at all
    const {saveCache} = await import('../../services/cache/index.js')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(baseOptions({leaseRenewal: null}))

    // #then saveCache proceeds as normal -- R22a
    expect(saveCache).toHaveBeenCalledTimes(1)
    const {saveState} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', 'durable')
  })

  it('declines session persistence for a run that did not acquire the Action lock, with S3 configured', async () => {
    // #given S3 coordination is configured but this run never held the Action lock (contended or lock error)
    const {saveCache} = await import('../../services/cache/index.js')
    const {releaseLock} = await import('@fro-bot/runtime')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs with persistence blocked
    await runCleanup(
      baseOptions({
        storeConfig: {enabled: true, bucket: 'b', region: 'us-east-1', prefix: 'p'},
        lockEtag: null,
        leaseRenewal: null,
        skipSessionPersistence: true,
      }),
    )

    // #then neither backend is attempted, the decline is the existing 'declined-for-safety' value the post hook
    // honors, the reason names the missing lock, and lock release stays a no-op
    expect(saveCache).not.toHaveBeenCalled()
    const core = await import('@actions/core')
    expect(core.saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
    expect(core.setOutput).toHaveBeenCalledWith('cache-save-result', 'declined-for-safety')
    expect(vi.mocked(core.summary.addRaw).mock.calls.flat().join(' ')).toContain(
      'did not acquire the Action coordination lock',
    )
    expect(releaseLock).not.toHaveBeenCalled()
  })

  it('declines session persistence with its own reason when an OpenCode V2 start did not complete, even with S3 disabled', async () => {
    // #given a V2 start that failed, so the run must not save: no coordination is involved
    const {saveCache} = await import('../../services/cache/index.js')
    const {runCleanup} = await import('./cleanup.js')

    // #when
    await runCleanup(
      baseOptions({
        skipSessionPersistence: true,
        persistenceDeclineReason: 'the OpenCode V2 server did not complete its start, so no session state is saved',
      }),
    )

    // #then nothing is saved, the post hook honors the decline, and the summary names the V2 reason, not the lock
    expect(saveCache).not.toHaveBeenCalled()
    const core = await import('@actions/core')
    expect(core.saveState).toHaveBeenCalledWith('cacheSaved', 'declined-for-safety')
    const summary = vi.mocked(core.summary.addRaw).mock.calls.flat().join(' ')
    expect(summary).toContain('OpenCode V2 server did not complete its start')
    expect(summary).not.toContain('Action coordination lock')
  })

  describe('lock holder state handoff', () => {
    const lockedOptions = () =>
      baseOptions({
        storeConfig: {enabled: true, bucket: 'b', region: 'us-east-1', prefix: 'p'},
        lockEtag: '"etag-initial"',
        leaseRenewal: null,
      })

    it('clears the recorded holder after a successful release', async () => {
      // #given a held lock whose release succeeds
      const {releaseLock} = await import('@fro-bot/runtime')
      vi.mocked(releaseLock).mockResolvedValueOnce(ok(undefined))
      const {runCleanup} = await import('./cleanup.js')

      // #when cleanup runs
      await runCleanup(lockedOptions())

      // #then the post hook is told there is nothing left to release
      const {saveState} = await import('@actions/core')
      expect(saveState).toHaveBeenCalledWith('lockHolderId', '')
      expect(saveState).toHaveBeenCalledWith('lockHolderJob', '')
      expect(saveState).toHaveBeenCalledWith('lockAcquisitionToken', '')
    })

    it('keeps the recorded holder when the release fails', async () => {
      // #given a release rejected by the store (stale etag)
      const {releaseLock} = await import('@fro-bot/runtime')
      vi.mocked(releaseLock).mockResolvedValueOnce(err(new Error('PreconditionFailed')))
      const {runCleanup} = await import('./cleanup.js')

      // #when cleanup runs
      await runCleanup(lockedOptions())

      // #then the record survives so the post hook can retry by holder id
      const {saveState} = await import('@actions/core')
      expect(saveState).not.toHaveBeenCalledWith(expect.stringMatching(/^lockHolder/), expect.anything())
    })

    it('keeps the recorded holder when the release throws', async () => {
      // #given
      const {releaseLock} = await import('@fro-bot/runtime')
      vi.mocked(releaseLock).mockRejectedValueOnce(new Error('network down'))
      const {runCleanup} = await import('./cleanup.js')

      // #when cleanup runs
      await runCleanup(lockedOptions())

      // #then
      const {saveState} = await import('@actions/core')
      expect(saveState).not.toHaveBeenCalledWith(expect.stringMatching(/^lockHolder/), expect.anything())
    })

    it('does not touch the record for a run that never held a lock', async () => {
      // #given
      const {runCleanup} = await import('./cleanup.js')

      // #when cleanup runs without a lock
      await runCleanup(baseOptions())

      // #then
      const {saveState} = await import('@actions/core')
      expect(saveState).not.toHaveBeenCalledWith(expect.stringMatching(/^lockHolder/), expect.anything())
    })
  })

  it('s3-disabled runs keep persisting normally when skipSessionPersistence is not set', async () => {
    // #given no coordination (S3 disabled): the run has no lock to lack
    const {saveCache} = await import('../../services/cache/index.js')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs without the flag
    await runCleanup(baseOptions({skipSessionPersistence: false}))

    // #then the save proceeds as before
    expect(saveCache).toHaveBeenCalledTimes(1)
  })

  it('surfaces a declined persistence as a visible, named reason in the job summary, not a silent skip', async () => {
    // #given the review finding this unit exists to fix: an unknown ledger entry must not
    // silently skip persistence
    const {createOwnershipLedger} = await import('@fro-bot/runtime')
    const ledger = createOwnershipLedger()
    ledger.adopt('ses_child', 'reviewer')
    ledger.markUnknown('ses_child')

    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(baseOptions({ownershipLedger: ledger}))

    // #then a reader sees why, in the same 'Session Persistence' row writeCacheSaveResultSummary
    // always writes -- not a second, separate channel
    const core = await import('@actions/core')
    expect(core.summary.addHeading).toHaveBeenCalledWith('Session Persistence', 3)
    const remediationText = vi.mocked(core.summary.addRaw).mock.calls.flat().join(' ')
    expect(remediationText).toContain('<strong>Reason:</strong>')
    expect(remediationText).toContain('background subagent work')
  })

  it('releases the lock using the lease-renewed ETag, not the stale acquisition ETag', async () => {
    // #given renewal ticked at least once and moved the lock record's ETag forward
    const {releaseLock} = await import('@fro-bot/runtime')
    const lease = createLeaseController({currentEtag: () => '"etag-renewed"'})
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs and releases the lock
    await runCleanup(
      baseOptions({
        storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
        lockEtag: '"etag-initial"',
        leaseRenewal: lease,
      }),
    )

    // #then release uses the renewed ETag, never the stale acquisition-time one
    expect(lease.stop).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledWith(
      expect.any(Object),
      'owner/repo',
      '"etag-renewed"',
      expect.any(Object),
      'action',
    )
  })

  it('still reaches lock release after a hung renewal, and a failed conditional delete does not throw out of cleanup', async () => {
    // #given stop() returned after its grace period because the in-flight renewal never
    // settled -- currentEtag() is therefore stale, so the conditional delete at release
    // time is expected to fail its precondition (the safe direction: this run may no
    // longer actually hold the lock)
    const {releaseLock} = await import('@fro-bot/runtime')
    vi.mocked(releaseLock).mockResolvedValueOnce(err(new Error('precondition failed')))
    const lease = createLeaseController({currentEtag: () => '"etag-stale"'})
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs despite the hung renewal
    await expect(
      runCleanup(
        baseOptions({
          storeConfig: {enabled: true, bucket: 'bucket', region: 'us-east-1', prefix: 'fro-bot-state'},
          lockEtag: '"etag-initial"',
          leaseRenewal: lease,
        }),
      ),
    ).resolves.toEqual({quiescenceConfirmed: true, continuityUnverified: false, cacheSaveOutcome: 'persisted'})

    // #then release is still attempted with the (stale) etag stop() settled on, and the
    // failed conditional delete is swallowed -- non-fatal, matching every other release failure
    expect(lease.stop).toHaveBeenCalledTimes(1)
    expect(releaseLock).toHaveBeenCalledWith(
      expect.any(Object),
      'owner/repo',
      '"etag-stale"',
      expect.any(Object),
      'action',
    )
  })
})

describe('runCleanup attachment directory removal', () => {
  const minimalOptions = (): CleanupPhaseOptions => ({
    bootstrapLogger: createMockLogger(),
    reactionCtx: null,
    githubClient: null,
    attachmentResult: null,
    storeConfig: {enabled: false, bucket: '', region: '', prefix: ''},
    metrics: createMetricsCollector(),
    agentIdentity: 'github',
    repo: 'owner/repo',
    runId: 'run-123',
    lockEtag: null,
  })

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    process.env.GITHUB_WORKSPACE = '/tmp/workspace'
    process.env.GITHUB_RUN_ID = '4242'
    process.env.GITHUB_RUN_ATTEMPT = '3'
  })

  afterEach(() => {
    delete process.env.GITHUB_WORKSPACE
    delete process.env.GITHUB_RUN_ID
    delete process.env.GITHUB_RUN_ATTEMPT
    delete process.env.RUNNER_TEMP
  })

  it('removes the run-scoped attachment directory when RUNNER_TEMP is set', async () => {
    // #given RUNNER_TEMP is set (the real-CI case) -- this run materialized attachments under it
    process.env.RUNNER_TEMP = '/home/runner/work/_temp'
    const {rm} = await import('node:fs/promises')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(minimalOptions())

    // #then the exact run-attempt-scoped directory this run's own grant covers is removed
    expect(rm).toHaveBeenCalledWith('/home/runner/work/_temp/fro-bot-attachments/4242-3', {
      recursive: true,
      force: true,
    })
  })

  it('does not attempt removal when RUNNER_TEMP is unset', async () => {
    // #given RUNNER_TEMP is unset (deleted by afterEach/local, non-Actions runs)
    delete process.env.RUNNER_TEMP
    const {rm} = await import('node:fs/promises')
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs
    await runCleanup(minimalOptions())

    // #then nothing is guessed -- matches `scopeAttachmentDirectoryPermission`'s own fail-safe
    expect(rm).not.toHaveBeenCalled()
  })

  it('does not fail the run when attachment directory removal fails, and later cleanup steps still run', async () => {
    // #given removal itself fails (e.g. permission denied on a self-hosted runner)
    process.env.RUNNER_TEMP = '/home/runner/work/_temp'
    const {rm} = await import('node:fs/promises')
    vi.mocked(rm).mockRejectedValueOnce(new Error('EACCES'))
    const {runCleanup} = await import('./cleanup.js')

    // #when cleanup runs -- must not throw, and must still reach the rest of the phase
    const result = await runCleanup(minimalOptions())

    // #then the run's own safety evidence is still produced normally
    expect(result).toEqual({quiescenceConfirmed: true, continuityUnverified: false, cacheSaveOutcome: 'persisted'})
    const {saveState} = await import('@actions/core')
    expect(saveState).toHaveBeenCalledWith('cacheSaved', expect.any(String))
  })
})

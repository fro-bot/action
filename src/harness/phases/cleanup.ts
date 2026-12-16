import type {ObjectStoreConfig, OpenCodeV2ServerHandle, OwnershipLedger, SessionStoreBase} from '@fro-bot/runtime'
import type {ReactionContext} from '../../features/agent/types.js'
import type {AttachmentResult} from '../../features/attachments/index.js'
import type {MetricsCollector} from '../../features/observability/metrics.js'
import type {Octokit} from '../../services/github/types.js'
import type {CacheSaveOutcome, CacheSaveResult} from '../../shared/cache-save-result.js'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {Logger} from '../../shared/logger.js'
import type {AgentIdentity} from '../../shared/types.js'
import type {LeaseController} from './acquire-lock.js'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import process from 'node:process'
import * as core from '@actions/core'
import {
  buildAttachmentDir,
  createS3Adapter,
  DEFAULT_HEARTBEAT_INTERVAL_MS,
  DEFAULT_LOCK_TTL_SECONDS,
  DEFAULT_PENDING_STALE_THRESHOLD_MS,
  DEFAULT_STALE_THRESHOLD_MS,
  releaseLock,
  syncArtifactsToStore,
  syncMetadataToStore,
} from '@fro-bot/runtime'
import {removeWorkingLabel} from '../../features/agent/index.js'
import {cleanupTempFiles} from '../../features/attachments/index.js'
import {writeCacheSaveResultSummary} from '../../features/observability/job-summary.js'
import {uploadLogArtifact} from '../../services/artifact/index.js'
import {buildCacheKeyComponents, saveCache} from '../../services/cache/index.js'
import {toCacheSaveStateValue} from '../../shared/cache-save-result.js'
import {cacheSaveSpanResult} from '../../shared/cache-save-span.js'
import {
  getGitHubRunAttempt,
  getGitHubRunId,
  getGitHubWorkspace,
  getInvocationIdentity,
  getOpenCodeAuthPath,
  getOpenCodeStoragePath,
  isOpenCodePromptArtifactEnabled,
} from '../../shared/env.js'
import {toErrorMessage} from '../../shared/errors.js'
import {NOOP_SPAN, withSpan} from '../../shared/lifecycle-tracer.js'
import {createLogger} from '../../shared/logger.js'
import {setCacheSaveResultOutput} from '../config/outputs.js'
import {STATE_KEYS} from '../config/state-keys.js'
import {ACTION_LOCK_SCOPE} from './acquire-lock.js'
import {resolveLogReadPath} from './log-snapshot.js'

export interface CleanupPhaseOptions {
  readonly bootstrapLogger: Logger
  readonly reactionCtx: ReactionContext | null
  readonly githubClient: Octokit | null
  readonly attachmentResult: AttachmentResult | null
  /** The run's OpenCode V2 server, shut down here before the cache save. Absent when execution never started one. */
  readonly serverHandleV2?: OpenCodeV2ServerHandle | null
  readonly storeConfig: ObjectStoreConfig
  /** The `skip-cache` input: the session cache save is skipped (outcome `skipped-by-configuration`). */
  readonly skipCache?: boolean
  readonly metrics: MetricsCollector
  readonly agentIdentity: AgentIdentity
  readonly repo: string
  readonly runId: string
  /**
   * Coordination lock ETag from `runAcquireLock`. When non-null, cleanup releases the lock
   * after all S3 sync and cache save operations complete so the next Action run waits for a
   * coherent state. Null when the Action ran without a lock (S3 disabled or no lock acquired).
   * Superseded by `leaseRenewal.currentEtag()` once renewal has ticked at least once
   * successfully -- releasing with this stale value after a successful renewal would fail
   * the conditional delete's precondition, since renewal changes the lock record's ETag.
   */
  readonly lockEtag: string | null
  /**
   * The ownership ledger backing this invocation's execution (`ExecutePhaseResult.ownershipLedger`).
   * Absent or `undefined` is treated the same as an empty ledger -- persistence-safe by
   * definition, matching every run today that never dispatches background work.
   */
  readonly ownershipLedger?: OwnershipLedger
  /**
   * The lease renewal controller from `runAcquireLock`'s `acquired` outcome. `null`/`undefined`
   * when this run holds no lock (S3 disabled, acquisition failed, or held-by-other already
   * short-circuited the run) -- persistence must proceed normally in that case, not fail for
   * want of a lease it never held (see origin: R22a).
   */
  readonly leaseRenewal?: LeaseController | null
  /**
   * `true` when S3 coordination is configured but this invocation did NOT acquire the Action lock
   * (contended `held-by-other`, or the fail-closed lock `error`). The Action lock exists to protect the
   * shared session store, so such a run must not persist session state to either backend. Reported as
   * `ownership-declined` (`declined-for-safety`), which the post hook honors rather than retries.
   * Absent/`false` for locked runs and for S3-disabled runs, which have no coordination to lack.
   */
  readonly skipSessionPersistence?: boolean
  /**
   * Why `skipSessionPersistence` is set when the reason is not the coordination lock (an OpenCode V2 start that did not
   * complete, or a run that ended before it began). Replaces the lock wording in the decline warning. Ignored unless `skipSessionPersistence` is true.
   */
  readonly persistenceDeclineReason?: string
  /**
   * `true` when the restore could not read the object store (a listing or main-database download error). The Actions
   * cache may then have supplied an older database than the store holds, so the save writes the Actions cache only.
   */
  readonly objectStoreReadFailed?: boolean
  /** What the restore found in the object store; the save's session database upload is conditional on it. Absent: unconditional. */
  readonly objectStoreBase?: SessionStoreBase
  /**
   * `true` when an `isolate-agent` sandbox was not confirmed stopped and restored. The log directory is then
   * sandbox-writable, so cleanup reads and publishes nothing from it (no object-store artifact sync, no log artifact
   * upload). Runner-generated metadata is unaffected.
   */
  readonly sandboxOutputUntrusted?: boolean
  /**
   * `true` when the invocation used `isolate-agent`, whether or not its sandbox ever started. The shared log directory is
   * re-handed to every isolated step's sandbox, so such an invocation reads logs only from `logSnapshotPath` and never
   * from the shared path.
   */
  readonly isolatedRun?: boolean
  /** The runner-owned log snapshot this invocation took at its confirmed take-back. Absent: it took none, so no logs are published. */
  readonly logSnapshotPath?: string | null
  /** The cleanup span of the lifecycle trace: the cache save is its child. */
  readonly traceSpan?: LifecycleSpan
}

/**
 * Teardown safety evidence this phase learns that nothing before it could have known --
 * whether the OpenCode server's shutdown confirmed the child actually quiesced, and
 * whether the coordination lease's continuity was ever unverified during this invocation.
 * Returned (not `void`) so `run.ts` can fold these two facts into the invocation's FINAL
 * outcome assessment (`src/harness/outcome.ts`) after cleanup returns -- before this
 * change, both facts were computed here and used only to gate the cache-save decision,
 * then discarded; the run's reported outcome never saw them.
 */
export interface CleanupSafetyResult {
  /**
   * `false` when the OpenCode server's shutdown did not confirm the child process actually
   * quiesced before the checkpoint that followed. `true` when there was no server handle to
   * begin with (nothing to be unconfirmed about).
   */
  readonly quiescenceConfirmed: boolean
  /**
   * The coordination lease's latched `continuityUnverified()` reading at the end of this
   * invocation -- `false` when no lease was ever held (S3 disabled, acquisition failed, or
   * held-by-other already short-circuited the run).
   */
  readonly continuityUnverified: boolean
  /**
   * What the cache save ended with, for the lifecycle trace's root span. `null` when cleanup threw before it had a result, so
   * the save never ran. Optional only so a test double of this phase need not name it.
   */
  readonly cacheSaveOutcome?: CacheSaveOutcome | null
}

export async function runCleanup(options: CleanupPhaseOptions): Promise<CleanupSafetyResult> {
  const {
    bootstrapLogger,
    reactionCtx,
    githubClient,
    attachmentResult,
    serverHandleV2 = null,
    storeConfig,
    skipCache = false,
    metrics,
    agentIdentity,
    repo,
    runId,
    lockEtag,
    ownershipLedger,
    leaseRenewal,
    skipSessionPersistence = false,
    persistenceDeclineReason,
    objectStoreReadFailed = false,
    objectStoreBase,
    sandboxOutputUntrusted = false,
    isolatedRun = false,
    logSnapshotPath = null,
    traceSpan = NOOP_SPAN,
  } = options

  // The one directory a log upload may read this invocation: the shared path for a normal run, only the invocation's own
  // snapshot for an isolated one, nothing when the sandbox was not confirmed restored or no snapshot exists.
  const logPath = resolveLogReadPath({
    isolated: isolatedRun,
    trusted: !sandboxOutputUntrusted,
    snapshotPath: logSnapshotPath,
  })

  // Populated below (quiescence during the shutdown step; lease continuity at the very end,
  // after `leaseRenewal.stop()` has had its last chance to latch it) and returned after the
  // outer `try`/`catch`/`finally` completes (never a `return` inside `finally` itself --
  // that would silently discard whatever the `try` or `catch` block was about to return, an
  // ESLint `no-unsafe-finally` violation) so every exit path -- including a thrown cleanup
  // error -- still reports the safety evidence it managed to establish.
  //
  // `quiescenceConfirmed` starts conservative, not optimistic: `false` whenever a server
  // handle exists (there is a writer whose quiescence has not yet been confirmed by
  // anything), `true` only when there is no server handle at all (nothing to confirm --
  // e.g. SKIP_AGENT_EXECUTION=true). A run whose attachment cleanup, label removal, or
  // session pruning throws before the shutdown block below runs (and is therefore caught by
  // the outer `catch`, never reaching the confirming assignment at `quiescenceConfirmed =
  // quiesced`) must report the unconfirmed default, not a stale optimistic
  // `true` -- that was the false-certification bug this default exists to close. See also
  // the individual try/catch around each best-effort step below, which keeps those failures
  // from skipping the shutdown attempt itself in the first place.
  let quiescenceConfirmed = serverHandleV2 == null
  let continuityUnverified = false
  let cacheSaveOutcome: CacheSaveOutcome | null = null

  try {
    // Attachment cleanup, working-label removal, and session pruning are all best-effort --
    // none of them may prevent the server shutdown attempt below, which is the
    // safety-relevant step `quiescenceConfirmed` reports on. Each gets its own try/catch
    // (rather than relying on the outer one) so a throw here is logged and swallowed
    // locally instead of skipping straight past shutdown to the outer catch.
    if (attachmentResult != null) {
      const attachmentCleanupLogger = createLogger({phase: 'attachment-cleanup'})
      try {
        await cleanupTempFiles(attachmentResult.tempFiles, attachmentCleanupLogger)
      } catch (attachmentError) {
        attachmentCleanupLogger.warning('Attachment temp-file cleanup failed (non-fatal); shutdown still proceeds', {
          error: toErrorMessage(attachmentError),
        })
      }
    }

    // Remove the run-scoped reference-file ATTACHMENT directory (see
    // `packages/runtime/src/agent/attachment-dir.ts`'s `buildAttachmentDir` -- outside the
    // checkout, under RUNNER_TEMP). Nothing else ever removes it: without this, a persistent or
    // self-hosted runner accumulates one directory per run indefinitely, and the CI-config
    // `external_directory` grant this run installed (`scopeAttachmentDirectoryPermission`) would
    // keep pointing at real, readable content long after this run ends. Best-effort and
    // independent of `attachmentResult` above (a different mechanism, `response-file.ts`'s
    // temp files) -- a failure here must never fail the run, and must not skip anything after it,
    // matching the pattern of every other best-effort step in this block.
    const runnerTemp = process.env.RUNNER_TEMP
    if (runnerTemp != null && runnerTemp.trim().length > 0) {
      const attachmentDirCleanupLogger = createLogger({phase: 'attachment-dir-cleanup'})
      try {
        const attachmentDir = buildAttachmentDir({
          runnerTemp: runnerTemp.trim(),
          runId: getGitHubRunId(),
          runAttempt: getGitHubRunAttempt(),
        })
        await fs.rm(attachmentDir, {recursive: true, force: true})
      } catch (attachmentDirError) {
        attachmentDirCleanupLogger.warning('Attachment directory cleanup failed (non-fatal); shutdown still proceeds', {
          error: toErrorMessage(attachmentDirError),
        })
      }
    }

    // Reaction (hooray/confused/no terminal reaction) is handled by the caller, strictly
    // after the invocation's FINAL outcome is known (`applyTerminalReaction`, called from
    // `run.ts` after this phase returns) -- this phase only ever removes the transient
    // working label, which is unconditional on outcome.
    if (reactionCtx != null && githubClient != null) {
      const cleanupLogger = createLogger({phase: 'cleanup'})
      try {
        await removeWorkingLabel(githubClient, reactionCtx, cleanupLogger)
      } catch (labelError) {
        cleanupLogger.warning('Working-label removal failed (non-fatal); shutdown still proceeds', {
          error: toErrorMessage(labelError),
        })
      }
    }

    const finalWorkspace = getGitHubWorkspace()
    // Sessions are not pruned here. A run is pruned over `DELETE /api/session/:id` by its release step
    // (`release-v2.ts` -> `prune-v2.ts`), which runs before this phase because pruning needs a live server and a
    // directory already confirmed quiet, and the release shuts the server down.

    // Shut down the OpenCode server BEFORE saving the cache.
    // Shutdown does NOT itself trigger a SQLite WAL checkpoint: merging the write-ahead
    // log into the main database file is still checkpointDatabase's job, called inside
    // saveCache below. What shutdown() does is close the child's stdin, then wait (bounded) for
    // it to exit, killing its process group and waiting again if it does not, before returning,
    // so the checkpoint that follows is not racing a writer that is still alive but idle
    // (verified: a checkpoint can report success and then have the write-ahead log grow
    // again moments later from a write that was already in flight). An `exit.outcome` of
    // 'unconfirmed' means the child's exit could not be confirmed even after the kill -- the run
    // still proceeds, but the checkpoint right after should not be read as a guarantee.
    //
    // `quiescenceConfirmed` gates the cache save below (plan Unit 12): a server handle
    // that never confirmed it stopped writing is an unconfirmed writer, same as an
    // unknown ownership-ledger entry -- persistence must decline rather than risk a
    // checkpoint racing a still-live writer. No server handle at all (e.g.
    // SKIP_AGENT_EXECUTION=true) has no writer to be unconfirmed about, so it stays true.
    if (serverHandleV2 != null) {
      try {
        // The shutdown reports how the exit was confirmed; an exit it could not confirm leaves a writer unconfirmed.
        const quiesced = (await serverHandleV2.shutdown()).exit.outcome !== 'unconfirmed'
        quiescenceConfirmed = quiesced
        if (!quiesced) {
          bootstrapLogger.warning(
            'OpenCode server did not confirm shutdown within the quiescence window; the checkpoint that follows may race a still-live writer',
          )
        }
      } catch (shutdownError) {
        quiescenceConfirmed = false
        bootstrapLogger.warning('Server shutdown failed (non-fatal)', {
          error: toErrorMessage(shutdownError),
        })
      }
    }

    if (storeConfig.enabled === true && repo !== '' && runId !== '') {
      const objectStoreLogger = createLogger({phase: 'object-store-artifacts'})
      try {
        const adapter = createS3Adapter(storeConfig, objectStoreLogger)
        const artifactResult =
          logPath === null
            ? {uploaded: 0, failed: 0}
            : await syncArtifactsToStore(adapter, storeConfig, agentIdentity, repo, runId, logPath, objectStoreLogger)
        if (logPath === null) {
          objectStoreLogger.warning(
            'Skipping the object-store artifact sync: this isolate-agent run has no log snapshot from a confirmed sandbox take-back, so the shared log directory is not read',
          )
        }
        const snapshot = metrics.getMetrics()
        const sessionIds = [...new Set([...snapshot.sessionsUsed, ...snapshot.sessionsCreated])]
        const metadata = {
          runId,
          timestamp: new Date().toISOString(),
          tokenUsage: snapshot.tokenUsage,
          timing: {
            startTime: snapshot.startTime,
            endTime: snapshot.endTime,
            duration: snapshot.duration,
          },
          cacheStatus: snapshot.cacheStatus,
          cacheSource: snapshot.cacheSource,
          sessionIds,
          sessionsUsed: snapshot.sessionsUsed,
          sessionsCreated: snapshot.sessionsCreated,
          prsCreated: snapshot.prsCreated,
          commitsCreated: snapshot.commitsCreated,
          commentsPosted: snapshot.commentsPosted,
          model: snapshot.model,
          cost: snapshot.cost,
          errors: snapshot.errors,
          artifactUpload: artifactResult,
        }
        const metadataResult = await syncMetadataToStore(
          adapter,
          storeConfig,
          agentIdentity,
          repo,
          runId,
          metadata,
          objectStoreLogger,
        )
        if (metadataResult.success) {
          // Marks that the rich payload above landed, so post.ts's retry branch (if it
          // ever runs) knows not to overwrite it with a thin cleanupSkipped placeholder.
          core.saveState(STATE_KEYS.CLEANUP_METADATA_WRITTEN, 'true')
        }
      } catch (error) {
        objectStoreLogger.warning('Object store artifact or metadata sync failed (non-fatal)', {
          error: toErrorMessage(error),
        })
      }
    }

    const cacheComponents = buildCacheKeyComponents()

    const cacheLogger = createLogger({phase: 'cache-save'})
    const finalProjectIdPath = path.join(finalWorkspace, '.git', 'opencode')

    // Persistence safety gate (plan Unit 12): decline the save entirely -- neither backend
    // is attempted -- rather than risk checkpointing or uploading state written by (or
    // guarded by) something this run can no longer vouch for. Checked in this order because
    // each is a distinct, independently-sufficient reason to decline, and only the first
    // one found is reported -- a reader needs one clear cause, not a combined list of
    // conditions that may not all still be true by the time they read it:
    //   1. Unresolved ownership: a background subagent this run owns might still be
    //      writing (unknown entries are not distinguishable from live writers -- see
    //      OwnershipLedger.isPersistenceSafe).
    //   2. Unconfirmed quiescence: the OpenCode server itself might still be writing.
    //   3. Unverified lease continuity: this run can no longer be certain no other Action
    //      run has taken over the Action coordination lock and is writing the same session
    //      object concurrently. Reads the LATCHED
    //      `continuityUnverified()` (never cleared by a later successful renewal), not the
    //      unlatched `hasFailed()` (which a later success resets) -- a tick that failed
    //      earlier in this invocation and then recovered is still a coverage gap that
    //      occurred, not health. Falls back to `hasFailed()` only for legacy hand-built
    //      `LeaseController` test doubles that predate the latched accessor. Only checked
    //      when a lock was actually held -- a lock-free run (S3 disabled, or acquisition
    //      failed/held-by-other already short-circuited) never held a lease to lose, so it
    //      must persist normally (see origin: R22a).
    // Settle any renewal tick that is currently in flight BEFORE reading continuity below --
    // WITHOUT stopping renewal (that stays active through the save this gate is about to
    // allow). Without this, a tick in flight at gate time has not failed yet, so the gate
    // below reads clean and the save proceeds, and only then does the tick resolve unverified
    // -- a real race, since renewal ticks on a 30s interval and this gate runs far more often
    // than that. `settle()` makes the reading final for the tick that was in flight at
    // decision time, while leaving the timer running for the persistence step itself. Optional
    // chained for the same legacy-test-double reason as `continuityUnverified` below.
    await leaseRenewal?.settle?.()

    const ownershipSafe = ownershipLedger === undefined || ownershipLedger.isPersistenceSafe()
    const continuityUnverifiedNow =
      leaseRenewal != null && (leaseRenewal.continuityUnverified?.() ?? leaseRenewal.hasFailed())
    const declineReason = skipSessionPersistence
      ? (persistenceDeclineReason ??
        'this run did not acquire the Action coordination lock, so it must not write the shared session store')
      : ownershipSafe === false
        ? 'background subagent work this run owns is still unresolved (the ownership ledger has entries that are outstanding or unknown), so persisting could race a live writer'
        : quiescenceConfirmed === false
          ? 'the OpenCode server did not confirm it had stopped writing before this point, so the checkpoint could not be trusted to see a quiet database'
          : continuityUnverifiedNow
            ? 'the coordination lease could not verify uninterrupted coverage, so this run can no longer be certain another Action run has not taken over and is writing the same session state'
            : null

    // The object store keeps ONE shared session object per repo, written with an upload that is conditional on
    // the ETag this run restored (so a run holding the lease cannot overwrite a newer object), and
    // every gate above reads "safe" for a run that never took the lock (no ledger, no server handle, no lease
    // to lose) -- the dedup skip and the routing skip both return before `runAcquireLock` and still reach this
    // phase. So the publish needs POSITIVE evidence that this run acquired the Action lock: only
    // `runAcquireLock`'s `acquired` outcome sets a lock ETag or a lease renewal. Anything else writes the
    // Actions cache only.
    const holdsLease = lockEtag != null || leaseRenewal != null
    const storePublishWithheld = storeConfig.enabled === true && holdsLease === false
    const storeReadFailed = storeConfig.enabled === true && holdsLease && objectStoreReadFailed
    const storePublishWithheldReason = storePublishWithheld
      ? 'lease-not-acquired'
      : storeReadFailed
        ? 'store-read-failed'
        : undefined

    let cacheSaveResult: CacheSaveResult
    if (declineReason == null) {
      cacheSaveResult = await withSpan(
        traceSpan.startChild('cache save'),
        async () =>
          saveCache({
            components: cacheComponents,
            runId: getGitHubRunId(),
            logger: cacheLogger,
            storagePath: getOpenCodeStoragePath(),
            authPath: getOpenCodeAuthPath(),
            projectIdPath: finalProjectIdPath,
            storeConfig,
            objectStorePublish: holdsLease ? (storeReadFailed ? 'withhold-read-failed' : 'publish') : 'withhold',
            ...(objectStoreBase === undefined ? {} : {objectStoreBase}),
            skipCache,
          }),
        saved => cacheSaveSpanResult(saved),
      )
    } else {
      cacheLogger.warning('Declining cache save: persistence safety could not be confirmed', {reason: declineReason})
      cacheSaveResult = {cachePersisted: false, storePersisted: false, outcome: 'ownership-declined'}
      traceSpan.startChild('cache save').end({outcome: 'skipped', reason: 'ownership-declined'})
    }
    cacheSaveOutcome = cacheSaveResult.outcome

    // Written on every path a result exists, not just success: a boolean-only-on-success
    // write left store-only persistence unrecorded, so the post hook saw an unset
    // CACHE_SAVED and repeated the entire save even though state was already durable.
    const cacheSaveStateValue = toCacheSaveStateValue(cacheSaveResult)
    core.saveState(STATE_KEYS.CACHE_SAVED, cacheSaveStateValue)

    // Set from cleanup, not finalize.ts: the save has not happened yet when finalize
    // writes its outputs. A throw here (e.g. no GITHUB_OUTPUT file) must not skip the
    // summary write or artifact upload below.
    try {
      setCacheSaveResultOutput(cacheSaveStateValue)
    } catch (outputError) {
      cacheLogger.warning('Failed to set cache-save-result output (non-fatal)', {
        error: toErrorMessage(outputError),
      })
    }

    // A repository owner sees this without reading logs. Written here, not in
    // finalize.ts's writeJobSummary: the main summary table is already flushed by the
    // time this outcome is known. `declineReason` (undefined on every other outcome) is
    // what makes a declined persistence a visible, explained outcome rather than a silent
    // skip indistinguishable from a routine 'checkpoint-declined' or 'skipped-empty' row.
    await writeCacheSaveResultSummary(
      cacheSaveResult,
      'main',
      cacheLogger,
      declineReason ?? undefined,
      declineReason == null
        ? (storePublishWithheldReason ??
            (cacheSaveResult.storePublishConflicted === true ? 'store-changed' : undefined))
        : undefined,
    )

    if (isOpenCodePromptArtifactEnabled() && logPath !== null) {
      const artifactLogger = createLogger({phase: 'artifact-upload'})
      const artifactUploaded = await uploadLogArtifact({
        logPath,
        runId: getGitHubRunId(),
        runAttempt: getGitHubRunAttempt(),
        invocationIdentity: getInvocationIdentity(),
        logger: artifactLogger,
      })
      if (artifactUploaded) {
        core.saveState(STATE_KEYS.ARTIFACT_UPLOADED, 'true')
      }
    }
  } catch (cleanupError) {
    bootstrapLogger.warning('Cleanup failed (non-fatal)', {
      error: toErrorMessage(cleanupError),
    })
  } finally {
    // Stop lease renewal BEFORE releasing the lock -- renewal must keep ticking through
    // execution, drain, and the persistence step above (plan Unit 12), so this is the
    // first point after persistence where it is safe to stop it. `stop()` awaits any
    // in-flight tick so `currentEtag()` reflects the most recently confirmed renewal
    // (not the original acquisition ETag, which the release below would otherwise use
    // and fail its conditional delete's precondition against).
    let effectiveLockEtag = lockEtag
    if (leaseRenewal != null) {
      await leaseRenewal.stop()
      effectiveLockEtag = leaseRenewal.currentEtag()
    }

    // Always release the Action coordination lock — even if cleanup steps above failed —
    // so the next Action run can proceed without waiting for the 15-minute TTL to expire.
    if (effectiveLockEtag != null && storeConfig.enabled === true) {
      const releaseLogger = createLogger({phase: 'lock-release'})
      try {
        const adapter = createS3Adapter(storeConfig, releaseLogger)
        const releaseResult = await releaseLock(
          {
            storeAdapter: adapter,
            storeConfig,
            lockTtlSeconds: DEFAULT_LOCK_TTL_SECONDS,
            heartbeatIntervalMs: DEFAULT_HEARTBEAT_INTERVAL_MS,
            staleThresholdMs: DEFAULT_STALE_THRESHOLD_MS,
            pendingStaleThresholdMs: DEFAULT_PENDING_STALE_THRESHOLD_MS,
          },
          repo,
          effectiveLockEtag,
          releaseLogger,
          ACTION_LOCK_SCOPE,
        )
        if (releaseResult.success === false) {
          releaseLogger.warning('Lock release failed (non-fatal)', {
            error: releaseResult.error.message,
            repo,
          })
        } else {
          // Released: the post hook has nothing left to free.
          core.saveState(STATE_KEYS.LOCK_HOLDER_ID, '')
          core.saveState(STATE_KEYS.LOCK_HOLDER_JOB, '')
          core.saveState(STATE_KEYS.LOCK_ACQUISITION_TOKEN, '')
          releaseLogger.debug('Lock released', {repo})
        }
      } catch (releaseError) {
        releaseLogger.warning('Lock release threw (non-fatal)', {
          error: toErrorMessage(releaseError),
          repo,
        })
      }
    }

    // Read AFTER `stop()` above, not the earlier `continuityUnverifiedNow` used for the
    // cache-save gate: `stop()` can itself latch this (an unresolved tick when the grace
    // period elapses -- see `LeaseController.stop`'s doc), so this is the final, complete
    // reading for the invocation, returned to `run.ts` for the FINAL outcome assessment.
    continuityUnverified = leaseRenewal != null && (leaseRenewal.continuityUnverified?.() ?? leaseRenewal.hasFailed())
  }

  return {quiescenceConfirmed, continuityUnverified, cacheSaveOutcome}
}

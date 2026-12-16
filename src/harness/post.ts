import type {ObjectStoreConfig} from '@fro-bot/runtime'
import type {LifecycleSpan, SpanResult} from '../shared/lifecycle-tracer.js'
import type {Logger} from '../shared/logger.js'
import * as path from 'node:path'
import process from 'node:process'
import * as core from '@actions/core'
import {createS3Adapter, syncArtifactsToStore, syncMetadataToStore} from '@fro-bot/runtime'
import {writeCacheSaveResultSummary} from '../features/observability/job-summary.js'
import {uploadLogArtifact} from '../services/artifact/index.js'
import {buildCacheKeyComponents, saveCache} from '../services/cache/index.js'
import {removeGhConfigDir} from '../services/setup/gh-config-dir.js'
import {parseCacheSaveStateValue} from '../shared/cache-save-result.js'
import {cacheSaveSpanResult} from '../shared/cache-save-span.js'
import {
  getGitHubRepository,
  getGitHubRunAttempt,
  getGitHubRunId,
  getGitHubWorkspace,
  getInvocationIdentity,
  getOpenCodeAuthPath,
  getOpenCodeStoragePath,
  isOpenCodePromptArtifactEnabled,
} from '../shared/env.js'
import {toErrorMessage} from '../shared/errors.js'
import {createLogger} from '../shared/logger.js'
import {STATE_KEYS} from './config/state-keys.js'
import {LOCK_RELEASE_TIMEOUT_MS, releaseActionLockIfHeld, runWithDeadline} from './phases/acquire-lock.js'
import {resolveLogReadPath} from './phases/log-snapshot.js'
import {startPostTrace} from './post-trace.js'

export interface PostOptions {
  logger?: Logger
  /** How long the trace export waits for the collector. Default: the tracer's own bound. */
  flushBoundMs?: number
}

export interface PostResult {
  /**
   * True when this step sent (or tried to send) a span. The collector's retry timer can then outlive the work, so the entry
   * point ends the process itself once `runPost` returns. False leaves the process to end as it always did.
   */
  readonly traced: boolean
}

/** What post decided, for its span: one of retry-save, skip or safety-skip, and how it ended. */
interface PostOutcome {
  result: SpanResult
}

type PostAction = 'retry-save' | 'safety-skip' | 'skip'

function decide(span: LifecycleSpan, outcome: PostOutcome, action: PostAction, result: SpanResult): void {
  span.setAttribute('fro_bot.post.action', action)
  outcome.result = result
}

function readOptionalState(key: string): string | undefined {
  const value = core.getState(key)
  return value.length > 0 ? value : undefined
}

function reconstructStoreConfigFromState(): ObjectStoreConfig | undefined {
  const enabled = readOptionalState(STATE_KEYS.S3_ENABLED)
  const bucket = readOptionalState(STATE_KEYS.S3_BUCKET)
  const prefix = readOptionalState(STATE_KEYS.S3_PREFIX)

  // Region is intentionally not part of the required guard. Non-AWS providers
  // (Cloudflare R2, MinIO, Backblaze B2) may run with an empty region value,
  // and core.getState returns '' → undefined for readOptionalState. Requiring
  // region here would silently disable post-action S3 sync for those providers.
  if (enabled == null || bucket == null || prefix == null) {
    return undefined
  }

  const region = readOptionalState(STATE_KEYS.S3_REGION) ?? ''
  const endpoint = readOptionalState(STATE_KEYS.S3_ENDPOINT)
  const expectedBucketOwner = readOptionalState(STATE_KEYS.S3_EXPECTED_BUCKET_OWNER)
  const allowInsecureEndpoint = readOptionalState(STATE_KEYS.S3_ALLOW_INSECURE_ENDPOINT)
  const sseEncryption = readOptionalState(STATE_KEYS.S3_SSE_ENCRYPTION)
  const sseKmsKeyId = readOptionalState(STATE_KEYS.S3_SSE_KMS_KEY_ID)

  return {
    enabled: enabled === 'true',
    bucket,
    region,
    prefix,
    endpoint,
    expectedBucketOwner,
    allowInsecureEndpoint: allowInsecureEndpoint === 'true',
    sseEncryption: sseEncryption === 'aws:kms' || sseEncryption === 'AES256' ? sseEncryption : undefined,
    sseKmsKeyId,
  }
}

/**
 * Frees the Action lock when the main step died holding it (cancelled or killed before cleanup's release). The main
 * step records its holder id, job and per-acquisition token on acquisition and clears them after a successful
 * release, so no record means nothing to do. The delete needs the stored holder, job and token to all match (then
 * an `If-Match` on the ETag just read), so a successor's lock is never touched. At `LOCK_RELEASE_TIMEOUT_MS` the
 * requests are aborted, not just abandoned; never throws.
 */
async function releaseOrphanedLock(logger: Logger): Promise<void> {
  try {
    const holderId = readOptionalState(STATE_KEYS.LOCK_HOLDER_ID)
    if (holderId == null) return
    const holderJob = readOptionalState(STATE_KEYS.LOCK_HOLDER_JOB)
    const acquisitionToken = readOptionalState(STATE_KEYS.LOCK_ACQUISITION_TOKEN)

    const storeConfig = reconstructStoreConfigFromState()
    if (storeConfig?.enabled !== true) return

    const repo = getGitHubRepository()
    const released = await runWithDeadline(
      async signal =>
        releaseActionLockIfHeld({
          storeConfig,
          repo,
          holderId,
          ...(holderJob === undefined ? {} : {holderJob}),
          ...(acquisitionToken === undefined ? {} : {acquisitionToken}),
          signal,
          logger: createLogger({phase: 'post-lock-release'}),
        }),
      LOCK_RELEASE_TIMEOUT_MS,
      `Lock release exceeded ${LOCK_RELEASE_TIMEOUT_MS}ms`,
    )
    if (released.success === false) {
      logger.warning('Post-action lock release failed (non-fatal)', {error: released.error.message, repo, holderId})
      return
    }
    logger.info('Post-action lock release', {outcome: released.data, repo, holderId})
  } catch (error) {
    logger.warning('Post-action lock release threw (non-fatal)', {error: toErrorMessage(error)})
  }
}

/** The post step. Resolves with nothing; `runPostStep` says whether a span was sent, for the entry point. */
export async function runPost(options: PostOptions = {}): Promise<void> {
  await runPostStep(options)
}

export async function runPostStep(options: PostOptions = {}): Promise<PostResult> {
  const logger = options.logger ?? createLogger({phase: 'post'})
  // First of everything: the trace inputs are read, masked and removed before anything below can fail. A step with no trace
  // record, or with tracing off, gets a no-op and says nothing.
  const trace = startPostTrace({
    logger,
    ...(options.flushBoundMs === undefined ? {} : {flushBoundMs: options.flushBoundMs}),
  })
  // What the span ends with unless a branch below says otherwise: a throw out of the save logic.
  const outcome: PostOutcome = {result: {outcome: 'failed', reason: 'exception'}}

  // The lock is not renewed in this process and may already have expired, so holding it does not protect any
  // write below, which is why the persistence retry never publishes the session to the object store (only the
  // Actions cache). The release only frees a lock this run still owns, and runs after that work finishes or throws.
  try {
    await persistRunState(logger, trace.span, outcome)
  } finally {
    try {
      await releaseOrphanedLock(logger)
    } finally {
      try {
        await removeOrphanedGhConfigDir(logger)
      } finally {
        // After everything else, so the export is the last thing this step waits for, and a throw above still sends the span.
        await trace.finish(outcome.result)
      }
    }
  }
  return {traced: trace.enabled}
}

/**
 * Removes the run's `gh` config directory when the main step recorded it and died before removing it (cancelled or killed;
 * its own `finally` clears the record once the directory is gone). It holds the token in `hosts.yml`, which a later step in
 * the caller's job could read. On an isolated run the directory belongs to the sandbox user until the main step confirmed the
 * take-back, so it is left alone for anything but an explicit `restored`. Never throws.
 */
async function removeOrphanedGhConfigDir(logger: Logger): Promise<void> {
  try {
    const dir = readOptionalState(STATE_KEYS.GH_CONFIG_DIR)
    if (dir == null) return
    const isolatedRun = core.getState(STATE_KEYS.ISOLATED_RUN) === 'true'
    const sandboxState = core.getState(STATE_KEYS.SANDBOX_STATE)
    if (!(sandboxState === 'restored' || (sandboxState === '' && !isolatedRun))) {
      logger.warning(
        'Leaving the gh config directory in place: the main step did not confirm the isolate-agent sandbox was stopped and restored',
      )
      return
    }
    await removeGhConfigDir(dir, process.env, logger)
  } catch (error) {
    logger.warning('Post-action gh config directory removal threw (non-fatal)', {error: toErrorMessage(error)})
  }
}

const SANDBOX_LOGS_SKIPPED =
  'Skipping the log upload: this isolate-agent run has no log snapshot from a confirmed sandbox take-back, so the shared log directory is not read'

async function persistRunState(logger: Logger, span: LifecycleSpan, outcome: PostOutcome): Promise<void> {
  const shouldSaveCache = core.getState(STATE_KEYS.SHOULD_SAVE_CACHE)
  // parseCacheSaveStateValue treats an absent key (main step crashed before cleanup ran)
  // or an unrecognized value (e.g. 'true' from an older action version, or corrupted
  // state) as 'not-persisted' -- fail toward retrying the save, never toward skipping it,
  // since this post hook is the last chance to persist state for the run.
  const cacheSaved = parseCacheSaveStateValue(core.getState(STATE_KEYS.CACHE_SAVED))
  // Written by the main step's bootstrap from the `skip-cache` input; the post hook reads state, not inputs.
  const skipCache = core.getState(STATE_KEYS.SKIP_CACHE) === 'true'
  const sessionId = core.getState(STATE_KEYS.SESSION_ID) || null
  const storeConfig = reconstructStoreConfigFromState()
  // On an isolated run the log directory is sandbox-writable until the main step confirms the teardown. Only an explicit
  // `restored` opens it: a missing state (the main step died), `pending` and `unsafe` all keep it closed. A run that never
  // touched the sandbox has neither marker and is unaffected.
  const isolatedRun = core.getState(STATE_KEYS.ISOLATED_RUN) === 'true'
  const sandboxState = core.getState(STATE_KEYS.SANDBOX_STATE)
  const logsTrusted = sandboxState === 'restored' || (sandboxState === '' && !isolatedRun)
  // The shared log directory is re-handed to every later isolated step's sandbox, so an isolated run publishes only the
  // copy its own main step took at its confirmed take-back, and nothing when it took none. Never the shared path.
  const logPath = resolveLogReadPath({
    isolated: isolatedRun,
    trusted: logsTrusted,
    snapshotPath: core.getState(STATE_KEYS.LOG_SNAPSHOT_DIR) || null,
  })

  span.setAttribute('fro_bot.cache.state', cacheSaved)

  logger.debug('Post-action state', {
    shouldSaveCache,
    cacheSaved,
    sessionId,
    hasStoreConfig: storeConfig != null,
  })

  if (shouldSaveCache !== 'true') {
    logger.info('Skipping post-action: event was not processed', {shouldSaveCache})
    decide(span, outcome, 'skip', {outcome: 'skipped', reason: 'event-not-processed'})
    return
  }

  if (cacheSaved === 'durable' || cacheSaved === 'store-only' || cacheSaved === 'skipped') {
    // durable: the cache write itself already persisted -- nothing left to do.
    // store-only: the database is durable in the object store independently of the cache
    //   write -- only opencode.db travels through the store (DB_V2_TRANSPORTABLE_BASENAMES),
    //   not .git/opencode or the rest of the storage dir the Actions cache carries; those
    //   Actions-cache-only files are simply rebuilt on the next run. The skip here is
    //   justified by that database durability, NOT by an inference that retrying the cache
    //   write would fail again -- that futility argument is exactly the inference this
    //   plan's Key Technical Decisions reject (see cache-save-result.ts's CacheSaveOutcome
    //   doc on cache-rejected). The retry below never publishes to the object store, so
    //   repeating the save here would only re-attempt the Actions cache write, which the
    //   store already makes redundant for the database.
    // skipped: `skip-cache` is `true` or `SKIP_CACHE=true` -- a deliberate no-op; retrying would just repeat it.
    const skipReason =
      cacheSaved === 'durable'
        ? 'cache saved by main action'
        : cacheSaved === 'store-only'
          ? 'state persisted to the object store by main action'
          : 'main action skipped the save'
    logger.info(`Skipping post-action: ${skipReason}`, {cacheSaved})
    decide(span, outcome, 'skip', {
      outcome: 'skipped',
      reason: cacheSaved === 'skipped' ? 'main-skipped' : `saved-${cacheSaved}`,
    })
  } else if (cacheSaved === 'declined-for-safety') {
    // runCleanup's persistence safety gate declined the save because it could not confirm
    // no other writer could still be touching this session's state (unresolved background
    // subagent ownership, unconfirmed OpenCode server quiescence, or a failed coordination
    // lease renewal -- see runCleanup, src/harness/phases/cleanup.ts). This post hook must
    // honor that decline rather than override it: it runs with strictly LESS information
    // than cleanup had -- no OpenCodeV2ServerHandle, no ownership ledger, no lease -- so it
    // cannot be more confident that persisting now is safe than the step that just declined.
    // A process-boundary argument does not rescue a blind retry here: a failed lease
    // renewal means another Action run (e.g. a retried run) may hold
    // the lock and be writing the same object-store prefix regardless of which process this
    // is, and unconfirmed quiescence means the OpenCode child's exit was never confirmed --
    // a runner does not guarantee orphaned children are reaped between steps, so "it must be
    // gone by now" is an assumption, not a guarantee, in exactly the case that produced this
    // decline. See CacheSaveStateValue's `declined-for-safety` doc (cache-save-result.ts)
    // for why this is the one state value that must NOT fall through to the retry branch
    // below, unlike every other not-persisted case.
    logger.info('Skipping post-action: honoring persistence safety decline from main action, not retrying', {
      cacheSaved,
    })
    decide(span, outcome, 'safety-skip', {outcome: 'skipped', reason: 'persistence-declined'})
    await writeCacheSaveResultSummary(
      {cachePersisted: false, storePersisted: false, outcome: 'ownership-declined'},
      'post-skip-safety',
      logger,
    )
  } else if (isolatedRun) {
    // `isolate-agent`: the sandbox user wrote this state. The main step's `finally` stops its processes, takes the files
    // back and only then persists, so reaching here with `not-persisted` means that did not complete or was skipped for
    // a reason this process cannot verify (it has no sandbox account, journal or process view). Retrying a save could
    // checkpoint a database a live sandbox process is still writing, so it never retries. Nothing is killed or deleted
    // here either: the main step owns that, and the hosted VM is discarded after the job.
    //
    // A `restored` sandbox with `not-persisted` is a different case: the teardown finished, so the sandbox is not what is
    // unconfirmed. `not-persisted` does not say why nothing durable was recorded: the main step may have ended between the
    // teardown and its save (a signal or a failure, which leave the seeded value), or cleanup may have finished its save
    // attempt and had both backends reject it. Say only what the state establishes. Either way post declines: a killed
    // server may have left a torn session database (#2168).
    if (sandboxState === 'restored') {
      logger.info(
        'Skipping post-action save: the sandbox was restored but the main step recorded no durable session save, so post does not retry it',
        {cacheSaved},
      )
      decide(span, outcome, 'safety-skip', {outcome: 'skipped', reason: 'no-save-recorded'})
    } else {
      logger.warning(
        'Skipping post-action save: this run used isolate-agent and the main step did not confirm the sandbox was stopped and restored',
        {cacheSaved},
      )
      decide(span, outcome, 'safety-skip', {outcome: 'skipped', reason: 'sandbox-unconfirmed'})
    }
    await writeCacheSaveResultSummary(
      {cachePersisted: false, storePersisted: false, outcome: 'ownership-declined'},
      'post-skip-safety',
      logger,
    )
  } else {
    const runId = String(getGitHubRunId())
    // Only the session save is gated on `skip-cache`; the metadata and log recovery below still run, because a main step
    // that died after arming this hook (before cleanup) leaves them as the only record of the run.
    if (skipCache) {
      logger.info('Skipping post-action session save: skip-cache was set', {cacheSaved})
      decide(span, outcome, 'skip', {outcome: 'skipped', reason: 'skip-cache'})
    } else {
      const saveSpan = span.startChild('cache save retry')
      decide(span, outcome, 'retry-save', {outcome: 'failed', reason: 'save-failed'})
      try {
        // No shutdown()/quiescence wait happens here, unlike cleanup.ts. There is no
        // OpenCodeV2ServerHandle in this process at all -- runPost is the Action's separate
        // `post:` step, invoked by the runner as a fresh process well after the main step
        // (and everything it spawned, including the OpenCode child cleanup.ts shut down)
        // has already exited.
        //
        // This branch only ever runs for `not-persisted`: nothing durable happened yet
        // (checkpoint declined for a reason unrelated to persistence safety, no cacheable
        // content existed, or a cache write was rejected/errored with no store persistence),
        // or the state was absent/garbled. It deliberately does NOT run for
        // `declined-for-safety` (see the branch above) -- that decline is not a "nothing
        // happened yet" gap this retry can safely close. A process boundary proves there is
        // no live writer *in this run's own process tree*, which is enough to justify
        // retrying an ordinary not-persisted save. It proves nothing about a failed lease
        // renewal (another Action run entirely -- e.g. a retried run --
        // may hold the lock and be writing the same object-store prefix right now, regardless
        // of which process this one is) or about unconfirmed quiescence (a runner does not
        // guarantee orphaned children are reaped between steps, so "the OpenCode child must be
        // gone by now" is an assumption, not a guarantee, in exactly the case that produced
        // that decline). That is why those two reasons, plus unresolved ownership, get their
        // own state value that skips this branch entirely rather than relying on this retry's
        // reasoning to cover them too.
        const components = buildCacheKeyComponents()
        // GITHUB_WORKSPACE is a runner-level environment variable set for the whole job,
        // not something that requires STATE handoff from the main step — it is available
        // here exactly the way getOpenCodeStoragePath/getOpenCodeAuthPath already are.
        // Deriving it the same way cleanup.ts does (cleanup.ts:179) keeps the two save call
        // sites symmetric: a save that only lands here still archives .git/opencode.
        const projectIdPath = path.join(getGitHubWorkspace(), '.git', 'opencode')
        const cacheSaveOptions = {
          components,
          runId: getGitHubRunId(),
          logger,
          storagePath: getOpenCodeStoragePath(),
          authPath: getOpenCodeAuthPath(),
          projectIdPath,
          ...(storeConfig == null ? {} : {storeConfig}),
          // The main step releases the coordination lease before this step runs (and a run that never held
          // one has none), so this retry holds no lease. The object store keeps ONE shared session object per
          // repo, written conditionally on the ETag a restoring run holds (the post hook holds none), so publishing from here could roll back a newer
          // session a successor run already published. Only the Actions cache is retried.
          objectStorePublish: 'withhold',
        } as const

        // Said before the save, so it is on record even when the cache write throws.
        const storePublishWithheld = storeConfig?.enabled === true
        if (storePublishWithheld) {
          logger.info(
            'Post-action withheld the object-store session publish: the main step has released the coordination lease, so only the Actions cache is retried',
          )
        }

        const saveResult = await saveCache(cacheSaveOptions)
        // The retried save's result is the run's final save result: on the child span, on the post span, and as its own key.
        saveSpan.end(cacheSaveSpanResult(saveResult))
        span.setAttribute('fro_bot.cache.save_result', saveResult.outcome)
        outcome.result = cacheSaveSpanResult(saveResult)

        // The post hook cannot set `cache-save-result`: GitHub Actions `runs.post:` steps run
        // after every other step in the job, so no downstream step could ever read it even if
        // the write succeeded. The job summary is the only surface available here.
        await writeCacheSaveResultSummary(
          saveResult,
          'post-retry',
          logger,
          undefined,
          storePublishWithheld ? 'lease-released' : undefined,
        )

        // "No cache content to save" is reserved for skipped-empty. Every other outcome gets
        // its own line naming it, so a checkpoint decline is distinguishable from a
        // rejected/errored cache write.
        if (saveResult.cachePersisted === true) {
          logger.info('Post-action cache saved', {sessionId})
        } else if (saveResult.outcome === 'skipped-empty') {
          logger.info('Post-action: no cache content to save', {sessionId})
        } else {
          logger.info(`Post-action cache save did not persist (${saveResult.outcome})`, {
            sessionId,
            storePersisted: saveResult.storePersisted,
          })
        }
      } catch (error) {
        logger.warning('Post-action cache save failed (non-fatal)', {
          error: toErrorMessage(error),
        })
        saveSpan.recordException(error)
        saveSpan.end({outcome: 'failed', reason: 'save-failed'})
      }
    }

    if (storeConfig?.enabled === true) {
      const syncSpan = span.startChild('object store sync')
      try {
        const objectStoreLogger = createLogger({phase: 'post-object-store'})
        const adapter = createS3Adapter(storeConfig, objectStoreLogger)
        const repo = getGitHubRepository()
        const runAttempt = getGitHubRunAttempt()
        // CLEANUP_METADATA_WRITTEN distinguishes "cleanup ran and already uploaded the rich
        // payload" from "cleanup never ran" -- CACHE_SAVED alone can't: run.ts seeds
        // 'not-persisted' before cleanup ever executes, so that value is also what a crash
        // before cleanup would leave behind. Skipping here avoids clobbering cleanup's
        // token usage/timing/session/PR/commit/error payload with this thin placeholder.
        if (core.getState(STATE_KEYS.CLEANUP_METADATA_WRITTEN) !== 'true') {
          await syncMetadataToStore(
            adapter,
            storeConfig,
            'github',
            repo,
            runId,
            {
              runId,
              timestamp: new Date().toISOString(),
              cleanupSkipped: true,
              runAttempt,
            },
            objectStoreLogger,
          )
        }
        if (logPath === null) {
          objectStoreLogger.warning(SANDBOX_LOGS_SKIPPED)
        } else {
          await syncArtifactsToStore(adapter, storeConfig, 'github', repo, runId, logPath, objectStoreLogger)
        }
        syncSpan.end({outcome: 'succeeded'})
      } catch (error) {
        logger.warning('Post-action object store sync failed (non-fatal)', {
          error: toErrorMessage(error),
        })
        syncSpan.recordException(error)
        syncSpan.end({outcome: 'failed', reason: 'sync-failed'})
      }
    }
  }

  if (isOpenCodePromptArtifactEnabled() && logPath === null) {
    logger.warning(SANDBOX_LOGS_SKIPPED)
  } else if (isOpenCodePromptArtifactEnabled() && logPath !== null) {
    const artifactUploaded = core.getState(STATE_KEYS.ARTIFACT_UPLOADED)
    if (artifactUploaded !== 'true') {
      const uploadSpan = span.startChild('artifact upload')
      try {
        const artifactLogger = createLogger({phase: 'post-artifact-upload'})
        await uploadLogArtifact({
          logPath,
          runId: getGitHubRunId(),
          runAttempt: getGitHubRunAttempt(),
          invocationIdentity: getInvocationIdentity(),
          logger: artifactLogger,
        })
        uploadSpan.end({outcome: 'succeeded'})
      } catch (error) {
        logger.warning('Post-action artifact upload failed (non-fatal)', {
          error: toErrorMessage(error),
        })
        uploadSpan.recordException(error)
        uploadSpan.end({outcome: 'failed', reason: 'upload-failed'})
      }
    }
  }
}

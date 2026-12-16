import type {CacheSaveResult} from '../../shared/cache-save-result.js'
import type {Logger} from '../../shared/logger.js'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import process from 'node:process'
import * as core from '@actions/core'
import {
  createS3Adapter,
  DB_V2_FAMILY_BASENAMES,
  DB_V2_MAIN_BASENAME,
  DB_V2_TRANSPORTABLE_BASENAMES,
  DB_V2_WAL_BASENAME,
  syncSessionsToStore,
} from '@fro-bot/runtime'
import {STORAGE_VERSION} from '../../shared/constants.js'
import {getGitHubRunAttempt, getInvocationIdentity} from '../../shared/env.js'
import {toErrorMessage} from '../../shared/errors.js'
import {htmlParagraph, htmlStrong, htmlText} from '../../shared/summary-html.js'
import {buildSaveCacheKey} from './cache-key.js'
import {checkpointDatabase} from './checkpoint.js'
import {buildCachePathsV2, deleteAuthJson} from './paths.js'
import {defaultCacheAdapter, type SaveCacheOptions} from './types.js'

/**
 * Writes `storage/.version` as a new regular file and renames it over the old one. A plain write would follow a final
 * symlink the sandbox user of `isolate-agent` could have planted there; a rename replaces the link itself and never touches
 * its target. The temp name is exclusive (`wx`, which also refuses to follow a link at that name).
 */
export async function writeStorageVersion(storagePath: string): Promise<void> {
  const versionFile = path.join(storagePath, '.version')
  await fs.mkdir(storagePath, {recursive: true})
  const temp = path.join(storagePath, `.version.${process.pid}.${Date.now().toString(36)}.tmp`)
  try {
    await fs.writeFile(temp, String(STORAGE_VERSION), {encoding: 'utf8', flag: 'wx', mode: 0o644})
    await fs.rename(temp, versionFile)
  } catch (error) {
    await fs.rm(temp, {force: true})
    throw error
  }
}

async function directoryHasContent(dirPath: string): Promise<boolean> {
  try {
    const entries = await fs.readdir(dirPath)
    return entries.length > 0
  } catch {
    return false
  }
}

/**
 * Returns true if there is any real cacheable content: either storagePath has files,
 * or opencode.db itself exists and is non-empty in cachePaths.
 *
 * OpenCode 1.17.x persists sessions in opencode.db at path.dirname(storagePath), NOT
 * inside storagePath itself. Without this check the old guard would return false on every
 * real run, skipping the cache save and breaking session continuity.
 *
 * WAL mode note: this function is only reached after checkpointDatabase has already run
 * and resolved to 'checkpointed' or 'nothing-to-checkpoint' — a 'failed' outcome returns a
 * checkpoint-declined CacheSaveResult before this is ever called (see the checkpoint block
 * above). A healthy run therefore has all its data already merged into opencode.db by the time this
 * runs: checkpointDatabase merges a hot write-ahead log into the main file before this
 * check ever sees it (checkpoint.test.ts pins that as 'checkpointed', not skipped as
 * 'nothing-to-checkpoint'). This matters more now than it used to: neither
 * buildCachePaths (paths.ts) nor the object-store upload set
 * (DB_V2_TRANSPORTABLE_BASENAMES, packages/runtime/src/session/version.ts) includes the
 * write-ahead log at all any more, so if content were still sitting only in the WAL by
 * this point, it would be invisible here — not merely deprioritized. We still check every
 * DB-family path present in cachePaths here (not a hardcoded opencode.db reference), as a
 * defensive property rather than a load-bearing one: today that set is just opencode.db,
 * since neither the write-ahead log nor -shm are ever included.
 *
 * opencode.db-shm is deliberately excluded: buildCachePaths never includes it (it is
 * machine-local and stale by construction), so it never appears in cachePaths here. A
 * workspace whose only non-empty file is -shm correctly reports no cacheable content.
 */
async function hasCacheableContent(storagePath: string, cachePaths: readonly string[]): Promise<boolean> {
  if (await directoryHasContent(storagePath)) {
    return true
  }

  // Check every SQLite DB-family path already selected for save — any non-empty one is
  // sufficient. DB_FAMILY_BASENAMES is the single shared definition of these filenames
  // (see paths.ts); checking cachePaths membership is the right gate (avoids redundant
  // stat calls) and naturally excludes -shm since it is never in cachePaths.
  const dbFamilyPaths = cachePaths.filter(p => DB_V2_FAMILY_BASENAMES.includes(path.basename(p)))

  for (const dbPath of dbFamilyPaths) {
    try {
      const stat = await fs.stat(dbPath)
      if (stat.size > 0) {
        return true
      }
    } catch {
      // file missing or inaccessible — not cacheable from this source
    }
  }

  return false
}

/**
 * A declined save must be loud: a silent skip here reproduces the read-only-token
 * incident, where a discarded signal hid lost session continuity for a month. This
 * writes directly via `core.summary` (the same primitive `writeJobSummary` and the
 * dedup-skip summary use) because `saveCache` runs in both the cleanup and post-hook
 * paths, neither of which carries the full `RunMetrics` that `writeJobSummary` expects.
 * Non-blocking: logs a warning on failure but never throws.
 *
 * A decline here rarely costs a run its session work: `runCleanup` sets `CACHE_SAVED` to
 * `not-persisted` on decline (via `toCacheSaveStateValue`), so `runPost` (post.ts) retries
 * the Actions cache save later — by which point the main step has ended and the OpenCode
 * child has almost certainly exited, making the retry's checkpoint succeed. The retry never
 * publishes to the object store (`objectStorePublish: 'withhold'`): the main step released
 * the coordination lease, so only the Actions cache is retried.
 */
async function writeCheckpointDeclineSummary(reason: string, logger: Logger): Promise<void> {
  try {
    core.summary.addHeading('Fro Bot Agent Run — Cache Save Declined', 2).addRaw(
      `${htmlParagraph('The session cache was not saved at this point because the SQLite write-ahead log could not be checkpointed.')}\n` +
        `${htmlParagraph(`${htmlStrong('Reason:')} ${htmlText(reason)}`)}\n` +
        // core.summary.write() appends by default, so this block is never edited or
        // removed after the fact once written — it must describe only what is true right
        // now, not a predicted final outcome. It used to assert "the next run may restore
        // an older session," which reads as false the moment the post-action hook's
        // retry (src/harness/post.ts) succeeds — the documented, common recovery this
        // decline exists to make room for. That retry does not itself write a job summary
        // entry on success, so this wording is deliberately conditional rather than
        // promising a correction that may never visibly appear.
        '<blockquote>A retry from the post-action hook may still save the cache later in this run. Only if that retry also fails does the next run risk restoring an older session.</blockquote>\n',
    )
    await core.summary.write()
  } catch (error) {
    logger.warning('Failed to write cache-save-declined summary', {error: toErrorMessage(error)})
  }
}

/**
 * The first session path a less-trusted writer left as something other than what a save expects, or null. The sandbox
 * user of `isolate-agent` can plant a symlink where the data directory, the storage directory or the project-id file
 * belongs, or where a database file belongs; saving or uploading through one would read a runner-owned file. Missing
 * paths are fine (a first run has none).
 */
export async function findUnsafeSessionPath(
  storagePath: string,
  projectIdPath: string | undefined,
  dbFileNames: readonly string[],
): Promise<string | null> {
  const dbDir = path.dirname(storagePath)
  const mustNotBeLinks = projectIdPath === undefined ? [dbDir, storagePath] : [dbDir, storagePath, projectIdPath]
  for (const candidate of mustNotBeLinks) {
    const stats = await fs.lstat(candidate).catch(() => null)
    if (stats?.isSymbolicLink() === true) return candidate
  }
  for (const name of dbFileNames) {
    const candidate = path.join(dbDir, name)
    const stats = await fs.lstat(candidate).catch(() => null)
    if (stats !== null && !stats.isFile()) return candidate
  }
  // `storage/.version` is rewritten on every save: a link or special file there is never replaced or followed.
  const versionFile = path.join(storagePath, '.version')
  const versionStats = await fs.lstat(versionFile).catch(() => null)
  if (versionStats !== null && !versionStats.isFile()) return versionFile
  return null
}

export async function saveCache(options: SaveCacheOptions): Promise<CacheSaveResult> {
  const {components, runId, logger, storagePath, authPath, projectIdPath, cacheAdapter = defaultCacheAdapter} = options

  // The `skip-cache` input and the `SKIP_CACHE` variable are ORed so callers who set the variable keep their behavior.
  if (options.skipCache === true || process.env.SKIP_CACHE === 'true') {
    logger.debug('Skipping cache save (skip-cache input or SKIP_CACHE=true)')
    return {cachePersisted: false, storePersisted: false, outcome: 'skipped-by-configuration'}
  }

  // Sourced independently of options, the same way runId's caller derives it, rather than
  // widening SaveCacheOptions -- runAttempt and the invocation identity (job + matrix leg) are
  // process-wide runner facts, not per-call configuration. Deriving both here is also what
  // guarantees the post-action retry (post.ts) saves under exactly the key cleanup would have.
  //
  // Saves write only V2 keys (`opencode-v2-storage-*` in the cache, `sessions-v2/` in the object store), and the post
  // hook saves under the same keys as cleanup. Whether to save at all is not decided here: `run.ts` declines the cleanup
  // save, and never arms the post hook, for a run that ended before the V2 server started.
  const saveKey = buildSaveCacheKey(components, runId, getGitHubRunAttempt(), getInvocationIdentity())
  // Tracked across the try block (and visible to the catch below) because the store sync
  // and the cache write are independent backends: a thrown error from the cache write
  // (including the caught "already exists" collision) must not erase whatever the object
  // store already durably persisted earlier in the same attempt.
  let storePersisted = false
  let storePublishConflicted = false
  const conflictField = (): {storePublishConflicted?: true} =>
    storePublishConflicted ? {storePublishConflicted: true} : {}

  try {
    // Before anything reads or writes the session files: a link or special file where they belong is never followed.
    const unsafePath = await findUnsafeSessionPath(storagePath, projectIdPath, [
      DB_V2_MAIN_BASENAME,
      DB_V2_WAL_BASENAME,
      ...DB_V2_TRANSPORTABLE_BASENAMES,
    ])
    if (unsafePath !== null) {
      logger.warning('Declining cache save: a session path is a symlink or not a regular file', {path: unsafePath})
      return {cachePersisted: false, storePersisted: false, outcome: 'ownership-declined'}
    }

    await deleteAuthJson(authPath, storagePath, logger)

    // Checkpoint before anything inspects file sizes, builds the save path list, or
    // transports bytes: this moves data out of the write-ahead log into the main database
    // file, which changes which files are non-empty for hasCacheableContent below and for
    // the S3 sync further down. buildCachePaths (paths.ts) never includes the
    // write-ahead log at all any more — neither transport does (see
    // DB_V2_TRANSPORTABLE_BASENAMES, packages/runtime/src/session/version.ts) — so ordering
    // this checkpoint first is what guarantees a healthy save's data is actually reachable
    // through opencode.db by the time either transport looks for it, rather than sitting
    // unmerged in a file neither one will ever pick up.
    const dbDir = path.dirname(storagePath)
    const dbPath = path.join(dbDir, DB_V2_MAIN_BASENAME)
    const walPath = path.join(dbDir, DB_V2_WAL_BASENAME)
    const checkpointOutcome = await checkpointDatabase({dbPath, walPath, logger})
    if (checkpointOutcome.status === 'failed') {
      logger.warning('Declining cache save: SQLite checkpoint did not complete', {
        reason: checkpointOutcome.reason,
      })
      await writeCheckpointDeclineSummary(checkpointOutcome.reason, logger)
      return {cachePersisted: false, storePersisted: false, outcome: 'checkpoint-declined'}
    }

    const cachePaths = buildCachePathsV2(storagePath, projectIdPath)
    logger.info('Saving cache', {saveKey, paths: cachePaths})

    const hasContent = await hasCacheableContent(storagePath, cachePaths)
    if (hasContent === false) {
      logger.info('No storage content to cache')
      return {cachePersisted: false, storePersisted: false, outcome: 'skipped-empty'}
    }

    await writeStorageVersion(storagePath)

    // `withhold` is for a caller that holds no coordination lease (the post hook): the session object is
    // shared by every run of the repo and the post hook has no restored ETag to condition the upload on, so
    // publishing without the lease can roll back a newer session a successor run already published.
    if (options.storeConfig?.enabled === true && options.objectStorePublish === 'withhold') {
      logger.info('Object store session publish withheld: this caller does not hold the lease')
    } else if (options.storeConfig?.enabled === true && options.objectStorePublish === 'withhold-read-failed') {
      logger.warning(
        'Object store session publish withheld: the object store could not be read at restore, so the session database this run holds may be older than the one in the store',
      )
    } else if (options.storeConfig?.enabled === true) {
      try {
        const adapter = options.storeAdapter ?? createS3Adapter(options.storeConfig, logger)
        const syncResult = await syncSessionsToStore(
          adapter,
          options.storeConfig,
          components.agentIdentity,
          components.repo,
          storagePath,
          logger,
          options.objectStoreBase,
        )
        logger.info('Object store session sync completed', syncResult)
        storePersisted = syncResult.uploaded > 0 && syncResult.failed === 0
        storePublishConflicted = syncResult.conflicted > 0
      } catch (error) {
        logger.warning('Object store session sync failed (non-fatal)', {
          error: toErrorMessage(error),
        })
      }
    }

    const cacheId = await cacheAdapter.saveCache(cachePaths, saveKey)
    // @actions/cache returns -1 for both write failures and reservation collisions. The
    // adapter exposes no reason, so report the save as unpersisted (cache-rejected) rather
    // than claiming success — see the CacheSaveOutcome doc comment for why this is one
    // outcome rather than two.
    if (cacheId === -1) {
      logger.warning('Cache save did not persist', {saveKey})
      return {cachePersisted: false, storePersisted, ...conflictField(), outcome: 'cache-rejected'}
    }

    logger.info('Cache saved', {saveKey})
    return {cachePersisted: true, storePersisted, ...conflictField(), outcome: 'persisted'}
  } catch (error) {
    if (error instanceof Error && error.message.includes('already exists')) {
      // Not a success: the key is identity-qualified (run, attempt, job), so an "already exists"
      // here means someone else holds the reservation for this invocation's key -- it says
      // nothing about whether THIS invocation's state landed under it. Reporting it as persisted
      // would suppress the post-hook retry and hide lost session state (the false success this
      // used to mask). Same outcome as the `-1` sentinel for the identical reservation collision.
      logger.warning("Cache key already exists; this invocation's state was not saved under it", {saveKey})
      return {cachePersisted: false, storePersisted, ...conflictField(), outcome: 'cache-rejected'}
    }

    logger.warning('Cache save failed', {
      error: toErrorMessage(error),
    })
    return {cachePersisted: false, storePersisted, ...conflictField(), outcome: 'cache-error'}
  }
}

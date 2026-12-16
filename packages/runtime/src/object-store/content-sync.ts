import type {Logger} from '../shared/logger.js'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import {DB_V2_MAIN_BASENAME, DB_V2_TRANSPORTABLE_BASENAMES} from '../session/version.js'
import {toErrorMessage} from '../shared/errors.js'
import {err} from '../shared/types.js'
import {buildObjectStoreKey} from './key-builder.js'
import {
  isPreconditionFailedError,
  type ContentType,
  type ObjectStoreAdapter,
  type ObjectStoreConfig,
  type UploadCondition,
} from './types.js'
import {validateDownloadPath} from './validation.js'

// The transportable subset is the main database file only. It excludes opencode.db-shm, a
// machine-local wal-index SQLite never syncs: uploading it is useless at best and can
// interfere with recovery on another runner. It also excludes opencode.db-wal: uploads
// here happen per-key and never delete, so a healthy save (which now checkpoints before
// transport) could overwrite a fresh opencode.db while an older opencode.db-wal object
// from a prior generation sat untouched at the same key -- see DB_V2_TRANSPORTABLE_BASENAMES
// in ../session/version.js for the full reasoning and the failure modes that motivated it.
// Download fetches the canonical database key only (syncSessionsFromStore below): a legacy sidecar
// object is deleted unread by the restore path (src/services/cache/restore.ts), and a second key
// that normalizes to the database's local path would swap its bytes under the canonical ETag.
//
// Sessions live under the `sessions-v2/` content type. Objects an older (V1) run left under `sessions/` are neither
// listed nor downloaded, and are not deleted.
const SESSIONS_CONTENT_TYPE: ContentType = 'sessions-v2'

function getSessionDbDirectory(sessionStoragePath: string): string {
  return path.dirname(sessionStoragePath)
}

function getSessionDbPath(sessionStoragePath: string, fileName: string): string {
  return path.join(getSessionDbDirectory(sessionStoragePath), fileName)
}

function buildSessionsPrefix(config: ObjectStoreConfig, identity: string, repo: string): string | null {
  const result = buildObjectStoreKey(config, identity, repo, SESSIONS_CONTENT_TYPE)
  return result.success ? result.data : null
}

async function listFilesRecursively(rootPath: string): Promise<string[]> {
  const entries = await fs.readdir(rootPath, {withFileTypes: true})
  const files = await Promise.all(
    entries.map(async entry => {
      const entryPath = path.join(rootPath, entry.name)
      if (entry.isDirectory()) {
        return listFilesRecursively(entryPath)
      }
      if (entry.isFile()) {
        return [entryPath]
      }
      return []
    }),
  )

  return files.flat().sort((left, right) => left.localeCompare(right))
}

function toArtifactKey(prefix: string, runId: string, relativePath: string): string {
  const normalizedRelativePath = relativePath.split(path.sep).join('/')
  return `${prefix}${runId}/${normalizedRelativePath}`
}

/**
 * The canonical session database the store held when this run read it: the object with that ETag, or none at all. The
 * upload of `opencode.db` is conditional on it, so a store that changed since cannot be overwritten.
 */
export type SessionStoreBase = {readonly kind: 'restored'; readonly etag: string} | {readonly kind: 'empty'}

interface SessionStoreRead {
  readonly objectStoreRead?: 'restored' | 'empty' | 'failed'
  readonly objectStoreEtag?: string | undefined
}

/**
 * Whether the restore left the run without a trustworthy view of the store: the read failed, or it restored a database
 * but reported no ETag, so there is no generation to condition the upload on. Either way the save must not publish
 * (S3 always reports an ETag, so the second case is a backend that cannot support the conditional write).
 */
export function isSessionStoreReadFailed(read: SessionStoreRead): boolean {
  return read.objectStoreRead === 'failed' || (read.objectStoreRead === 'restored' && !hasEtag(read.objectStoreEtag))
}

function hasEtag(etag: string | undefined): etag is string {
  return etag !== undefined && etag !== ''
}

/** The base a restore's result gives the save; none for an unreadable store, which the caller withholds (see `isSessionStoreReadFailed`). */
export function toSessionStoreBase(read: SessionStoreRead): SessionStoreBase | undefined {
  if (read.objectStoreRead === 'empty') return {kind: 'empty'}
  if (read.objectStoreRead === 'restored' && hasEtag(read.objectStoreEtag)) {
    return {kind: 'restored', etag: read.objectStoreEtag}
  }
  return undefined
}

function toUploadCondition(base: SessionStoreBase | undefined): UploadCondition | undefined {
  if (base === undefined) return undefined
  return base.kind === 'restored' ? {ifMatch: base.etag} : {ifNoneMatch: '*'}
}

/**
 * Uploads the session database. With a `base`, the canonical database upload is conditional on it and a precondition
 * failure counts as `conflicted` (one warning, the stored object untouched), not `failed`. Without one the upload is
 * unconditional.
 */
export async function syncSessionsToStore(
  adapter: ObjectStoreAdapter,
  config: ObjectStoreConfig,
  identity: string,
  repo: string,
  sessionStoragePath: string,
  logger: Logger,
  base?: SessionStoreBase,
): Promise<{uploaded: number; failed: number; conflicted: number}> {
  const prefix = buildSessionsPrefix(config, identity, repo)
  if (prefix == null) {
    logger.warning('Failed to build object store sessions prefix for upload', {identity, repo})
    return {uploaded: 0, failed: 0, conflicted: 0}
  }

  let uploaded = 0
  let failed = 0
  let conflicted = 0

  for (const fileName of DB_V2_TRANSPORTABLE_BASENAMES) {
    const localPath = getSessionDbPath(sessionStoragePath, fileName)
    try {
      await fs.access(localPath)
    } catch {
      continue
    }

    const condition = fileName === DB_V2_MAIN_BASENAME ? toUploadCondition(base) : undefined
    const result = await adapter.upload(`${prefix}${fileName}`, localPath, condition)
    if (result.success) {
      uploaded++
      continue
    }

    if (condition !== undefined && isPreconditionFailedError(result.error)) {
      conflicted++
      logger.warning(
        'Skipped the object store session publish: the stored session database changed since this run restored it',
        {key: `${prefix}${fileName}`, condition},
      )
      continue
    }

    failed++
    logger.warning('Failed to upload session database file to object store', {
      key: `${prefix}${fileName}`,
      localPath,
      error: toErrorMessage(result.error),
    })
  }

  return {uploaded, failed, conflicted}
}

/**
 * What a restore from the store found. `mainDbRestored` and `mainDbFailed` speak only about the canonical session
 * database key (`<prefix>opencode.db`), the one local path OpenCode opens: a sidecar or a nested copy that downloads or
 * fails changes `downloaded` and `failed`, never these two. Neither is set for a listing that succeeded without that key.
 * `mainDbFailed` is set when the listing errored, or the canonical key was rejected or failed to download.
 */
export interface SessionsFromStoreResult {
  readonly downloaded: number
  readonly failed: number
  readonly mainDbRestored: boolean
  readonly mainDbFailed: boolean
  /** The ETag of the canonical database as downloaded, for the upload's condition; absent unless `mainDbRestored` and the store reported one. */
  readonly mainDbEtag?: string
}

export async function syncSessionsFromStore(
  adapter: ObjectStoreAdapter,
  config: ObjectStoreConfig,
  identity: string,
  repo: string,
  sessionStoragePath: string,
  logger: Logger,
): Promise<SessionsFromStoreResult> {
  const prefix = buildSessionsPrefix(config, identity, repo)
  if (prefix == null) {
    logger.warning('Failed to build object store sessions prefix for download', {identity, repo})
    return {downloaded: 0, failed: 0, mainDbRestored: false, mainDbFailed: false}
  }

  // A listing cut short could be missing the canonical key, so it must fail rather than read as empty.
  const listedKeys = await adapter.list(prefix, {requireComplete: true})
  if (listedKeys.success === false) {
    logger.warning('Failed to list object store session files', {
      prefix,
      error: toErrorMessage(listedKeys.error),
    })
    return {downloaded: 0, failed: 1, mainDbRestored: false, mainDbFailed: true}
  }

  if (listedKeys.data.length === 0) {
    return {downloaded: 0, failed: 0, mainDbRestored: false, mainDbFailed: false}
  }

  const dbDirectory = getSessionDbDirectory(sessionStoragePath)
  let downloaded = 0
  let failed = 0
  let mainDbRestored = false
  let mainDbFailed = false
  let mainDbEtag: string | undefined
  const canonicalMainDbKey = `${prefix}${DB_V2_MAIN_BASENAME}`
  let skipped = 0

  for (const key of listedKeys.data) {
    // Only the canonical database is fetched, by its exact key. Any other key that normalizes to the same local file
    // (`./opencode.db`, `x/../opencode.db`, a case alias on a case-insensitive disk) would replace the bytes under the
    // canonical key's ETag, which the upload is conditional on. The sidecars restore deletes unread are not fetched either.
    if (key !== canonicalMainDbKey) {
      skipped++
      continue
    }

    const relativePath = key.startsWith(prefix) ? key.slice(prefix.length) : key
    const localPathResult = validateDownloadPath(dbDirectory, relativePath)

    if (localPathResult.success === false) {
      failed++
      if (key === canonicalMainDbKey) mainDbFailed = true
      logger.warning('Rejected object store session key during download', {
        key,
        error: toErrorMessage(localPathResult.error),
      })
      continue
    }

    // A throw while setting up or downloading one key is that key's failure, not the whole listing's: only the canonical
    // key's failure may mark the main database failed.
    const downloadResult = await fs
      .mkdir(path.dirname(localPathResult.data), {recursive: true})
      .then(async () => adapter.download(key, localPathResult.data))
      .catch((error: unknown) => err(error instanceof Error ? error : new Error(toErrorMessage(error))))
    if (downloadResult.success) {
      downloaded++
      if (key === canonicalMainDbKey) {
        mainDbRestored = true
        mainDbEtag = downloadResult.data?.etag
      }
      continue
    }

    failed++
    if (key === canonicalMainDbKey) mainDbFailed = true
    logger.warning('Failed to download session database file from object store', {
      key,
      localPath: localPathResult.data,
      error: toErrorMessage(downloadResult.error),
    })
  }

  if (skipped > 0) {
    logger.warning('Skipped object store session keys other than the canonical database', {prefix, skipped})
  }

  return {downloaded, failed, mainDbRestored, mainDbFailed, ...(mainDbEtag === undefined ? {} : {mainDbEtag})}
}

export async function syncArtifactsToStore(
  adapter: ObjectStoreAdapter,
  config: ObjectStoreConfig,
  identity: string,
  repo: string,
  runId: string,
  logPath: string,
  logger: Logger,
): Promise<{uploaded: number; failed: number}> {
  try {
    await fs.access(logPath)
  } catch {
    return {uploaded: 0, failed: 0}
  }
  // A symlinked log directory (planted by a sandboxed agent) would upload whatever it points at.
  const logStats = await fs.lstat(logPath).catch(() => null)
  if (logStats === null || logStats.isSymbolicLink() || !logStats.isDirectory()) {
    logger.warning('Artifact log path is not a plain directory; skipping upload', {logPath})
    return {uploaded: 0, failed: 0}
  }

  let uploaded = 0
  let failed = 0
  const files = await listFilesRecursively(logPath)
  const prefixResult = buildObjectStoreKey(config, identity, repo, 'artifacts')

  if (prefixResult.success === false) {
    logger.warning('Failed to build object store artifact prefix for upload', {
      runId,
      error: toErrorMessage(prefixResult.error),
    })
    return {uploaded: 0, failed: 0}
  }

  for (const filePath of files) {
    const relativePath = path.relative(logPath, filePath)
    const key = toArtifactKey(prefixResult.data, runId, relativePath)

    const uploadResult = await adapter.upload(key, filePath)
    if (uploadResult.success) {
      uploaded++
      continue
    }

    failed++
    logger.warning('Failed to upload artifact file to object store', {
      key,
      filePath,
      error: toErrorMessage(uploadResult.error),
    })
  }

  return {uploaded, failed}
}

export async function syncMetadataToStore(
  adapter: ObjectStoreAdapter,
  config: ObjectStoreConfig,
  identity: string,
  repo: string,
  runId: string,
  metadata: unknown,
  logger: Logger,
): Promise<{success: boolean}> {
  const keyResult = buildObjectStoreKey(config, identity, repo, 'metadata', `${runId}.json`)
  if (keyResult.success === false) {
    logger.warning('Failed to build object store metadata key for upload', {
      runId,
      error: toErrorMessage(keyResult.error),
    })
    return {success: false}
  }

  // Create a private temp directory (mode 0700 on POSIX) before writing metadata
  // to avoid CWE-377/378: files placed directly in os.tmpdir() are world-readable
  // by default and the path is predictable, enabling information disclosure and
  // race conditions with other users on shared runners.
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fro-bot-metadata-'))
  const tempFilePath = path.join(tempDir, `${runId}.json`)

  try {
    await fs.writeFile(tempFilePath, JSON.stringify(metadata, null, 2), 'utf8')
    const uploadResult = await adapter.upload(keyResult.data, tempFilePath)
    if (uploadResult.success === false) {
      logger.warning('Failed to upload run metadata to object store', {
        key: keyResult.data,
        runId,
        error: toErrorMessage(uploadResult.error),
      })
      return {success: false}
    }

    return {success: true}
  } catch (error) {
    logger.warning('Failed to upload run metadata to object store', {
      key: keyResult.data,
      runId,
      error: toErrorMessage(error),
    })
    return {success: false}
  } finally {
    await fs.rm(tempDir, {recursive: true, force: true})
  }
}

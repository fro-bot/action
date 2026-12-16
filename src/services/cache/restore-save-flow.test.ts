import type {ObjectStoreAdapter, ObjectStoreConfig} from '@fro-bot/runtime'
import type {Logger} from '../../shared/logger.js'
import type {CacheKeyComponents} from './cache-key.js'
import {Buffer} from 'node:buffer'
import * as fs from 'node:fs/promises'
import {createRequire} from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
import * as core from '@actions/core'
import {createObjectStoreOperationError, isSessionStoreReadFailed, toSessionStoreBase} from '@fro-bot/runtime'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {createRecordingTracer} from '../../shared/lifecycle-tracer.testing.js'
import {err, ok} from '../../shared/types.js'
import {restoreCache, saveCache, type CacheAdapter, type RestoreCacheOptions, type SaveCacheOptions} from './index.js'

// The checkpoint decline path writes a job summary via core.summary. None of these tests
// depend on real @actions/core behavior otherwise (logging uses the local test logger
// stub, and object-store calls use the in-memory adapter below), so mocking it here is safe.
vi.mock('@actions/core', () => ({
  summary: {
    addHeading: vi.fn().mockReturnThis(),
    addRaw: vi.fn().mockReturnThis(),
    write: vi.fn().mockResolvedValue(undefined),
  },
}))

const testComponents: CacheKeyComponents = {
  agentIdentity: 'github',
  repo: 'owner/repo',
  ref: 'main',
  os: 'Linux',
}

const testStoreConfig: ObjectStoreConfig = {
  enabled: true,
  bucket: 'test-bucket',
  region: 'us-east-1',
  prefix: 'fro-bot-state',
}

// `getCacheVersion` is not in @actions/cache's exports map, so load it from the resolved package directory
// (paths.test.ts loads it the same way).
function loadGetCacheVersion(): (paths: string[]) => string {
  const cacheUtilsPath = path.join(
    path.dirname(fileURLToPath(import.meta.resolve('@actions/cache'))),
    'internal/cacheUtils.js',
  )
  const cacheUtils = createRequire(import.meta.url)(cacheUtilsPath) as {getCacheVersion: (paths: string[]) => string}
  return cacheUtils.getCacheVersion
}

function createTestLogger(): Logger {
  return {
    debug: () => {},
    info: () => {},
    warning: () => {},
    error: () => {},
  }
}

function createMockCacheAdapter(restoreResult: string | undefined): {
  adapter: CacheAdapter
  restoreCache: ReturnType<typeof vi.fn<CacheAdapter['restoreCache']>>
  saveCache: ReturnType<typeof vi.fn<CacheAdapter['saveCache']>>
} {
  const restoreCache = vi.fn<CacheAdapter['restoreCache']>(async () => restoreResult)
  const saveCache = vi.fn<CacheAdapter['saveCache']>(async () => 1)

  return {
    adapter: {
      restoreCache,
      saveCache,
    },
    restoreCache,
    saveCache,
  }
}

function createInMemoryStoreAdapter(options?: {
  readonly initialObjects?: ReadonlyMap<string, Buffer>
  readonly uploadError?: Error
  readonly listError?: Error
  readonly downloadError?: Error
  /** Downloads of these keys fail; every other key downloads normally. */
  readonly failDownloadKeys?: ReadonlySet<string>
  /** A listing that had to be cut short: `list` fails when the caller requires a complete one, as the S3 adapter does. */
  readonly incompleteList?: boolean
  /** A backend that reports no ETag on download. */
  readonly omitEtag?: boolean
}): {
  adapter: ObjectStoreAdapter
  objects: Map<string, Buffer>
  /** Another writer replaces the object: new contents, new ETag. */
  overwrite: (key: string, contents: Buffer) => void
  upload: ReturnType<typeof vi.fn<ObjectStoreAdapter['upload']>>
  download: ReturnType<typeof vi.fn<ObjectStoreAdapter['download']>>
  list: ReturnType<typeof vi.fn<ObjectStoreAdapter['list']>>
} {
  const objects = new Map(options?.initialObjects ?? [])
  // Every write mints a new ETag, as S3 does for a changed object.
  const etags = new Map<string, string>()
  let writes = 0
  const put = (key: string, contents: Buffer): void => {
    objects.set(key, contents)
    etags.set(key, `"etag-${++writes}"`)
  }
  for (const [key, contents] of objects) put(key, contents)

  const upload = vi.fn<ObjectStoreAdapter['upload']>(async (key, localPath, condition) => {
    if (options?.uploadError != null) {
      return err(options.uploadError)
    }

    // The S3 rule: `If-None-Match: *` needs the key absent, `If-Match` needs the stored ETag to be the given one.
    const unmet =
      (condition?.ifNoneMatch === '*' && objects.has(key)) ||
      (condition?.ifMatch !== undefined && etags.get(key) !== condition.ifMatch)
    if (unmet) {
      return err(
        createObjectStoreOperationError('precondition failed', {errorCode: 'PreconditionFailed', httpStatusCode: 412}),
      )
    }

    put(key, await fs.readFile(localPath))
    return ok(undefined)
  })

  const download = vi.fn<ObjectStoreAdapter['download']>(async (key, localPath) => {
    if (options?.downloadError != null) {
      return err(options.downloadError)
    }

    if (options?.failDownloadKeys?.has(key) === true) {
      return err(new Error(`Download failed for key: ${key}`))
    }

    const contents = objects.get(key)
    if (contents == null) {
      return err(new Error(`Missing object for key: ${key}`))
    }

    await fs.mkdir(path.dirname(localPath), {recursive: true})
    await fs.writeFile(localPath, contents)
    return ok(options?.omitEtag === true ? undefined : {etag: etags.get(key)})
  })

  const list = vi.fn<ObjectStoreAdapter['list']>(async (prefix, listOptions) => {
    if (options?.listError != null) {
      return err(options.listError)
    }

    if (options?.incompleteList === true && listOptions?.requireComplete === true) {
      return err(new Error('Object store list failed: the listing was incomplete'))
    }

    const keys = [...objects.keys()]
      .filter(key => key.startsWith(prefix))
      .sort((left, right) => left.localeCompare(right))

    return ok(keys)
  })

  return {
    adapter: {
      upload,
      download,
      list,
    },
    objects,
    overwrite: put,
    upload,
    download,
    list,
  }
}

describe('restore/save object-store integration flow', () => {
  let tempDir: string
  let storagePath: string
  let authPath: string
  let dbPath: string
  let sessionFilePath: string

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-save-flow-'))
    storagePath = path.join(tempDir, 'workspace', 'storage')
    authPath = path.join(tempDir, 'auth.json')
    dbPath = path.join(path.dirname(storagePath), 'opencode.db')
    sessionFilePath = path.join(storagePath, 'session.json')
  })

  afterEach(async () => {
    await fs.rm(tempDir, {recursive: true, force: true})
  })

  it('handles first run with cache miss and empty object store', async () => {
    const cache = createMockCacheAdapter(undefined)
    const store = createInMemoryStoreAdapter()
    const restoreOptions: RestoreCacheOptions = {
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #given a cache miss and an empty object store

    // #when restoring cache
    const restoreResult = await restoreCache(restoreOptions)

    // #then restore returns a miss with no source
    expect(restoreResult).toMatchObject({
      hit: false,
      source: null,
    })

    // #when OpenCode creates session state locally
    await fs.mkdir(storagePath, {recursive: true})
    await fs.writeFile(sessionFilePath, '{"session":"created"}', 'utf8')
    await fs.writeFile(dbPath, 'first-run-db', 'utf8')

    const saveOptions: SaveCacheOptions = {
      components: testComponents,
      runId: 101,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #when saving cache
    const saveResult = await saveCache(saveOptions)

    // #then object store and cache both receive the save
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true, outcome: 'persisted'})
    expect(store.objects.get('fro-bot-state/github/owner/repo/sessions-v2/opencode.db')?.toString('utf8')).toBe(
      'first-run-db',
    )
    expect(cache.saveCache).toHaveBeenCalledWith([storagePath, dbPath], expect.any(String))
  })

  it('restores from object store on second run after cache miss', async () => {
    const cache = createMockCacheAdapter(undefined)
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([
        ['fro-bot-state/github/owner/repo/sessions-v2/opencode.db', Buffer.from('second-run-db')],
      ]),
    })

    const restoreOptions: RestoreCacheOptions = {
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #given a cache miss and an object store populated with a session database

    // #when restoring cache
    const restoreResult = await restoreCache(restoreOptions)

    // #then the session is restored from object storage
    expect(restoreResult).toMatchObject({
      hit: true,
      source: 'storage',
    })
    expect(await fs.readFile(dbPath, 'utf8')).toBe('second-run-db')
    expect((await fs.stat(storagePath)).isDirectory()).toBe(true)
  })

  it('prefers fresh object-store restore over stale cache and still uploads on save', async () => {
    const cache = createMockCacheAdapter('restored-cache-key')
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([
        ['fro-bot-state/github/owner/repo/sessions-v2/opencode.db', Buffer.from('fresh-store-db')],
      ]),
    })

    await fs.mkdir(storagePath, {recursive: true})
    await fs.writeFile(sessionFilePath, '{"session":"cached"}', 'utf8')
    await fs.writeFile(dbPath, 'cache-hit-db', 'utf8')

    const restoreOptions: RestoreCacheOptions = {
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #given a stale cache hit and a fresher object store

    // #when restoring cache
    const restoreResult = await restoreCache(restoreOptions)

    // #then object storage is authoritative and the cache is not consulted for restore
    expect(restoreResult).toMatchObject({
      hit: true,
      source: 'storage',
    })
    expect(cache.restoreCache).not.toHaveBeenCalled()
    expect(await fs.readFile(dbPath, 'utf8')).toBe('fresh-store-db')

    const saveOptions: SaveCacheOptions = {
      components: testComponents,
      runId: 303,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #when saving cache after the object-store restore
    const saveResult = await saveCache(saveOptions)

    // #then both object store and cache receive the authoritative session database
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true, outcome: 'persisted'})
    expect(store.objects.get('fro-bot-state/github/owner/repo/sessions-v2/opencode.db')?.toString('utf8')).toBe(
      'fresh-store-db',
    )
    expect(cache.saveCache).toHaveBeenCalledWith([storagePath, dbPath], expect.any(String))
  })

  it('rejects malicious object-store keys during restore', async () => {
    const cache = createMockCacheAdapter(undefined)
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([['fro-bot-state/github/owner/repo/sessions-v2/../escape.db', Buffer.from('escape')]]),
    })

    const restoreOptions: RestoreCacheOptions = {
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    const escapedPath = path.join(tempDir, 'escape.db')

    // #given a malicious object-store key attempting path traversal

    // #when restoring cache
    const restoreResult = await restoreCache(restoreOptions)

    // #then the malicious key is rejected and no file is written outside the session directory
    expect(restoreResult).toMatchObject({
      hit: false,
      source: null,
    })
    await expect(fs.access(escapedPath)).rejects.toThrow()
  })

  it('keeps cache save non-fatal when object-store upload fails', async () => {
    const cache = createMockCacheAdapter(undefined)
    const store = createInMemoryStoreAdapter({uploadError: new Error('upload failed')})

    await fs.mkdir(storagePath, {recursive: true})
    await fs.writeFile(sessionFilePath, '{"session":"created"}', 'utf8')
    await fs.writeFile(dbPath, 'upload-failure-db', 'utf8')

    const saveOptions: SaveCacheOptions = {
      components: testComponents,
      runId: 505,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #given object-store upload always fails during save

    // #when saving cache
    const saveResult = await saveCache(saveOptions)

    // #then cache save still succeeds
    expect(saveResult).toMatchObject({cachePersisted: true, outcome: 'persisted'})
    expect(cache.saveCache).toHaveBeenCalledWith([storagePath, dbPath], expect.any(String))
  })

  it('excludes both opencode.db-wal and opencode.db-shm from the object store even when both exist locally', async () => {
    const cache = createMockCacheAdapter(undefined)
    const store = createInMemoryStoreAdapter()

    await fs.mkdir(storagePath, {recursive: true})
    await fs.writeFile(sessionFilePath, '{"session":"created"}', 'utf8')

    // A real hot-WAL database, deliberately left open rather than cleanly closed —
    // mirrors server.close() sending proc.kill() without awaiting a checkpoint. saveCache
    // now checkpoints before building the upload set, so this must be real SQLite for
    // that checkpoint to succeed rather than decline the save. The connection stays open
    // through the assertions below, so the checkpoint truncates the write-ahead log to
    // zero bytes but does not unlink it — proving exclusion is by design (never selected
    // for transport), not merely because the file happened to be absent.
    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('CREATE TABLE sessions(id INTEGER PRIMARY KEY, data TEXT)')
    db.exec("INSERT INTO sessions (data) VALUES ('session-1')")
    // A page-aligned, zero-filled placeholder — NOT arbitrary text. A wrong-sized -shm
    // file causes node:sqlite to segfault (SIGBUS via mmap past EOF) the instant a
    // database next to it is opened, verified on both Node 24 and Bun. This exact size
    // is what a real SQLite-managed -shm looks like, so it exercises exclusion without
    // crashing the checkpoint this save now performs.
    await fs.writeFile(`${dbPath}-shm`, Buffer.alloc(32768))

    const saveOptions: SaveCacheOptions = {
      components: testComponents,
      runId: 606,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #given a hot-WAL db, its (now-truncated-but-still-present) write-ahead log, and a
    // shm sidecar all present locally

    // #when saving cache
    const saveResult = await saveCache(saveOptions)

    // #then the object store receives only the main db — neither sidecar ever crosses the
    // boundary — and the cache adapter agrees
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true, outcome: 'persisted'})
    expect(store.objects.has('fro-bot-state/github/owner/repo/sessions-v2/opencode.db')).toBe(true)
    expect(store.objects.has('fro-bot-state/github/owner/repo/sessions-v2/opencode.db-wal')).toBe(false)
    expect(store.objects.has('fro-bot-state/github/owner/repo/sessions-v2/opencode.db-shm')).toBe(false)
    expect(cache.saveCache).toHaveBeenCalledWith([storagePath, dbPath], expect.any(String))

    db.close()
  })

  it('deletes a stale opencode.db-shm restored from the object store before returning a hit', async () => {
    const cache = createMockCacheAdapter(undefined)
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([
        ['fro-bot-state/github/owner/repo/sessions-v2/opencode.db', Buffer.from('object-store-db')],
        // A shm object uploaded before this fix shipped; download must remain tolerant of it.
        ['fro-bot-state/github/owner/repo/sessions-v2/opencode.db-shm', Buffer.from('stale-machine-local-shm')],
      ]),
    })

    const restoreOptions: RestoreCacheOptions = {
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #given an object store still holding a pre-fix shm object alongside the main db

    // #when restoring cache
    const restoreResult = await restoreCache(restoreOptions)

    // #then the restore is a hit, the db is present, and the stale local shm copy is deleted
    expect(restoreResult).toMatchObject({hit: true, source: 'storage'})
    expect(await fs.readFile(dbPath, 'utf8')).toBe('object-store-db')
    await expect(fs.access(`${dbPath}-shm`)).rejects.toThrow()
  })

  it('declines the save when the checkpoint cannot complete, and surfaces the reason in the log and job summary', async () => {
    const cache = createMockCacheAdapter(undefined)
    const store = createInMemoryStoreAdapter()

    await fs.mkdir(storagePath, {recursive: true})
    await fs.writeFile(sessionFilePath, '{"session":"created"}', 'utf8')

    // A database held under an exclusive lock by an in-progress transaction on another
    // connection — the harness's only signal that a writer is still alive, since
    // serverHandle.shutdown() cannot observe the child process's exit.
    const holder = new DatabaseSync(dbPath)
    holder.exec('PRAGMA journal_mode=WAL')
    holder.exec('CREATE TABLE sessions(id INTEGER PRIMARY KEY, data TEXT)')
    holder.exec("INSERT INTO sessions (data) VALUES ('session-1')")
    holder.exec('PRAGMA locking_mode=EXCLUSIVE')
    holder.exec('BEGIN IMMEDIATE')
    holder.exec("INSERT INTO sessions (data) VALUES ('in-flight')")

    const warningSpy = vi.fn<Logger['warning']>()
    const logger: Logger = {...createTestLogger(), warning: warningSpy}

    const saveOptions: SaveCacheOptions = {
      components: testComponents,
      runId: 707,
      logger,
      storagePath,
      authPath,
      cacheAdapter: cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #given a database the checkpoint cannot merge because another connection holds it locked

    // #when saving cache
    const saveResult = await saveCache(saveOptions)

    // #then the save is declined, the reason is logged, the cache adapter is never invoked,
    // the object store is never uploaded to either -- a declined save must leave the
    // bucket exactly as it was, so a subsequent successful save is what overwrites it
    // rather than this run shipping a half-checkpointed database -- and the decline is
    // surfaced via the job summary
    expect(saveResult).toMatchObject({cachePersisted: false, storePersisted: false, outcome: 'checkpoint-declined'})
    expect(cache.saveCache).not.toHaveBeenCalled()
    expect(store.upload).not.toHaveBeenCalled()
    expect(store.objects.size).toBe(0)
    expect(warningSpy).toHaveBeenCalledWith(
      'Declining cache save: SQLite checkpoint did not complete',
      expect.objectContaining({reason: expect.any(String) as unknown as string}),
    )
    expect(core.summary.addHeading).toHaveBeenCalledWith('Fro Bot Agent Run — Cache Save Declined', 2)
    expect(core.summary.write).toHaveBeenCalled()

    // #and the body is HTML: a Reason paragraph with a <strong> label and the note as a blockquote,
    // each on its own line with no blank line (which would hand the rest to the Markdown parser)
    const declineBody = String(vi.mocked(core.summary).addRaw.mock.calls[0]![0])
    expect(declineBody).toMatch(
      /^<p>The session cache was not saved at this point because the SQLite write-ahead log could not be checkpointed\.<\/p>\n<p><strong>Reason:<\/strong> [^<>]+<\/p>\n<blockquote>A retry from the post-action hook may still save the cache later in this run\. Only if that retry also fails does the next run risk restoring an older session\.<\/blockquote>\n$/,
    )
    expect(declineBody).not.toContain('**')
    expect(declineBody).not.toContain('\n\n')

    holder.exec('COMMIT')
    holder.close()
  })

  it('never downloads the write-ahead log, and none survives, when the canonical object-store download throws (regression: deletion previously lived inside the try it could never reach)', async () => {
    // #given an object-store restore where the canonical opencode.db download throws
    // (content-sync.ts's real throw site, fs.mkdir/download per key, under ENOSPC/EACCES) while
    // opencode.db-wal is listed after it. Only the canonical key is ever fetched, so the wal is
    // never downloaded; the throw sends the run to the Actions cache.
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([
        ['fro-bot-state/github/owner/repo/sessions-v2/opencode.db', Buffer.from('object-store-db')],
        ['fro-bot-state/github/owner/repo/sessions-v2/opencode.db-wal', Buffer.from('stale-generation-wal')],
      ]),
    })
    store.download.mockImplementation(async (key, localPath) => {
      if (key.endsWith('/opencode.db')) {
        throw new Error('ENOSPC: no space left on device, mkdir')
      }
      await fs.mkdir(path.dirname(localPath), {recursive: true})
      await fs.writeFile(localPath, store.objects.get(key) ?? Buffer.alloc(0))
      return ok(undefined)
    })

    // The Actions cache is what the object-store throw falls through to. Its own
    // restoreCache writes a fresh opencode.db, simulating a real @actions/cache extract --
    // the shape that would silently pair with a leftover object-store wal if the deletion
    // above never ran.
    const actionsCacheRestore = vi.fn<CacheAdapter['restoreCache']>(async () => {
      await fs.mkdir(storagePath, {recursive: true})
      await fs.writeFile(dbPath, 'actions-cache-db', 'utf8')
      return 'actions-cache-key'
    })

    const restoreOptions: RestoreCacheOptions = {
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: {restoreCache: actionsCacheRestore, saveCache: async () => 1},
      storeConfig: testStoreConfig,
      storeAdapter: store.adapter,
    }

    // #when restoring cache
    const restoreResult = await restoreCache(restoreOptions)

    // #then the object-store throw is treated as a miss and the Actions cache wins, but --
    // the property this test exists to pin -- the write-ahead log downloaded moments
    // earlier from the object store does not survive to be paired with it
    expect(store.download.mock.calls.map(([key]) => key)).toEqual([
      'fro-bot-state/github/owner/repo/sessions-v2/opencode.db',
    ])
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', key: 'actions-cache-key'})
    expect(actionsCacheRestore).toHaveBeenCalledTimes(1)
    await expect(fs.readFile(dbPath, 'utf8')).resolves.toBe('actions-cache-db')
    await expect(fs.access(`${dbPath}-wal`)).rejects.toThrow()
  })
})

// Answers a restore call only when its restore key is in `hits`, and records every call so a test can pin
// the tier order. A missing mapping is a miss.
function createTieredCacheAdapter(hits: Readonly<Record<string, string>> = {}) {
  const restoreCache = vi.fn<CacheAdapter['restoreCache']>(async (_paths, _primaryKey, restoreKeys) => {
    for (const restoreKey of restoreKeys) {
      const hit = hits[restoreKey]
      if (hit !== undefined) return hit
    }
    return undefined
  })
  const saveCache = vi.fn<CacheAdapter['saveCache']>(async () => 1)
  return {adapter: {restoreCache, saveCache} satisfies CacheAdapter, restoreCache, saveCache}
}

function restoredRestoreKeys(restoreCache: ReturnType<typeof createTieredCacheAdapter>['restoreCache']): string[][] {
  return restoreCache.mock.calls.map(([, , restoreKeys]) => restoreKeys)
}

describe('restore/save flow: V2 tiers only', () => {
  const v1ObjectKey = 'fro-bot-state/github/owner/repo/sessions/opencode.db'
  const v2ObjectKey = 'fro-bot-state/github/owner/repo/sessions-v2/opencode.db'
  const v2BranchKey = 'opencode-v2-storage-github-owner-repo-main-'
  const v1BranchKey = 'opencode-storage-github-owner-repo-main-'
  const v2RepoKey = 'opencode-v2-storage-github-owner-repo-'
  const v1RepoKey = 'opencode-storage-github-owner-repo-'

  let tempDir: string
  let storagePath: string
  let authPath: string
  let dbPath: string

  beforeEach(async () => {
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '1')
    vi.stubEnv('GITHUB_JOB', '')
    vi.stubEnv('INPUT_MATRIX-CONTEXT', '')
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-save-generations-'))
    storagePath = path.join(tempDir, 'workspace', 'storage')
    authPath = path.join(tempDir, 'auth.json')
    dbPath = path.join(path.dirname(storagePath), 'opencode.db')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(tempDir, {recursive: true, force: true})
  })

  function restoreOptions(cache: CacheAdapter, store?: ObjectStoreAdapter): RestoreCacheOptions {
    return {
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: cache,
      ...(store === undefined ? {} : {storeConfig: testStoreConfig, storeAdapter: store}),
    }
  }

  describe('object-store tier', () => {
    it('restores S3 V2 and never consults the cache or the V1 prefix, even when a V1 object exists', async () => {
      // #given both a V1 and a V2 object in the bucket and a cache that would also hit
      const cache = createTieredCacheAdapter({[v2BranchKey]: 'v2-branch-hit'})
      const store = createInMemoryStoreAdapter({
        initialObjects: new Map([
          [v1ObjectKey, Buffer.from('v1-db')],
          [v2ObjectKey, Buffer.from('v2-db')],
        ]),
      })

      // #when a run restores
      const result = await restoreCache(restoreOptions(cache.adapter, store.adapter))

      // #then the V2 object wins, the V1 prefix is never listed, and the cache is not consulted
      expect(result).toMatchObject({hit: true, source: 'storage'})
      await expect(fs.readFile(dbPath, 'utf8')).resolves.toBe('v2-db')
      expect(store.list.mock.calls.map(([prefix]) => prefix)).toEqual(['fro-bot-state/github/owner/repo/sessions-v2/'])
      expect(cache.restoreCache).not.toHaveBeenCalled()
    })

    it('starts fresh when the bucket holds only a V1 object', async () => {
      // #given only a V1 object in the bucket and an empty cache
      const cache = createTieredCacheAdapter()
      const store = createInMemoryStoreAdapter({initialObjects: new Map([[v1ObjectKey, Buffer.from('v1-db')]])})

      // #when a V2 run restores
      const result = await restoreCache(restoreOptions(cache.adapter, store.adapter))

      // #then nothing is restored: the V1 prefix is never listed or downloaded, and no database lands on disk
      expect(result).toMatchObject({hit: false, source: null})
      expect(store.list.mock.calls.map(([prefix]) => prefix)).toEqual(['fro-bot-state/github/owner/repo/sessions-v2/'])
      expect(store.download).not.toHaveBeenCalled()
      await expect(fs.access(dbPath)).rejects.toThrow()
    })

    it('starts fresh when the V2 listing fails and a V1 object exists', async () => {
      // #given a V2 listing that errors and a V1 object that exists
      const cache = createTieredCacheAdapter()
      const store = createInMemoryStoreAdapter({initialObjects: new Map([[v1ObjectKey, Buffer.from('v1-db')]])})
      store.list.mockImplementationOnce(async () => err(new Error('listing denied')))

      // #when a run restores
      const result = await restoreCache(restoreOptions(cache.adapter, store.adapter))

      // #then the V1 object is not a fallback
      expect(result).toMatchObject({hit: false, source: null})
      expect(store.download).not.toHaveBeenCalled()
      await expect(fs.access(dbPath)).rejects.toThrow()
    })

    it('falls through to the cache tiers when the V2 object is absent', async () => {
      // #given an empty bucket and a cache hit on the V2 branch tier
      const cache = createTieredCacheAdapter({[v2BranchKey]: 'opencode-v2-storage-github-owner-repo-main-Linux-1-1'})
      const store = createInMemoryStoreAdapter()
      await fs.mkdir(storagePath, {recursive: true})

      // #when a run restores
      const result = await restoreCache(restoreOptions(cache.adapter, store.adapter))

      // #then the V2 prefix was tried once and the cache supplied the hit
      expect(result).toMatchObject({hit: true, source: 'cache'})
      expect(store.list).toHaveBeenCalledTimes(1)
      expect(restoredRestoreKeys(cache.restoreCache)).toEqual([[v2BranchKey]])
    })
  })

  describe('Actions cache tiers', () => {
    const tierCases = [
      {
        name: 'V2 branch',
        hits: {[v2BranchKey]: 'v2-branch-entry', [v2RepoKey]: 'v2-repo-entry'},
        expectedKey: 'v2-branch-entry',
        expectedCalls: [[v2BranchKey]],
      },
      {
        name: 'V2 repo (branch tier missed)',
        hits: {[v2RepoKey]: 'v2-repo-entry'},
        expectedKey: 'v2-repo-entry',
        expectedCalls: [[v2BranchKey], [v2RepoKey]],
      },
    ] as const

    it.each(tierCases)('stops at the $name tier and tries tiers in order up to it', async tier => {
      // #given a V2 run with no object store and a cache that hits from this tier down
      const cache = createTieredCacheAdapter(tier.hits)
      await fs.mkdir(storagePath, {recursive: true})

      // #when restoring
      const result = await restoreCache(restoreOptions(cache.adapter))

      // #then the tiers were tried in order, stopping at the first hit
      expect(result).toMatchObject({hit: true, source: 'cache', key: tier.expectedKey})
      expect(restoredRestoreKeys(cache.restoreCache)).toEqual(tier.expectedCalls)
    })

    it('starts fresh when the cache holds only V1 entries', async () => {
      // #given a cache holding a V1 branch entry and a V1 repo entry, and nothing under the V2 prefix
      const cache = createTieredCacheAdapter({[v1BranchKey]: 'v1-branch-entry', [v1RepoKey]: 'v1-repo-entry'})

      // #when a V2 run restores
      const result = await restoreCache(restoreOptions(cache.adapter))

      // #then neither V1 prefix is asked for, so nothing is restored and storage is prepared fresh
      expect(result).toMatchObject({hit: false, source: null})
      expect(restoredRestoreKeys(cache.restoreCache)).toEqual([[v2BranchKey], [v2RepoKey]])
      expect((await fs.stat(storagePath)).isDirectory()).toBe(true)
    })

    it('reports a miss after trying both V2 tiers', async () => {
      // #given an empty cache
      const cache = createTieredCacheAdapter()

      // #when a run restores
      const result = await restoreCache(restoreOptions(cache.adapter))

      // #then both tiers were tried in order and the restore is a miss with a prepared storage directory
      expect(result).toMatchObject({hit: false, source: null})
      expect(restoredRestoreKeys(cache.restoreCache)).toEqual([[v2BranchKey], [v2RepoKey]])
      expect((await fs.stat(storagePath)).isDirectory()).toBe(true)
    })

    it('asks each tier with the V2 primary key and the path list a save writes', async () => {
      // #given an empty cache and a project id path
      const cache = createTieredCacheAdapter()
      const projectIdPath = path.join(tempDir, '.git', 'opencode')
      await fs.mkdir(storagePath, {recursive: true})

      // #when a run restores
      await restoreCache({...restoreOptions(cache.adapter), projectIdPath})

      // #then every tier uses the V2 primary key and the pinned path list
      const primaryKeys = cache.restoreCache.mock.calls.map(([, primaryKey]) => primaryKey)
      expect(primaryKeys).toEqual([
        'opencode-v2-storage-github-owner-repo-main-Linux',
        'opencode-v2-storage-github-owner-repo-main-Linux',
      ])
      for (const [paths] of cache.restoreCache.mock.calls) {
        expect(paths).toEqual([storagePath, projectIdPath, dbPath])
      }

      // #and the entry version a restore asks for equals the one a save of that path list writes
      const getCacheVersion = loadGetCacheVersion()
      for (const [paths] of cache.restoreCache.mock.calls) {
        expect(getCacheVersion(paths)).toBe(getCacheVersion([storagePath, projectIdPath, dbPath]))
      }
    })
  })

  describe('saves', () => {
    it('writes V2 keys only, with no version state needed: sessions-v2 in the bucket and opencode-v2-storage in the cache', async () => {
      // #given a V2 run with a database to persist
      const cache = createTieredCacheAdapter()
      const store = createInMemoryStoreAdapter()
      await fs.mkdir(storagePath, {recursive: true})
      await fs.writeFile(dbPath, 'v2-run-db', 'utf8')

      // #when saving
      const result = await saveCache({
        components: testComponents,
        runId: 707,
        logger: createTestLogger(),
        storagePath,
        authPath,
        cacheAdapter: cache.adapter,
        storeConfig: testStoreConfig,
        storeAdapter: store.adapter,
      })

      // #then both backends persisted, and nothing was written under a V1 name
      expect(result).toMatchObject({cachePersisted: true, storePersisted: true, outcome: 'persisted'})
      expect([...store.objects.keys()]).toEqual([v2ObjectKey])
      expect(cache.saveCache).toHaveBeenCalledTimes(1)
      expect(cache.saveCache).toHaveBeenCalledWith(
        [storagePath, dbPath],
        'opencode-v2-storage-github-owner-repo-main-Linux-707-1',
      )
      await expect(fs.readFile(path.join(storagePath, '.version'), 'utf8')).resolves.toBe('1')
    })

    it('does not touch an existing V1 object or V1 cache entry when a V2 run saves', async () => {
      // #given a bucket that holds a V1 session
      const cache = createTieredCacheAdapter()
      const store = createInMemoryStoreAdapter({initialObjects: new Map([[v1ObjectKey, Buffer.from('v1-db')]])})
      await fs.mkdir(storagePath, {recursive: true})
      await fs.writeFile(dbPath, 'v2-run-db', 'utf8')

      // #when a run saves
      await saveCache({
        components: testComponents,
        runId: 808,
        logger: createTestLogger(),
        storagePath,
        authPath,
        cacheAdapter: cache.adapter,
        storeConfig: testStoreConfig,
        storeAdapter: store.adapter,
      })

      // #then the V1 object is intact and the V2 object sits beside it
      expect(store.objects.get(v1ObjectKey)?.toString('utf8')).toBe('v1-db')
      expect(store.objects.get(v2ObjectKey)?.toString('utf8')).toBe('v2-run-db')
      expect(store.upload.mock.calls.map(([key]) => key)).toEqual([v2ObjectKey])
    })

    it('does not treat a cacheId of -1 as a persisted V2 cache save', async () => {
      // #given a V2 run whose cache write reports the -1 sentinel
      const cache = createTieredCacheAdapter()
      cache.saveCache.mockResolvedValue(-1)
      await fs.mkdir(storagePath, {recursive: true})
      await fs.writeFile(dbPath, 'v2-run-db', 'utf8')

      // #when saving
      const result = await saveCache({
        components: testComponents,
        runId: 909,
        logger: createTestLogger(),
        storagePath,
        authPath,
        cacheAdapter: cache.adapter,
      })

      // #then the save is reported as rejected, not persisted
      expect(result).toMatchObject({cachePersisted: false, outcome: 'cache-rejected'})
    })
  })

  describe('round trip', () => {
    it("restores a V2 run's saved session on the next V2 run", async () => {
      // #given a first V2 run that saved to an empty bucket
      const cache = createTieredCacheAdapter()
      const store = createInMemoryStoreAdapter()
      await fs.mkdir(storagePath, {recursive: true})
      await fs.writeFile(dbPath, 'first-v2-run', 'utf8')
      await saveCache({
        components: testComponents,
        runId: 1,
        logger: createTestLogger(),
        storagePath,
        authPath,
        cacheAdapter: cache.adapter,
        storeConfig: testStoreConfig,
        storeAdapter: store.adapter,
      })
      await fs.rm(dbPath)

      // #when the next V2 run restores
      const result = await restoreCache(restoreOptions(cache.adapter, store.adapter))

      // #then it gets the V2 session back from the V2 object
      expect(result).toMatchObject({hit: true, source: 'storage'})
      await expect(fs.readFile(dbPath, 'utf8')).resolves.toBe('first-v2-run')
    })
  })
})

describe('restore tiers in the lifecycle trace', () => {
  const v2BranchKey = 'opencode-v2-storage-github-owner-repo-main-'
  const v1ObjectKey = 'fro-bot-state/github/owner/repo/sessions/opencode.db'
  let tempDir: string
  let storagePath: string
  let authPath: string

  beforeEach(async () => {
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '1')
    vi.stubEnv('GITHUB_JOB', '')
    vi.stubEnv('INPUT_MATRIX-CONTEXT', '')
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-tracing-'))
    storagePath = path.join(tempDir, 'workspace', 'storage')
    authPath = path.join(tempDir, 'auth.json')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(tempDir, {recursive: true, force: true})
  })

  const tiersOf = (
    exported: readonly {name: string; attributes: Readonly<Record<string, unknown>>}[],
  ): [string, string, string][] =>
    exported
      .filter(span => span.name === 'cache restore tier')
      .map(span => [
        String(span.attributes['fro_bot.cache.tier']),
        String(span.attributes['fro_bot.outcome']),
        String(span.attributes['fro_bot.reason']),
      ])

  async function restoreTraced(options: {
    readonly cache: CacheAdapter
    readonly store?: ObjectStoreAdapter
    readonly skipCache?: boolean
  }) {
    const {tracer, exported} = createRecordingTracer()
    const phase = tracer.startSpan('cache restore')
    const result = await restoreCache({
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: options.cache,
      ...(options.store === undefined ? {} : {storeConfig: testStoreConfig, storeAdapter: options.store}),
      ...(options.skipCache === true ? {skipCache: true} : {}),
      traceSpan: phase,
    })
    phase.end()
    tracer.root.end()
    await tracer.flush()
    return {
      tiers: tiersOf(exported),
      parents: exported.filter(span => span.name === 'cache restore tier').map(span => span.parentSpanId),
      result,
    }
  }

  it('reports miss, hit for S3 V2 and an Actions cache hit, each a child of the restore span', async () => {
    // #given an empty bucket and an Actions cache that hits
    const cache = createTieredCacheAdapter({[v2BranchKey]: 'opencode-v2-storage-github-owner-repo-main-Linux-1-1'})
    await fs.mkdir(storagePath, {recursive: true})

    // #when
    const {tiers, parents, result} = await restoreTraced({
      cache: cache.adapter,
      store: createInMemoryStoreAdapter().adapter,
    })

    // #then
    expect(result).toMatchObject({hit: true, source: 'cache'})
    expect(tiers).toEqual([
      ['s3-v2', 'succeeded', 'miss'],
      ['actions-cache', 'succeeded', 'hit'],
    ])
    expect(new Set(parents).size).toBe(1)
    expect(parents[0]).toBeDefined()
  })

  it('reports one tier for an S3 hit, and never consults the Actions cache', async () => {
    // #given a V2 object in the bucket
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([['fro-bot-state/github/owner/repo/sessions-v2/opencode.db', Buffer.from('v2-db')]]),
    })
    const cache = createTieredCacheAdapter()

    // #when
    const {tiers} = await restoreTraced({cache: cache.adapter, store: store.adapter})

    // #then
    expect(tiers).toEqual([['s3-v2', 'succeeded', 'hit']])
    expect(cache.restoreCache).not.toHaveBeenCalled()
  })

  it('reports an S3 V2 miss, then an Actions cache miss, when the bucket holds only a V1 object', async () => {
    // #given only a V1 object
    const store = createInMemoryStoreAdapter({initialObjects: new Map([[v1ObjectKey, Buffer.from('v1-db')]])})
    await fs.mkdir(storagePath, {recursive: true})

    // #when
    const {tiers} = await restoreTraced({cache: createTieredCacheAdapter().adapter, store: store.adapter})

    // #then the V1 object is not a tier
    expect(tiers).toEqual([
      ['s3-v2', 'succeeded', 'miss'],
      ['actions-cache', 'succeeded', 'miss'],
    ])
  })

  it('has no S3 spans when the object store is disabled', async () => {
    // #given no object store and a cache miss
    await fs.mkdir(storagePath, {recursive: true})

    // #when
    const {tiers} = await restoreTraced({cache: createTieredCacheAdapter().adapter})

    // #then only the Actions cache was a tier
    expect(tiers).toEqual([['actions-cache', 'succeeded', 'miss']])
  })

  it('reports a corrupted Actions cache entry as corrupted', async () => {
    // #given an entry that restores, but leaves no storage directory behind
    const cache = createTieredCacheAdapter({[v2BranchKey]: 'opencode-v2-storage-github-owner-repo-main-Linux-1-1'})

    // #when
    const {tiers, result} = await restoreTraced({cache: cache.adapter})

    // #then
    expect(result).toMatchObject({hit: false, corrupted: true})
    expect(tiers).toEqual([['actions-cache', 'succeeded', 'corrupted']])
  })

  it('has no tier spans when the cache is skipped, and none when no span was given', async () => {
    // #given
    const skipped = await restoreTraced({cache: createTieredCacheAdapter().adapter, skipCache: true})
    const untraced = await restoreCache({
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: createTieredCacheAdapter().adapter,
    })

    // #then
    expect(skipped.tiers).toEqual([])
    expect(untraced).toMatchObject({hit: false})
  })
})

describe('a failed object-store read is not a confirmed-empty store', () => {
  const dbKey = 'fro-bot-state/github/owner/repo/sessions-v2/opencode.db'
  let tempDir: string
  let storagePath: string
  let authPath: string
  let dbPath: string

  beforeEach(async () => {
    vi.stubEnv('GITHUB_RUN_ATTEMPT', '1')
    vi.stubEnv('GITHUB_JOB', '')
    vi.stubEnv('INPUT_MATRIX-CONTEXT', '')
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'restore-read-failed-'))
    storagePath = path.join(tempDir, 'workspace', 'storage')
    authPath = path.join(tempDir, 'auth.json')
    dbPath = path.join(path.dirname(storagePath), 'opencode.db')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(tempDir, {recursive: true, force: true})
  })

  /** An Actions cache that holds an older generation and lays it down on restore. */
  function createOlderGenerationCache() {
    const cache = createMockCacheAdapter('opencode-v2-storage-github-owner-repo-main-Linux-1-1')
    cache.restoreCache.mockImplementation(async () => {
      await fs.mkdir(storagePath, {recursive: true})
      await fs.writeFile(dbPath, 'OLDER-generation-2', 'utf8')
      return 'opencode-v2-storage-github-owner-repo-main-Linux-1-1'
    })
    return cache
  }

  async function restoreThenSave(options: {
    readonly store: ReturnType<typeof createInMemoryStoreAdapter>
    readonly cache: ReturnType<typeof createMockCacheAdapter>
    /** Runs between the restore and the save: another run touching the store meanwhile. */
    readonly between?: () => Promise<void> | void
    /** Runs before the restore: state the restore finds on disk. */
    readonly before?: () => Promise<void> | void
  }) {
    const warning = vi.fn<Logger['warning']>()
    const logger: Logger = {...createTestLogger(), warning}
    await options.before?.()
    const restoreResult = await restoreCache({
      components: testComponents,
      logger,
      storagePath,
      authPath,
      cacheAdapter: options.cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: options.store.adapter,
    })
    await options.between?.()
    // The harness derives these from the restore result for a run that holds the lease (run.ts, cleanup.ts).
    const saveResult = await saveCache({
      components: testComponents,
      runId: 707,
      logger,
      storagePath,
      authPath,
      cacheAdapter: options.cache.adapter,
      storeConfig: testStoreConfig,
      storeAdapter: options.store.adapter,
      objectStorePublish: isSessionStoreReadFailed(restoreResult) ? 'withhold-read-failed' : 'publish',
      objectStoreBase: toSessionStoreBase(restoreResult),
    })
    return {restoreResult, saveResult, warning}
  }

  const newerObjects = () => new Map([[dbKey, Buffer.from('NEWER-generation-5')]])

  it('withholds the S3 publish after a list failure, keeps the newer object, and warns', async () => {
    // #given a newer generation in S3, an unreadable listing, and an older one in the Actions cache
    const store = createInMemoryStoreAdapter({initialObjects: newerObjects(), listError: new Error('SlowDown')})
    const cache = createOlderGenerationCache()

    // #when the run restores and then saves
    const {restoreResult, saveResult, warning} = await restoreThenSave({store, cache})

    // #then the run proceeds on the cached database, but S3 is not written
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'failed'})
    expect(await fs.readFile(dbPath, 'utf8')).toBe('OLDER-generation-2')
    expect(store.upload).not.toHaveBeenCalled()
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('NEWER-generation-5')
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: false, outcome: 'persisted'})
    expect(cache.saveCache).toHaveBeenCalledTimes(1)
    const withheld = warning.mock.calls.filter(call =>
      String(call[0]).includes('Object store session publish withheld'),
    )
    expect(withheld).toHaveLength(1)
  })

  it('withholds the S3 publish after a main-database download failure', async () => {
    // #given a listing that succeeds and a download that fails
    const store = createInMemoryStoreAdapter({initialObjects: newerObjects(), downloadError: new Error('Throttled')})
    const cache = createOlderGenerationCache()

    // #when the run restores and then saves
    const {restoreResult, saveResult, warning} = await restoreThenSave({store, cache})

    // #then the newer object is untouched
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'failed'})
    expect(store.upload).not.toHaveBeenCalled()
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('NEWER-generation-5')
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: false})
    expect(
      warning.mock.calls.filter(call => String(call[0]).includes('Object store session publish withheld')),
    ).toHaveLength(1)
  })

  it('withholds the S3 publish when the canonical download fails but a nested copy downloads', async () => {
    // #given the canonical key holds the newer generation, a nested copy also exists, and only the canonical download fails
    const nestedKey = 'fro-bot-state/github/owner/repo/sessions-v2/archive/opencode.db'
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([
        [dbKey, Buffer.from('NEWER-generation-5')],
        [nestedKey, Buffer.from('nested-copy')],
      ]),
      failDownloadKeys: new Set([dbKey]),
    })
    const cache = createOlderGenerationCache()

    // #when the run restores and then saves
    const {restoreResult, saveResult} = await restoreThenSave({store, cache})

    // #then the nested copy does not count as the database, and the newer object is untouched
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'failed'})
    expect(await fs.readFile(dbPath, 'utf8')).toBe('OLDER-generation-2')
    expect(store.upload).not.toHaveBeenCalled()
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('NEWER-generation-5')
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: false})
  })

  it('still publishes when the listing holds only a sidecar whose download fails', async () => {
    // #given a listing with a stale write-ahead log and no main database, and that download fails
    const walKey = 'fro-bot-state/github/owner/repo/sessions-v2/opencode.db-wal'
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([[walKey, Buffer.from('stale-wal')]]),
      failDownloadKeys: new Set([walKey]),
    })
    const cache = createOlderGenerationCache()

    // #when the run restores and then saves
    const {restoreResult, saveResult} = await restoreThenSave({store, cache})

    // #then there is no main database in the store, so this is empty and the run seeds it
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'empty'})
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true})
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('OLDER-generation-2')
  })

  it('withholds the S3 publish when the listing is incomplete and omits the canonical key', async () => {
    // #given a listing cut short that shows only a sidecar, while the newer database sits past the cut
    const store = createInMemoryStoreAdapter({
      initialObjects: new Map([
        [dbKey, Buffer.from('NEWER-generation-5')],
        ['fro-bot-state/github/owner/repo/sessions-v2/opencode.db-wal', Buffer.from('wal')],
      ]),
      incompleteList: true,
    })
    const cache = createOlderGenerationCache()

    // #when the run restores and then saves
    const {restoreResult, saveResult} = await restoreThenSave({store, cache})

    // #then an incomplete listing is not an empty store
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'failed'})
    expect(store.upload).not.toHaveBeenCalled()
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('NEWER-generation-5')
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: false})
  })

  it('still publishes when a nested copy cannot be set up locally, since the canonical key is absent', async () => {
    // #given a complete listing with only a nested copy, and `archive` already exists locally as a file
    const nestedKey = 'fro-bot-state/github/owner/repo/sessions-v2/archive/opencode.db'
    const store = createInMemoryStoreAdapter({initialObjects: new Map([[nestedKey, Buffer.from('nested-copy')]])})
    await fs.mkdir(path.dirname(storagePath), {recursive: true})
    await fs.writeFile(path.join(path.dirname(storagePath), 'archive'), 'not a directory', 'utf8')
    const cache = createOlderGenerationCache()

    // #when the run restores and then saves
    const {restoreResult, saveResult} = await restoreThenSave({store, cache})

    // #then the throw is the nested key's own failure: the store is empty of the canonical database, so the run seeds it
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'empty'})
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true})
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('OLDER-generation-2')
  })

  it('still publishes after a confirmed-empty store, so a first run seeds S3', async () => {
    // #given an empty bucket and an Actions cache that holds a database
    const store = createInMemoryStoreAdapter()
    const cache = createOlderGenerationCache()

    // #when the run restores and then saves
    const {restoreResult, saveResult} = await restoreThenSave({store, cache})

    // #then the empty listing is a miss, not a failure
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'empty'})
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true})
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('OLDER-generation-2')
  })

  it('still publishes after a normal S3 restore', async () => {
    // #given a readable store holding the current generation
    const store = createInMemoryStoreAdapter({initialObjects: newerObjects()})
    const cache = createMockCacheAdapter(undefined)

    // #when the run restores and then saves
    const {restoreResult, saveResult} = await restoreThenSave({store, cache})

    // #then the restore is a storage hit and the save publishes
    expect(restoreResult).toMatchObject({hit: true, source: 'storage', objectStoreRead: 'restored'})
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true})
    expect(store.upload).toHaveBeenCalledTimes(1)
  })

  it('publishes over the restored generation with a conditional upload on its ETag', async () => {
    // #given a stored generation
    const store = createInMemoryStoreAdapter({initialObjects: newerObjects()})
    const cache = createMockCacheAdapter(undefined)

    // #when the run restores, writes a newer database, and saves
    const {restoreResult, saveResult} = await restoreThenSave({
      store,
      cache,
      between: async () => fs.writeFile(dbPath, 'THIS-run-generation-6', 'utf8'),
    })

    // #then the restore recorded the ETag, the upload was conditional on it, and the object is replaced
    expect(restoreResult.objectStoreEtag).toBeDefined()
    expect(store.upload).toHaveBeenCalledWith(dbKey, dbPath, {ifMatch: restoreResult.objectStoreEtag})
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true, outcome: 'persisted'})
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('THIS-run-generation-6')
  })

  it('skips the publish with one warning when the stored database changed after the restore, and still saves the cache', async () => {
    // #given a restored generation that another run replaces before this run saves
    const store = createInMemoryStoreAdapter({initialObjects: newerObjects()})
    const cache = createMockCacheAdapter(undefined)

    // #when the run saves
    const {saveResult, warning} = await restoreThenSave({
      store,
      cache,
      between: async () => {
        store.overwrite(dbKey, Buffer.from('OTHER-run-generation-9'))
        await fs.writeFile(dbPath, 'THIS-run-generation-6', 'utf8')
      },
    })

    // #then the other run's object is untouched, exactly one warning says why, and the Actions cache is still saved
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('OTHER-run-generation-9')
    expect(warning).toHaveBeenCalledTimes(1)
    expect(String(warning.mock.calls[0]?.[0])).toContain('stored session database changed')
    expect(saveResult).toMatchObject({
      cachePersisted: true,
      storePersisted: false,
      storePublishConflicted: true,
      outcome: 'persisted',
    })
    expect(cache.saveCache).toHaveBeenCalledTimes(1)
  })

  it('seeds an empty store with a create-only upload', async () => {
    // #given a store with no session database
    const store = createInMemoryStoreAdapter()
    const cache = createMockCacheAdapter(undefined)

    // #when the first run restores, creates a database, and saves
    const {restoreResult, saveResult} = await restoreThenSave({
      store,
      cache,
      between: async () => fs.writeFile(dbPath, 'FIRST-run-generation-1', 'utf8'),
    })

    // #then the store was seeded, and only if the key was still absent
    expect(restoreResult.objectStoreRead).toBe('empty')
    expect(store.upload).toHaveBeenCalledWith(dbKey, dbPath, {ifNoneMatch: '*'})
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: true})
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('FIRST-run-generation-1')
  })

  it('skips the seed when another run seeded the store first', async () => {
    // #given an empty store that another run seeds before this run saves
    const store = createInMemoryStoreAdapter()
    const cache = createMockCacheAdapter(undefined)

    // #when the run saves
    const {saveResult, warning} = await restoreThenSave({
      store,
      cache,
      between: async () => {
        store.overwrite(dbKey, Buffer.from('OTHER-run-seed'))
        await fs.writeFile(dbPath, 'THIS-run-generation-1', 'utf8')
      },
    })

    // #then the other run's seed stands, with one warning, and the cache is still saved
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('OTHER-run-seed')
    expect(warning).toHaveBeenCalledTimes(1)
    expect(saveResult).toMatchObject({storePersisted: false, storePublishConflicted: true, cachePersisted: true})
  })

  it('withholds the publish when the canonical download reports no ETag, though the object is replaced before cleanup', async () => {
    // #given a backend that restores the database but reports no ETag, so there is no generation to condition on
    const store = createInMemoryStoreAdapter({initialObjects: newerObjects(), omitEtag: true})
    const cache = createMockCacheAdapter(undefined)

    // #when another run replaces the object before this run saves
    const {restoreResult, saveResult} = await restoreThenSave({
      store,
      cache,
      between: async () => {
        store.overwrite(dbKey, Buffer.from('OTHER-run-generation-9'))
        await fs.writeFile(dbPath, 'THIS-run-generation-6', 'utf8')
      },
    })

    // #then the restore counts as an unreadable store: no object-store upload is attempted, the cache is saved
    expect(restoreResult).toMatchObject({hit: true, objectStoreRead: 'restored'})
    expect(isSessionStoreReadFailed(restoreResult)).toBe(true)
    expect(store.upload).not.toHaveBeenCalled()
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('OTHER-run-generation-9')
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: false, outcome: 'persisted'})
    expect(cache.saveCache).toHaveBeenCalledTimes(1)
  })

  it('keeps the restored ETag when the stored database fails validation and the Actions cache supplies the local one', async () => {
    // #given a stored database that downloads but is rejected (a storage version mismatch), and an Actions cache copy
    const store = createInMemoryStoreAdapter({initialObjects: newerObjects()})
    const cache = createOlderGenerationCache()

    // #when another run replaces the stored object before this run saves
    const {restoreResult, saveResult, warning} = await restoreThenSave({
      store,
      cache,
      before: async () => {
        await fs.mkdir(storagePath, {recursive: true})
        await fs.writeFile(path.join(storagePath, '.version'), '999', 'utf8')
      },
      between: async () => {
        store.overwrite(dbKey, Buffer.from('OTHER-run-generation-9'))
        await fs.writeFile(dbPath, 'THIS-run-generation-6', 'utf8')
      },
    })

    // #then the Actions cache supplied the database, the restored ETag still conditions the upload, and it loses
    expect(restoreResult).toMatchObject({hit: true, source: 'cache', objectStoreRead: 'restored'})
    expect(restoreResult.objectStoreEtag).toBeDefined()
    expect(store.upload).toHaveBeenCalledWith(dbKey, dbPath, {ifMatch: restoreResult.objectStoreEtag})
    expect(store.objects.get(dbKey)?.toString('utf8')).toBe('OTHER-run-generation-9')
    expect(
      warning.mock.calls.filter(([message]) => String(message).includes('stored session database changed')),
    ).toHaveLength(1)
    expect(saveResult).toMatchObject({cachePersisted: true, storePersisted: false, storePublishConflicted: true})
  })

  it('reports no object-store read when the object store is disabled', async () => {
    // #when
    const result = await restoreCache({
      components: testComponents,
      logger: createTestLogger(),
      storagePath,
      authPath,
      cacheAdapter: createMockCacheAdapter(undefined).adapter,
    })

    // #then
    expect(result.objectStoreRead).toBeUndefined()
  })
})

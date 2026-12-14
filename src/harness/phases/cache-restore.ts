import type {OpenCodeV2ServerHandle} from '@fro-bot/runtime'
import type {MetricsCollector} from '../../features/observability/index.js'
import type {RepoSkillsSource} from '../../services/setup/repo-skills.js'
import type {ActionTracingSource} from '../../services/setup/tracing.js'
import type {LifecycleSpan} from '../../shared/lifecycle-tracer.js'
import type {SecretRegistry} from '../../shared/secret-registry.js'
import type {CacheResult} from '../../shared/types.js'
import type {BootstrapPhaseResult} from './bootstrap.js'
import type {SandboxLifecycle} from './sandbox-lifecycle.js'
import * as path from 'node:path'
import process from 'node:process'
import * as core from '@actions/core'
import {DB_V2_MAIN_BASENAME} from '@fro-bot/runtime'
import {
  buildCacheKeyComponents,
  checkpointDatabase,
  cleanStorage,
  restoreCache,
  verifyDatabaseUsable,
} from '../../services/cache/index.js'
import {DB_MAIN_BASENAME, DB_WAL_BASENAME} from '../../services/cache/paths.js'
import {ensureProjectId} from '../../services/setup/project-id.js'
import {
  getGitHubRunAttempt,
  getGitHubRunId,
  getGitHubWorkspace,
  getOpenCodeAuthPath,
  getOpenCodeStoragePath,
} from '../../shared/env.js'
import {NOOP_SPAN, withSpan} from '../../shared/lifecycle-tracer.js'
import {createLogger} from '../../shared/logger.js'
import {normalizeWorkspacePath} from '../../shared/paths.js'
import {startActionOpenCodeV2} from './v2-server.js'

/**
 * What the execution loop receives: the restored cache facts and a server that is spawned, gated (plugins,
 * permissions, credentials) and past its V1 import. No prompt has been sent.
 */
export interface CacheRestorePhaseResult {
  readonly cacheResult: CacheResult
  readonly cacheStatus: 'corrupted' | 'hit' | 'miss'
  readonly serverHandle: OpenCodeV2ServerHandle
  /**
   * The `isolate-agent` lifecycle when the run is isolated. The caller releases it (stop, verify, take back) after the
   * server is shut down and before anything reads the sandbox's output. Absent for a normal run.
   */
  readonly sandbox?: SandboxLifecycle | null
}

/** What the run hands this phase for the lifecycle trace. */
export interface CacheRestoreTrace {
  /** The cache restore span: each restore tier, and the server start, are its children. */
  readonly span: LifecycleSpan
  /** The run's secret registry: the server password and the key proxy's placeholder are masked through it. */
  readonly registry: SecretRegistry
}

export async function runCacheRestore(
  bootstrap: BootstrapPhaseResult,
  metrics: MetricsCollector,
  repoSkills: RepoSkillsSource | null,
  /**
   * What the server's plugin is told about tracing: off, or on with the running relay's port and the run's identity. Decided
   * by `run.ts` (the one place that has the routed context and the relay) and required here so a start cannot skip it.
   */
  tracing: ActionTracingSource,
  trace?: CacheRestoreTrace,
): Promise<CacheRestorePhaseResult | null> {
  const cacheComponents = buildCacheKeyComponents()

  const cacheLogger = createLogger({phase: 'cache'})
  const workspacePath = getGitHubWorkspace()
  const projectIdPath = path.join(workspacePath, '.git', 'opencode')

  const storagePath = getOpenCodeStoragePath()

  let cacheResult = await restoreCache({
    components: cacheComponents,
    logger: cacheLogger,
    storagePath,
    authPath: getOpenCodeAuthPath(),
    projectIdPath,
    storeConfig: bootstrap.inputs.storeConfig,
    skipCache: bootstrap.inputs.skipCache,
    ...(trace === undefined ? {} : {traceSpan: trace.span}),
  })

  let cacheStatus: 'corrupted' | 'hit' | 'miss' = cacheResult.corrupted ? 'corrupted' : cacheResult.hit ? 'hit' : 'miss'
  metrics.setCacheStatus(cacheStatus)
  metrics.setCacheSource(cacheResult.source)
  bootstrap.logger.info('Cache restore completed', {cacheStatus, key: cacheResult.key})

  const projectIdResult = await ensureProjectId({workspacePath, logger: cacheLogger})
  if (projectIdResult.source === 'error') {
    cacheLogger.warning('Failed to generate project ID (continuing)', {error: projectIdResult.error})
  } else {
    cacheLogger.debug('Project ID ready', {projectId: projectIdResult.projectId, source: projectIdResult.source})
  }

  // Repair a restored database before the server ever opens it. Restore keys are
  // prefixes returning the most recent entry, and save keys are unique per run, so a run
  // that declines to save leaves a poisoned entry as the newest one for the next restore
  // to hit again. Checkpointing here — outside the bootstrap budget that only times
  // the server start — heals a stuck repository in place instead of discarding its history.
  // Only a 'hit' has a restored database to repair: a miss has nothing on disk yet, and a
  // 'corrupted' result already had its DB family deleted by cleanStorage.
  if (cacheStatus === 'hit') {
    const dbDir = path.dirname(storagePath)
    const dbPath = path.join(dbDir, DB_MAIN_BASENAME)

    // SQLite itself reports this file is not a usable database (e.g. "file is not a
    // database", "database disk image is malformed") — not a live writer and not a slow
    // truncation. Re-persisting it under a fresh key would trap the repository in the same
    // self-perpetuating loop this PR exists to break, reached through corruption instead of
    // a hot write-ahead log. Route it into the same clean-slate path restoreCache already
    // uses for corrupted or version-mismatched storage, and report the run as a corrupted
    // cache so the save that follows starts from a clean state instead of re-saving the
    // malformed database.
    const handleStructuralCorruption = async (reason: string): Promise<void> => {
      cacheLogger.warning('Restored database is structurally corrupt - cleaning storage before bootstrap', {
        reason,
      })
      await cleanStorage(storagePath)
      cacheStatus = 'corrupted'
      // Keep cacheResult in agreement with the downgraded cacheStatus: it is a public
      // field of CacheRestorePhaseResult, and a caller reading a stale {hit: true,
      // restoredPath} for storage that was just deleted would be a real, if currently
      // latent, bug. Mirrors the shape restoreCache itself returns for its own
      // corruption/version-mismatch paths (see restoreAfterCorruption in restore.ts).
      cacheResult = {
        ...cacheResult,
        hit: false,
        key: cacheResult.key,
        restoredPath: null,
        corrupted: true,
        source: null,
      }
      metrics.setCacheStatus(cacheStatus)
      metrics.setCacheSource(cacheResult.source)
    }

    const repairOutcome = await checkpointDatabase({
      dbPath,
      walPath: path.join(dbDir, DB_WAL_BASENAME),
      logger: cacheLogger,
    })
    if (repairOutcome.status === 'checkpointed') {
      cacheLogger.info('Repaired restored database: checkpointed write-ahead log before bootstrap')
    } else if (repairOutcome.status === 'failed') {
      if (repairOutcome.structural) {
        await handleStructuralCorruption(repairOutcome.reason)
      } else {
        // The usability probe below is deliberately not also run here. A database that is
        // locked or otherwise environmentally unavailable would fail the probe's own
        // schema read for the same reason it just failed the checkpoint attempt, so
        // re-probing would only spend another SQLite open for a second chance to
        // misclassify a transient fault as corruption — it cannot add information the
        // checkpoint attempt did not already have. A database that is both locked and
        // genuinely corrupt reaches bootstrap unprobed as a result; that is accepted as
        // the narrower, safer failure mode against the alternative of probing more often.
        cacheLogger.warning('Failed to repair restored database before bootstrap', {reason: repairOutcome.reason})
      }
    } else {
      // 'nothing-to-checkpoint' is the common healthy-run case: there was no write-ahead
      // log to merge, either because the database was cleanly closed or because there was
      // no database at all. Neither shape is visible to checkpointDatabase's WAL-driven
      // contract, so a structurally corrupt database with no hot WAL to betray it would
      // otherwise sail through untouched. This probe is the one place that catches it —
      // it is a no-op (reports usable) for a missing or empty database, matching
      // checkpointDatabase's own treatment of that case.
      const usability = await verifyDatabaseUsable(dbPath)
      if (usability.usable === false) {
        await handleStructuralCorruption(usability.reason)
      }
    }
  }

  // The caller owns the live server from here: the execution loop runs on it and cleanup shuts it down.
  return startV2Server(bootstrap, workspacePath, storagePath, cacheResult, cacheStatus, repoSkills, tracing, trace)
}

async function startV2Server(
  bootstrap: BootstrapPhaseResult,
  workspacePath: string,
  storagePath: string,
  cacheResult: CacheResult,
  cacheStatus: 'corrupted' | 'hit' | 'miss',
  repoSkills: RepoSkillsSource | null,
  tracing: ActionTracingSource,
  trace: CacheRestoreTrace | undefined,
): Promise<CacheRestorePhaseResult | null> {
  const serverLogger = createLogger({phase: 'server-bootstrap'})
  const {inputs, opencodeResult} = bootstrap
  const serverSpan = (trace?.span ?? NOOP_SPAN).startChild('server start')
  // Created by bootstrap, which is what lets the run release it (and read whether it was restored) even when this start
  // fails or throws.
  const sandbox = bootstrap.sandbox ?? null
  const started = await withSpan(
    serverSpan,
    async () =>
      startActionOpenCodeV2({
        binaryPath: opencodeResult.path,
        // Normalized to match what the harness's own session-scoped calls use: the gates and every later request address
        // the same location the spawn was given.
        workspacePath: normalizeWorkspacePath(workspacePath),
        authJson: inputs.authJson,
        opencodeConfig: inputs.opencodeConfig,
        systematicVersion: inputs.systematicVersion,
        model: inputs.model == null ? null : `${inputs.model.providerID}/${inputs.model.modelID}`,
        dbPath: path.join(path.dirname(storagePath), DB_V2_MAIN_BASENAME),
        authPath: getOpenCodeAuthPath(),
        env: process.env,
        // The disposition `runBootstrap` decided. It decides which caller MCP servers the config keeps: a withheld run is
        // driven by untrusted text.
        credential: bootstrap.credential,
        // Decided after routing (`runRepoSkills`): null unless the input is on and the trust predicate admitted this run.
        repoSkills,
        runId: getGitHubRunId(),
        runAttempt: getGitHubRunAttempt(),
        tracing,
        logger: serverLogger,
        // Through the registry when the run has one: the server password and the key proxy's placeholder exist only now, and the
        // lifecycle trace's scrubber learns them here.
        maskSecret: value => {
          if (trace === undefined) core.setSecret(value)
          else trace.registry.mask(value, 'server-credential')
        },
        sandbox,
        ...(trace === undefined ? {} : {traceSpan: serverSpan}),
      }),
    result => {
      if (result.success) return {outcome: 'succeeded'}
      // The start's own message (scrubbed and capped at export) is the error where it happened.
      serverSpan.recordException(new Error(result.error.message))
      return {outcome: 'failed', reason: `${result.error.stage}-failed`}
    },
  )

  if (!started.success) {
    core.setFailed(`OpenCode V2 start failed (${started.error.stage}): ${started.error.message}`)
    return null
  }
  return {cacheResult, cacheStatus, serverHandle: started.data, sandbox}
}

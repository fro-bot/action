import type {CoordinationConfig, Result, RunState} from '@fro-bot/runtime'
import type {Message} from 'discord.js'
import type {PermissionRequest} from '../approvals/coordinator.js'
import type {QuestionAskedRequest} from '../approvals/question-coordinator.js'
import type {QuestionRegistry} from '../approvals/question-registry.js'
import type {ApprovalRegistry} from '../approvals/registry.js'
import type {RequestGate} from '../approvals/request-gate.js'
import type {RepoBinding} from '../bindings/types.js'
import type {GatewayLogger} from '../discord/client.js'
import type {SinkThread} from '../discord/streaming.js'
import type {OperatorProviderFailureReason} from '../operator-contract/provider-failure-reason.js'
import type {OperatorFailureKind} from '../operator-contract/run-status.js'
import type {WorkspaceClient} from '../workspace-api/client.js'
import type {EnsureCloneFailure} from '../workspace-api/ensure-clone.js'
import type {
  CloneErrorCode,
  ReadyzResponse,
  UpdateFailed,
  UpdateRefused,
  UpdateResult,
  UpdateWorkspaceError,
  WorkspaceError,
} from '../workspace-api/types.js'
import type {ListBackupsFn, PreviewRecoveryFn, RecoverFn} from './checkout-recovery.js'
import type {ConcurrencyRegistry} from './concurrency.js'
import type {LaunchAdmission, LaunchWorkRequest, PostReplyFactory, ReplySink, StatusSink} from './launch-types.js'
import type {CheckoutPreparation, CheckoutProvenance} from './provenance.js'
import type {ChannelQueue} from './queue.js'
import type {RepoQuiescenceChecker} from './repo-quiescence.js'
import type {RunCoreErrorKind} from './run-core-shared.js'
import type {RunIndex} from './run-index.js'
import type {RunServer, RunServerStartFailure, RunServerStop} from './run-server.js'

import {
  acquireLock,
  createHeartbeatController,
  createOwnershipLedger,
  createRun,
  getRunKey,
  parseRunState,
  patchRunDetails,
  releaseLock,
  releaseLockIfHolder,
  selectOpenCodeGeneration,
  toErrorMessage,
  transitionRun,
} from '@fro-bot/runtime'
import {createPermissionCoordinator} from '../approvals/coordinator.js'
import {createDiscordApprovalOnPending} from '../approvals/discord-transport.js'
import {createQuestionCoordinator} from '../approvals/question-coordinator.js'
import {createRunGrants, scopeAlwaysToRun} from '../approvals/run-grants.js'
import {sendMessage} from '../discord/io.js'
import {setRunReaction} from '../discord/reactions.js'
import {buildRecoverEntryButton} from '../discord/recover-checkout-button.js'
import {createStatusController} from '../discord/status-message.js'
import {createDiscordStreamSink} from '../discord/streaming.js'
import {createThreadTitler} from '../discord/thread-title.js'
import {
  OPERATOR_LAUNCH_PROMPT_MAX_LENGTH,
  OPERATOR_LAUNCH_PROMPT_TOO_LONG,
  OPERATOR_PROMPT_DETAILS_KEY,
} from '../operator-contract/launch-prompt.js'
import {
  PROVIDER_FAILURE_REASON_DETAILS_KEY,
  toOperatorProviderFailureReason,
} from '../operator-contract/provider-failure-reason.js'
import {toOperatorFailureKind} from '../operator-contract/run-status.js'
import {canonicalWorkspaceTarget} from '../workspace-api/client.js'
import {abortRegistry} from './abort-registry.js'
import {settleAmbiguousRecovery, tryAutoRecoverDirtyCheckout} from './checkout-recovery.js'
import {markRunEnded, markRunLive, markRunQuarantined} from './live-run-registry.js'
import {releaseLockOrByOwnership} from './lock-release.js'
import {attachOpencodeV2} from './opencode-attach-v2.js'
import {createPostReplyFactoryV2} from './permission-reply-v2.js'
import {
  CLIENT_TIMEOUT_REPLY,
  formatPreparationFailedReply,
  formatPreparationRefusedReply,
  formatRecoveryBlockedReply,
  formatRollbackFailedReply,
  pickRecoveryNote,
  RECOVER_SUFFIX,
  withRecoveryNote,
} from './preparation-reply.js'
import {buildDiscordPrompt, EmptyPromptError} from './prompt.js'
import {
  formatProvenanceForPrompt,
  formatProvenanceLine,
  formatSubstitutedCheckoutLine,
  toCheckoutPreparation,
  toRemoteFreshnessFromUpdateReady,
} from './provenance.js'
import {createFormDirectoryV2, createQuestionEffectsV2} from './question-client-v2.js'
import {RunCoreError} from './run-core-shared.js'
import {runOpenCodeCoreV2} from './run-core-v2.js'
import {createRunServer, formatStartFailureReply, needsOperator} from './run-server.js'
import {toRuntimeLogger} from './runtime-logger.js'
import {TERMINAL_WRITE_RETRY, transitionRetryingStaleEtag} from './stale-etag-transition.js'
import {isRunOwnedByThisProcess} from './stranded-run-sweep.js'

// ---------------------------------------------------------------------------
// Public interfaces
// ---------------------------------------------------------------------------

/**
 * What a question transport needs to know about the run it announces for. `surface` tells a
 * transport whether the run was launched from Discord (its thread is where operators are) or from
 * the web; `replySink` is the run's sink, whose `'thread'` target is that Discord thread.
 */
export interface QuestionTransportContext {
  readonly runId: string
  readonly repo: string
  readonly surface: LaunchWorkRequest['surface']
  readonly replySink: ReplySink
}

/**
 * What an approval announcer needs to know about the run it announces for. The registry is the program-scoped one
 * the Discord transport registers in: the announcer attaches its settle renderer to the entries it holds.
 */
export interface ApprovalAnnounceContext {
  readonly approvalRegistry: ApprovalRegistry
  readonly runId: string
  readonly repo: string
}

export interface RunMentionDeps {
  readonly coordinationConfig: CoordinationConfig
  readonly identity: string
  /** Corroborates an expired repo lease before it is replaced; required, so no path takes over on time alone. */
  readonly checkRepoQuiescence: RepoQuiescenceChecker
  readonly concurrency: ConcurrencyRegistry
  /** Per-channel FIFO queue for pending tasks. */
  readonly queue: ChannelQueue<RunTask>
  readonly attachUrl: string
  readonly attachToken: string
  /** Wall-clock milliseconds before an in-progress run is timed out. */
  readonly runTimeoutMs: number
  /**
   * Milliseconds of inactivity (no text delta or tool completion) before a run is aborted.
   * Resets on every text delta, tool completion, and permission.replied event.
   * Pauses while waiting on a human approval.
   */
  readonly runInactivityTimeoutMs: number
  /**
   * Discord user ID of the bot. Used to strip leading mention tokens from
   * the message before building the agent prompt, so a bare `@bot` mention
   * does not silently dispatch a no-op run.
   */
  readonly botUserId: string
  /**
   * Optional canonical persona text (from `GatewayConfig.persona`).
   * Prepended to every Discord mention prompt before the Discord-mechanical guidance.
   * `null` → mechanical guidance only (fail-soft: omit persona rather than failing).
   */
  readonly persona: string | null
  readonly logger: GatewayLogger
  /** Program-scoped approval registry shared with the button handler and shutdown drain. */
  readonly approvalRegistry: ApprovalRegistry
  /**
   * Program-scoped question registry, sharing one request gate with `approvalRegistry`.
   * When absent, a run does not handle `question.*` events (an agent question then ends in the
   * inactivity timeout, as before questions were bridged). Production always supplies it.
   */
  readonly questionRegistry?: QuestionRegistry
  /**
   * The shared request gate's terminal-notification subscription. Each run subscribes once so a
   * human wait is released on every settlement path, including ones OpenCode never echoes.
   * Optional like `questionRegistry`; approvals fall back to their echo-driven release.
   */
  readonly requestGate?: Pick<RequestGate, 'onTerminal'>
  /**
   * Builds the per-run hook that announces a newly registered question to operator surfaces (the
   * web transport attaches its settle render and emits the SSE open frame). Called once per run
   * with the run's identity; the returned hook runs after the registry holds the question, for
   * Discord-launched and web-launched runs alike. Injected so the engine stays transport-neutral.
   * Absent: questions are still registered and answerable, just not announced.
   */
  readonly createQuestionOnRegistered?: (context: QuestionTransportContext) => (request: QuestionAskedRequest) => void
  /**
   * Builds the per-run hook that announces a newly registered approval on the run's operator stream (open frame
   * plus the settle renderer), the approval analog of `createQuestionOnRegistered`. Used only when the run raises
   * its approvals through the Discord transport: a launch that supplies its own `createApprovalOnPending` (web)
   * announces for itself. Runs after the registry holds the entry and before the Discord card is posted. Absent:
   * a Discord run's approvals still register and are decidable in Discord, just not visible to the dashboard.
   */
  readonly createApprovalOnRegistered?: (context: ApprovalAnnounceContext) => (request: PermissionRequest) => void
  /**
   * Gateway approval mode. Propagated from `GatewayConfig.approvalMode`.
   * Currently only `approval-required` is supported.
   * `autonomous-low-risk` is deferred (unsafe due to OpenCode last-match-wins evaluation).
   */
  readonly approvalMode: 'approval-required'
  /**
   * Working-state UX mode. Propagated from `GatewayConfig.statusMode`.
   * - `live-status` (default): posts a single editable status message that updates as the agent works.
   * - `typing-only`: suppresses the status message; only the typing indicator is shown.
   */
  readonly statusMode: 'live-status' | 'typing-only'
  /**
   * Optional shutdown predicate. When present and returns `true`, the outer-finally
   * handoff is suppressed: the channel slot is released immediately instead of
   * starting the next queued task. Matches the `messageCreate` guard in program.ts
   * that refuses new mentions during shutdown.
   *
   * When absent (e.g. in tests that don't exercise shutdown), the handoff always
   * proceeds as normal.
   */
  readonly isShuttingDown?: () => boolean
  /**
   * Server-owned run index for `runId → {repo, surface}` resolution.
   *
   * Populated at run creation so privileged routes (future SSE/launch) can
   * authorize a run by id without trusting client-supplied owner/repo.
   * Optional — when absent, registration is skipped (e.g. in tests that do
   * not exercise the index).
   */
  readonly runIndex?: RunIndex
  /**
   * Run-state observer for the SSE observation pipeline.
   *
   * Called best-effort after each successful run-state transition so the
   * observation manager can project and fan out the new state to subscribers.
   * Optional — when absent, observation is skipped (e.g. in tests that do
   * not exercise the SSE pipeline).
   *
   * Narrow interface: only `observe` is exposed here so run.ts cannot call
   * subscribe, shutdown, or abortSubscription on the manager.
   */
  readonly runObserver?: {readonly observe: (runState: RunState) => Promise<void>}
  /**
   * Ensure the workspace checkout exists for the given owner/repo.
   * Called after the concurrency gate acquires a slot, before readyz/execution.
   * Injected so tests can stub it without live GitHub/workspace calls.
   *
   * Returns ok(path) on success (fresh clone or repo-exists recovery).
   * Returns err(EnsureCloneFailure) on auth/clone/network failure.
   */
  readonly ensureClone: (owner: string, repo: string) => Promise<Result<string, EnsureCloneFailure>>
  /**
   * Bring the checkout up to date via `/update`, or report why it can't be. Called immediately
   * after `ensureClone`, still under the repo lock. Injected so tests can stub it without a live
   * workspace.
   *
   * `remainingBudgetMs` is the caller's own remaining budget — `client.update()` takes the lesser
   * of that and its own 100-second ceiling.
   *
   * The engine classifies the result: `no-checkout` triggers `ensureClone` then a retry; `ready`
   * becomes a `CheckoutProvenance` (`remote` from `toRemoteFreshnessFromUpdateReady`) persisted
   * with `EXECUTING`; `refused`/`checkout-substituted` fails the run through the same path
   * `classifyInspectResult`'s `checkout-substituted` used to; every other `refused`/`failed`
   * terminalizes to FAILED with a `CheckoutPreparation` (`toCheckoutPreparation`) and the matching
   * reply from `preparation-reply.ts`, before any OpenCode session is ever created.
   */
  readonly update: (
    owner: string,
    repo: string,
    options: {readonly remainingBudgetMs: number},
  ) => Promise<Result<UpdateResult, UpdateWorkspaceError>>
  /**
   * Read-only preview of a preserve-and-replace recovery of the shared checkout. Mints the
   * installation token itself, like `update`. Used only by automatic recovery of a `dirty` checkout
   * (`checkout-recovery.ts`), under the repo lock, after `checkRepoQuiescence` returns `clear`.
   */
  readonly previewRecovery: PreviewRecoveryFn
  /**
   * Preserve-and-replace the shared checkout (the previous one becomes a backup). Mints the token
   * itself and sends `runId`, which the workspace records in the backup's metadata. Same single
   * caller as `previewRecovery`.
   */
  readonly recover: RecoverFn
  /**
   * Lists the repo's preserved checkouts. After an ambiguous recovery outcome the run looks up its own
   * backup (matched by run id) so a reply can name it. Bounded by the workspace client's own timeout.
   */
  readonly listBackups: ListBackupsFn
  /**
   * Run budget, in milliseconds, an automatic recovery needs left before it may start: the preview,
   * recover and follow-up `update` ceilings of the configured workspace client
   * (`totalRecoveryCeilingMs`). With less than this left the run keeps today's refusal.
   */
  readonly recoveryBudgetMs: number
  /**
   * Workspace readiness check. Called after ensure-clone, before execution.
   * Injected so tests can stub it without a live workspace.
   *
   * Fail-closed: any error result or thrown exception → treat as not-ready.
   */
  readonly readyz: () => Promise<Result<ReadyzResponse, WorkspaceError>>
  /** Start the run's OpenCode server in the workspace; resolves once it is ready. Called under the repo lock. */
  readonly startOpencode: WorkspaceClient['startOpencode']
  /** Stop a run's server. A success confirms that no process of it is left; the repo lock is released only then. */
  readonly stopOpencode: WorkspaceClient['stopOpencode']
  /**
   * Aborted shortly before a gateway shutdown gives up on in-flight runs, so each one stops its server, says it was
   * interrupted and releases its lock.
   */
  readonly shutdownSignal?: AbortSignal
  /**
   * Operator push dispatcher — opt-in, present only when
   * `GatewayConfig.operatorPush` is configured. Broadcasts a push
   * notification to every active operator subscription on a pending
   * approval or a failed run. Optional chaining at every call site keeps
   * push fully inert (a no-op) when absent — push stays disabled-by-default.
   */
  readonly operatorPushDispatcher?: {
    readonly dispatchApprovalPending: (approvalId: string, runId: string) => Promise<void>
    /** Optional so fakes that only exercise the approval and run-failed nudges stay valid. */
    readonly dispatchQuestionPending?: (runId: string) => Promise<void>
    readonly dispatchRunFailed: (runId: string, failureLabel?: OperatorFailureKind) => Promise<void>
  }
}

/**
 * The task descriptor stored in the per-channel queue.
 *
 * Carries a `LaunchWorkRequest` (transport-neutral engine input) instead of a
 * raw Discord `Message`. The Discord adapter (`runMention`) constructs the
 * `LaunchWorkRequest` from the `Message` before enqueuing.
 *
 * `deps` is still carried so the inner execution primitive can access
 * coordination config, identity, concurrency, queue, and other deps.
 *
 * `runId` and `adoptionEtag` are set by `launchWork` during the admission block
 * (after `createRun` succeeds). `executeWorkOnHeldSlot` uses them to adopt the
 * already-created run (`PENDING → ACKNOWLEDGED`) instead of calling `createRun`.
 */
export interface RunTask {
  readonly request: LaunchWorkRequest
  readonly deps: RunMentionDeps
  /** Stable UUID for this run. Set by `launchWork` during admission. */
  readonly runId: string
  /**
   * The etag returned by `createRun` (the admission create-etag).
   * Used by `executeWorkOnHeldSlot` to adopt the run (`PENDING → ACKNOWLEDGED`).
   * After the ACK transition the etag is refreshed; subsequent transitions use
   * the latest etag, never this create-etag.
   */
  readonly adoptionEtag: string
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Format a millisecond duration as a human-readable string for user-facing
 * timeout messages. Produces accurate compound minute+second strings for
 * non-integral minutes; falls back to seconds for sub-minute values.
 *
 * Examples:
 *   45_000  → "45 seconds"
 *   60_000  → "1 minute"
 *   90_000  → "1 minute 30 seconds"
 *   600_000 → "10 minutes"
 */
export function formatTimeoutDuration(ms: number): string {
  const totalSeconds = Math.round(ms / 1000)
  const minutes = Math.floor(totalSeconds / 60)
  const remainingSeconds = totalSeconds % 60
  if (minutes >= 1) {
    const minutePart = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`
    if (remainingSeconds === 0) return minutePart
    return `${minutePart} ${remainingSeconds} ${remainingSeconds === 1 ? 'second' : 'seconds'}`
  }
  return `${totalSeconds} ${totalSeconds === 1 ? 'second' : 'seconds'}`
}

/**
 * `CloneErrorCode`s that are operator-side and will not resolve on their own:
 * the workspace-agent environment is broken (`git-not-available`), a local
 * filesystem/path problem (`permission-denied` — an `EACCES` creating the
 * workspace directory, NOT a GitHub access problem; `too-many-files`;
 * `path-escaped-workspace`), a resolution bug (`head-resolution-failed`), a
 * DETERMINISTIC post-clone ownership-handoff failure (`checkout-handoff-failed`
 * — the same staged tree fails the same way on every retry: a hardlink, a
 * filesystem-boundary crossing, an unsupported node type, or the handoff's own
 * deadline/entry cap; see `apps/workspace-agent/src/handoff.ts`), or the
 * gateway sent a malformed request (`invalid-owner`, `invalid-repo`,
 * `invalid-token-shape`, `malformed-body`, `body-too-large` — a gateway bug,
 * also operator-side).
 *
 * Deliberately EXCLUDES `clone-failed`: it is the workspace-agent's catch-all
 * for any `git clone` failure that isn't a timeout/ENOSPC/missing-git
 * (`apps/workspace-agent/src/clone.ts:429`). A missing or uninstalled
 * repository fails earlier, at GitHub App auth (see `classifyEnsureCloneFailure`
 * below) — `clone-failed` never sees that case. What's left is dominated by
 * transient causes (a connection reset, a proxy 502, a GitHub 5xx mid-clone),
 * with a rarer operator-side case (an existing destination that isn't a valid
 * git worktree, `clone.ts:452-496`) that code cannot distinguish from the
 * transient one. Staying in `unreachable` costs a wasted retry for the rare
 * case; moving to `workspace-unavailable` would send everyone hitting the
 * common transient case on a false "go check the repo" chase. Do not move
 * `clone-failed` back into this set without a way to tell the two apart.
 *
 * Also deliberately EXCLUDES `clone-timeout` and `too-many-files`: both stay
 * retryable (a `git clone` timeout or an EMFILE from git itself may not recur).
 * `checkout-handoff-failed` exists precisely so a DETERMINISTIC handoff failure
 * is never confused with either — do not fold it back into `clone-timeout` or
 * `too-many-files`.
 */
const PERMANENT_CLONE_ERROR_CODES: ReadonlySet<CloneErrorCode> = new Set<CloneErrorCode>([
  'invalid-owner',
  'invalid-repo',
  'invalid-token-shape',
  'malformed-body',
  'body-too-large',
  'git-not-available',
  'permission-denied',
  'too-many-files',
  'path-escaped-workspace',
  'head-resolution-failed',
  'checkout-handoff-failed',
])

/**
 * Map an `EnsureCloneFailure` to a `RunCoreErrorKind` honestly, instead of
 * collapsing every non-auth failure into `unreachable`.
 *
 * `auth-failure` splits on `reason` — positive evidence only, mirroring
 * `ensure-clone.ts`'s `classifyAuthFailure`: `'not-installed'` and
 * `'insufficient-permissions'` are set ONLY when `authForRepo` proved (via
 * `instanceof`) that the App isn't installed or lacks required permissions —
 * a PERMANENT condition until an operator fixes the installation, so it
 * belongs in `workspace-unavailable`. Everything else — `'timeout'`, the
 * unclassified `'auth-error'` remainder (a discovery network/5xx/rate-limit
 * failure, or a token-mint failure), or `reason` absent — has no positive
 * evidence of permanence and stays `auth` (bucketed with `unreachable`
 * below): a GitHub outage or a rate limit must not be told "an operator
 * needs to look at it".
 *
 * `workspace-failure`/`clone-error` codes in `PERMANENT_CLONE_ERROR_CODES`
 * become `workspace-unavailable` — operator-side failures that will not
 * resolve on their own, so the user-facing message must not invite a
 * pointless retry. `workspace-failure`/`response-mismatch` is also
 * `workspace-unavailable`: `client.ts` raises it when the path the workspace
 * agent reports doesn't exactly match the path the gateway expects, a
 * comparison that returns the same answer on every retry and that
 * `ensure-clone.ts` already logs at error level as a security signal —
 * telling the user to retry would be both futile and understate what may be
 * a tamper signal. `workspace-failure`/`clone-error`/`journal-in-progress` is also
 * `workspace-unavailable`, classified separately from `PERMANENT_CLONE_ERROR_CODES` below — see
 * the comment at that branch for why. Everything else (network/timeout/http/parse, and the
 * transient clone-error codes including `clone-failed`) stays `unreachable`,
 * matching prior behavior.
 */
function classifyEnsureCloneFailure(failure: EnsureCloneFailure): RunCoreErrorKind {
  if (failure.kind === 'auth-failure') {
    return failure.reason === 'not-installed' || failure.reason === 'insufficient-permissions'
      ? 'workspace-unavailable'
      : 'auth'
  }
  if (failure.kind === 'workspace-failure' && failure.workspaceKind === 'response-mismatch') {
    return 'workspace-unavailable'
  }
  if (
    failure.kind === 'workspace-failure' &&
    failure.workspaceKind === 'clone-error' &&
    PERMANENT_CLONE_ERROR_CODES.has(failure.code)
  ) {
    return 'workspace-unavailable'
  }
  // `journal-in-progress` is deliberately NOT folded into PERMANENT_CLONE_ERROR_CODES above: an
  // outstanding journal is not deterministic in the same sense as a hardlinked handoff failure —
  // it clears once a later `/update` or `/fro-bot recover-checkout` resolves it. But neither of
  // those exists yet, so today a plain retry hits the exact same refusal every time; until Unit 7
  // wires preparation's own `/update`-based reconciliation into the run path (which will replace
  // this whole mapping), 'workspace-unavailable' (no blind retry invited) is closer to the truth
  // than 'unreachable'.
  if (
    failure.kind === 'workspace-failure' &&
    failure.workspaceKind === 'clone-error' &&
    failure.code === 'journal-in-progress'
  ) {
    return 'workspace-unavailable'
  }
  // A 401 means the workspace control API rejected the gateway's own bearer
  // (WORKSPACE_OPENCODE_TOKEN) -- a stale-or-mismatched secret between the gateway and workspace
  // images (see the auth invariant in apps/workspace-agent/AGENTS.md), not a transient
  // reachability blip. Every other HTTP status stays 'unreachable', matching prior behavior.
  if (failure.kind === 'workspace-failure' && failure.workspaceKind === 'http-error' && failure.status === 401) {
    return 'workspace-unavailable'
  }
  return 'unreachable'
}

/**
 * Re-read the run-state's current phase.
 *
 * Used by the ACK/EXECUTING adoption-race graceful-loser path: when a
 * `transitionRun` call 412s, this determines whether the run lost the race to
 * an operator cancel (phase === 'CANCELLED') so the caller can skip
 * `failAdmittedRun` (whose stale etag would 412 too, logging a misleading
 * error) and exit cleanly instead. Returns `null` on any read/parse failure —
 * callers fall back to the pre-existing failure-path behavior in that case.
 */
async function readCurrentRunPhase(
  deps: RunMentionDeps,
  repo: string,
  runId: string,
): Promise<RunState['phase'] | null> {
  const {coordinationConfig, identity, logger} = deps
  try {
    const keyResult = getRunKey(coordinationConfig, identity, repo, runId)
    if (keyResult.success === false) {
      logger.warn({repo, runId, err: keyResult.error.message}, 'run: readCurrentRunPhase — could not build run key')
      return null
    }
    const getObject = coordinationConfig.storeAdapter?.getObject
    if (getObject == null) {
      logger.warn({repo, runId}, 'run: readCurrentRunPhase — store adapter does not support getObject')
      return null
    }
    const fetched = await getObject(keyResult.data)
    if (fetched.success === false) {
      logger.warn({repo, runId, err: fetched.error.message}, 'run: readCurrentRunPhase — getObject failed')
      return null
    }
    const parsed = parseRunState(fetched.data.data)
    if (parsed.success === false) {
      logger.warn({repo, runId, err: parsed.error.message}, 'run: readCurrentRunPhase — parseRunState failed')
      return null
    }
    return parsed.data.phase
  } catch (error) {
    logger.warn({repo, runId, err: toErrorMessage(error)}, 'run: readCurrentRunPhase threw — treating as not-CANCELLED')
    return null
  }
}

/**
 * Re-read the run-state's current phase AND etag together.
 *
 * Used by the ACKNOWLEDGED→EXECUTING transition (one read tells a lost cancel race
 * from a stale ETag) and by the CANCELLED→FAILED fallback path: when the CANCELLED
 * `transitionRun` call fails (commonly a 412 on a stale etag), the fallback
 * FAILED write must not reuse that same stale etag — it is guaranteed to
 * 412 again. This re-read gets a fresh etag for the fallback attempt, and
 * also lets the caller detect that a concurrent writer already
 * terminalized the run (in which case no fallback write should be
 * attempted at all — FAILED is not a valid transition from a terminal
 * phase). Returns `null` on any read/parse failure — callers should treat
 * that as fail-soft and skip the fallback write, leaving it to the
 * recovery sweep.
 */
async function readCurrentRunStateWithEtag(
  deps: RunMentionDeps,
  repo: string,
  runId: string,
): Promise<{readonly phase: RunState['phase']; readonly etag: string; readonly runId: string} | null> {
  const {coordinationConfig, identity, logger} = deps
  try {
    const keyResult = getRunKey(coordinationConfig, identity, repo, runId)
    if (keyResult.success === false) {
      logger.warn(
        {repo, runId, err: keyResult.error.message},
        'run: readCurrentRunStateWithEtag — could not build run key',
      )
      return null
    }
    const getObject = coordinationConfig.storeAdapter?.getObject
    if (getObject == null) {
      logger.warn({repo, runId}, 'run: readCurrentRunStateWithEtag — store adapter does not support getObject')
      return null
    }
    const fetched = await getObject(keyResult.data)
    if (fetched.success === false) {
      logger.warn({repo, runId, err: fetched.error.message}, 'run: readCurrentRunStateWithEtag — getObject failed')
      return null
    }
    const parsed = parseRunState(fetched.data.data)
    if (parsed.success === false) {
      logger.warn({repo, runId, err: parsed.error.message}, 'run: readCurrentRunStateWithEtag — parseRunState failed')
      return null
    }
    return {phase: parsed.data.phase, etag: fetched.data.etag, runId: parsed.data.run_id}
  } catch (error) {
    logger.warn({repo, runId, err: toErrorMessage(error)}, 'run: readCurrentRunStateWithEtag threw')
    return null
  }
}

// ---------------------------------------------------------------------------
// computeApprovalDeadlineMs
// ---------------------------------------------------------------------------

/**
 * Compute the per-approval deadline in ms from the **remaining** run budget.
 *
 * Pass `remainingBudgetMs` — the time left after setup, lock, and thread
 * creation — not the raw configured `runTimeoutMs`. This ensures the approval
 * deadline and the hard abort are aligned to the same budget origin.
 *
 * Returns `undefined` if `remainingBudgetMs` is too short to add a meaningful
 * deadline — specifically when there is less than 90 s of runway (we need at
 * least 30 s of clearance before the hard run timeout for the coordinator to
 * fire and the reply to POST).
 *
 * Otherwise the deadline is:
 *   - at least 60 s
 *   - at most half the remaining budget
 *   - capped at remainingBudgetMs − 30 s (fires before the hard abort)
 *   - capped at 13 min (Discord interaction-token guard)
 */
export function computeApprovalDeadlineMs(remainingBudgetMs: number): number | undefined {
  // Need at least 90 s to have a 60 s deadline + 30 s clearance.
  if (remainingBudgetMs <= 90_000) return undefined
  return Math.min(Math.max(60_000, Math.floor(remainingBudgetMs / 2)), remainingBudgetMs - 30_000, 13 * 60_000)
}

// DiscordAdapterBridge was removed — thread creation now lives in the adapter via threadFactory

/**
 * Classify an in-flight execution failure to the internal failure-kind string
 * persisted on the FAILED run-state (`details.failureKind`).
 *
 * Returns the internal `RunCoreErrorKind` verbatim when `execError` is a
 * `RunCoreError` (e.g. `'timeout'`, `'inactivity-timeout'`, `'unreachable'`) —
 * the operator-contract projection (`toOperatorFailureKind`) owns mapping
 * these internal kinds to the closed operator enum.
 *
 * Returns `undefined` for any non-`RunCoreError` failure (generic JS error,
 * a stray `EmptyPromptError`, etc.) so `details.failureKind` is omitted
 * rather than persisting a synthetic 'unknown' string — the projection
 * already renders an absent field as no failure reason.
 */
function extractRunCoreKind(execError: unknown): RunCoreErrorKind | undefined {
  return execError instanceof RunCoreError ? execError.kind : undefined
}

/**
 * The provider failure reason to persist on a FAILED run-state (`details.providerFailureReason`), as the
 * WIRE value — the internal spaced spelling never reaches the record.
 *
 * Reads the typed `RunCoreError.providerFailureReason` property (never the message) and returns it only for
 * a `session-error`: the reason refines that kind and means nothing on any other. Anything else — a
 * non-`RunCoreError`, another kind, or no reason — returns `undefined` and nothing is written.
 */
function extractProviderFailureReason(execError: unknown): OperatorProviderFailureReason | undefined {
  if (execError instanceof RunCoreError && execError.kind === 'session-error') {
    return execError.providerFailureReason === undefined
      ? undefined
      : toOperatorProviderFailureReason(execError.providerFailureReason)
  }
  return undefined
}

/**
 * The `details` patch for a terminal FAILED write driven by an execution error: the internal
 * `failureKind` plus, for a provider-classified `session-error`, the wire `providerFailureReason`.
 * `undefined` when the error carries neither. Only the three execution-failure terminal sites use this;
 * preparation failure, `failAdmittedRun`, recovery and maintenance never write a reason.
 *
 * The return type is an inline object literal type on purpose: an interface or a named alias would not stay
 * assignable to the `Record<string, unknown>` `detailsPatch` parameter, and a named alias gets rewritten to an
 * interface by `eslint --fix`.
 */
function failureDetailsPatch(
  execError: unknown,
):
  {readonly failureKind: RunCoreErrorKind; readonly providerFailureReason?: OperatorProviderFailureReason} | undefined {
  const failureKind = extractRunCoreKind(execError)
  if (failureKind === undefined) return undefined
  const providerFailureReason = extractProviderFailureReason(execError)
  return {
    failureKind,
    ...(providerFailureReason === undefined ? {} : {[PROVIDER_FAILURE_REASON_DETAILS_KEY]: providerFailureReason}),
  }
}

// ---------------------------------------------------------------------------
// Replies about the run's server
// ---------------------------------------------------------------------------

const SERVER_EXITED_REPLY = 'OpenCode stopped unexpectedly before the task finished. Please try again.'
const SERVER_EXITED_AFTER_OUTPUT_REPLY =
  'OpenCode stopped unexpectedly after posting updates above. Start a new @fro-bot request with what to do next and include any needed context from the output above.'
const INTERRUPTED_BY_SHUTDOWN_REPLY =
  'The task was interrupted because the service is restarting. Please re-send your request.'
const SERVER_UNCONFIRMED_REPLY =
  'The workspace could not confirm that OpenCode stopped after this task, so this repository stays reserved while it retries. If that persists, the operator needs to restart the workspace container.'
const SERVER_UNCONFIRMED_AFTER_FAILURE_REPLY =
  'The task failed, and the workspace could not confirm that OpenCode stopped. This repository stays reserved while it retries. If that persists, the operator needs to restart the workspace container.'
// The same two once the gateway is shutting down: this process will not retry.
const UNCONFIRMED_ON_RESTART_REPLY =
  'The service is restarting, and the workspace could not confirm that OpenCode stopped. This repository may stay reserved for a while. If it stays busy, the operator needs to restart the workspace container.'
const INTERRUPTED_UNCONFIRMED_REPLY =
  'The task was interrupted because the service is restarting, and the workspace could not confirm that OpenCode stopped. This repository may stay reserved for a while, so re-send your request later. If it stays busy, the operator needs to restart the workspace container.'

// ---------------------------------------------------------------------------
// Gateway in-flight set — every run this module has started and not seen settle
// ---------------------------------------------------------------------------

/**
 * Promises of the runs started on a slot: the immediate path, the hand-off to a queued task, and the hand-off when a
 * quarantine hold ends. Graceful shutdown waits for them, so each can stop its OpenCode server. Module-scoped so it
 * survives across `launchWork` calls within the same process.
 */
const inFlightRuns = new Set<Promise<void>>()

/** The runs in flight now, for the graceful-shutdown drain and test inspection. */
export function getInFlightRuns(): ReadonlySet<Promise<void>> {
  return inFlightRuns
}

/** Run `task` on a slot it already holds, in the in-flight set until it settles. The promise never rejects. */
async function startRunOnHeldSlot(task: RunTask, failureMessage: string): Promise<void> {
  const runPromise = executeWorkOnHeldSlot(task).catch((error: unknown) => {
    task.deps.logger.error(
      {channelId: task.request.channelId, runId: task.runId, err: toErrorMessage(error)},
      failureMessage,
    )
  })
  inFlightRuns.add(runPromise)
  // eslint-disable-next-line no-void
  void runPromise.finally(() => {
    inFlightRuns.delete(runPromise)
  })
  return runPromise
}

// ---------------------------------------------------------------------------
// Quarantine — bounded hold
// ---------------------------------------------------------------------------

/**
 * Upper bound, in milliseconds, on how long a run whose server could not be confirmed stopped keeps renewing its lock
 * lease and holding its concurrency slot, retrying the stop. Past it the slot is freed and the lease is left to lapse
 * (`CoordinationConfig.lockTtlSeconds`, 900 s by default). An expired lease is never reclaimed on elapsed time alone:
 * acquisition and `force-release-lock` both stop the recorded run's server and need that confirmed first.
 */
export const QUARANTINE_HOLD_WINDOW_MS = 5 * 60_000

/** How long the hold waits after an unconfirmed stop before it asks again. */
export const QUARANTINE_STOP_RETRY_MS = 10_000

/**
 * How long the OpenCode event stream may deliver nothing, heartbeats included, before the run treats it as lost.
 * OpenCode sends a heartbeat about every 10 s, so 30 s is three missed beats.
 */
export const STREAM_SILENCE_TIMEOUT_MS = 30_000

/** Release this run's repo lock by the ETag held, falling back to ownership. Best-effort: never throws. */
async function releaseRunLock(
  deps: RunMentionDeps,
  repo: string,
  runId: string,
  etag: string,
  acquisitionToken: string,
): Promise<void> {
  const {coordinationConfig, identity, logger} = deps
  const coordLogger = toRuntimeLogger(logger)
  // A renewal the heartbeat lost track of may have moved the lock's ETag past the one held; the ownership
  // fallback then deletes our own record and leaves a successor's alone.
  const releaseResult = await releaseLockOrByOwnership({
    releaseByEtag: async () => releaseLock(coordinationConfig, repo, etag, coordLogger),
    releaseIfHolder: async (token, signal) =>
      releaseLockIfHolder(coordinationConfig, repo, identity, coordLogger, 'repo', {
        acquisitionToken: token,
        runId,
        signal,
      }),
    acquisitionToken,
    logger,
    context: {repo, runId},
    label: 'run',
  })
  if (releaseResult.success === false) {
    logger.warn({repo, runId, err: releaseResult.error.message}, 'run: releaseLock failed')
  }
}

interface ScheduleQuarantineReleaseOpts {
  readonly heartbeat: ReturnType<typeof createHeartbeatController>
  readonly server: RunServer
  readonly lockEtag: string
  readonly acquisitionToken: string
  readonly repo: string
  readonly runId: string
  readonly channelId: string
  readonly queue: ChannelQueue<RunTask>
  readonly concurrency: ConcurrencyRegistry
  readonly deps: RunMentionDeps
  readonly logger: GatewayLogger
}

/**
 * Hold a run whose server is not confirmed stopped, and give the hold a bounded end.
 *
 * `executeWorkOnHeldSlot`'s finally blocks skip `heartbeat.stop`, the lock release and slot hand-off while
 * `quarantined` is `true` — the heartbeat keeps renewing the lease, so the reservation cannot silently lapse while
 * the server may still be writing the checkout.
 *
 * The hold asks the workspace to stop the server again every `QUARANTINE_STOP_RETRY_MS`. A confirmed stop ends it at
 * once: heartbeat stopped, lock released, slot handed on. Left unbounded it would be permanent and unreachable
 * (`force-release-lock` needs an expired lease), so after `QUARANTINE_HOLD_WINDOW_MS` it gives up:
 *  1. Stops the heartbeat (best-effort) — the lease stops renewing and lapses. `stop()` resolves within one
 *     `HEARTBEAT_STOP_GRACE_MS` budget. A request already in flight when `stop()` began can still land: a late
 *     renewal restarts the lease TTL, so the lease can outlive this window by up to one TTL.
 *  2. Releases the concurrency slot, or hands it to the next queued task.
 * The lock itself is then left to the corroborated takeover and `force-release-lock`, which stop this run's server
 * first.
 */
function scheduleQuarantineRelease(opts: ScheduleQuarantineReleaseOpts): void {
  const {heartbeat, server, repo, runId, channelId, queue, concurrency, deps, logger} = opts
  let ended = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let windowTimer: ReturnType<typeof setTimeout> | undefined

  async function end(confirmed: boolean): Promise<void> {
    if (ended) return
    ended = true
    clearTimeout(windowTimer)
    clearTimeout(retryTimer)
    if (confirmed) {
      logger.info({repo, runId}, 'run: the server is confirmed stopped — ending the quarantine hold')
    } else {
      logger.warn(
        {repo, runId, windowMs: QUARANTINE_HOLD_WINDOW_MS},
        'run: quarantine hold window elapsed — stopping heartbeat and releasing the concurrency slot',
      )
    }

    const stopResult = await heartbeat.stop().catch((error: unknown) => {
      logger.warn({repo, runId, err: toErrorMessage(error)}, 'run: heartbeat.stop threw at the end of the hold')
      return null
    })
    if (stopResult !== null && stopResult.success === false) {
      logger.warn(
        {repo, runId, err: stopResult.error.message},
        'run: heartbeat.stop failed at the end of the hold — lease will still lapse via TTL',
      )
    }
    if (confirmed) {
      const freshEtag =
        stopResult === null
          ? opts.lockEtag
          : stopResult.success === true
            ? stopResult.data.lockEtag
            : stopResult.error.lockEtag
      await releaseRunLock(deps, repo, runId, freshEtag, opts.acquisitionToken)
    }
    // The heartbeat no longer writes this record, so a stale one is now the sweep's to repair.
    markRunEnded(runId)

    const nextTask = deps.isShuttingDown?.() === true ? undefined : queue.takeNext(channelId)
    if (nextTask === undefined) {
      try {
        concurrency.release(channelId)
      } catch (releaseError: unknown) {
        logger.warn(
          {channelId, err: toErrorMessage(releaseError)},
          'run: concurrency.release threw at the end of the hold — slot may leak',
        )
      }
    } else {
      // eslint-disable-next-line no-void
      void startRunOnHeldSlot(nextTask, 'run: quarantine hand-off startRun failed')
    }
  }

  windowTimer = setTimeout((): void => {
    // eslint-disable-next-line no-void
    void end(false)
  }, QUARANTINE_HOLD_WINDOW_MS)

  function retryLater(): void {
    retryTimer = setTimeout((): void => {
      // eslint-disable-next-line no-void
      void server.stop().then(async stop => {
        if (ended) return
        if (stop.confirmed) await end(true)
        else retryLater()
      })
    }, QUARANTINE_STOP_RETRY_MS)
  }
  retryLater()
}

// ---------------------------------------------------------------------------
// executeWorkOnHeldSlot — the private slot-holding execution pipeline
// ---------------------------------------------------------------------------

/**
 * Execute the post-acquire pipeline for a task.
 *
 * PRIVATE — not exported. Callers must go through `launchWork` (the public
 * front door) which enforces the per-channel FIFO queue and global concurrency
 * cap. Exporting this function would allow callers to bypass the queue.
 *
 * ASSUMES the channel concurrency slot is already held by the caller.
 * Owns: readyz → thread → lock → run-state → heartbeat → clone → server start → execute → server stop → cleanup.
 * `clone` (`ensureClone`) runs AFTER lock acquisition and heartbeat start — it reads and can
 * mutate the shared per-repo checkout, so it must never run while the repo lock is not held.
 *
 * On completion (success or failure), performs an **atomic handoff**:
 * - Calls `queue.takeNext(channelId)` while the slot is still held.
 * - If a next task exists → starts it on the held slot (no release/re-acquire gap).
 * - If the queue is empty → calls `concurrency.release(channelId)` (only then is the slot freed).
 *
 * The handoff `executeWorkOnHeldSlot` is fire-and-forget from the completing run's perspective.
 * Its own outer finally runs the same handoff/release logic, so the chain continues
 * and a thrown handoff still releases.
 */
async function executeWorkOnHeldSlot(task: RunTask): Promise<void> {
  const {request, deps} = task
  const {
    concurrency,
    queue,
    coordinationConfig,
    identity,
    attachUrl,
    attachToken,
    runTimeoutMs,
    runInactivityTimeoutMs,
    botUserId,
    persona,
    logger,
  } = deps
  const {
    approvalRegistry,
    approvalMode,
    ensureClone,
    readyz,
    update,
    previewRecovery,
    recover,
    listBackups,
    recoveryBudgetMs,
  } = deps

  // ── All mutable state that the outer finally needs is declared here so the
  // finally block can always reference channelId regardless of where execution
  // stopped. Async functions never throw synchronously, so the outer try/finally
  // always runs — but keeping these declarations before the try makes the
  // dependency explicit and avoids any ambiguity.
  const channelId = request.channelId
  const binding = request.binding
  const repo = `${binding.owner}/${binding.repo}`
  // runId and adoptionEtag are set by launchWork during admission.
  const runId = task.runId
  const coordLogger = toRuntimeLogger(logger)

  // ── Budget origin — single source of truth for hard abort and approval deadline ──
  // Captured once at run entry so both the AbortSignal.timeout and the approval
  // deadline clearance are computed from the same wall-clock reference.
  const runStartMs = Date.now()

  // ── Pre-ACK gate section — dual-finally wrapper ──────────────────────────────────────────────
  // Gates 1-3 (readyz, threadFactory, lock) and gate 4 (ACK transition) all fire while the run
  // is still PENDING (task.adoptionEtag is the current etag). Each explicit-return failure path
  // calls failAdmittedRun before returning. The try/catch below handles the case where a gate
  // THROWS (not just returns) — it terminalizes to FAILED then rethrows.
  // Once the ACK transition succeeds, the existing EXECUTING catch owns FAILED; this wrapper
  // must NOT run after a successful ACK (it only wraps the pre-ACK section).
  //
  // ensureClone (checkout preparation) is NOT a pre-ACK gate — it now runs after the repo lock
  // is acquired and heartbeat renewal has started (see the inner try below), because it reads
  // and can mutate the shared per-repo checkout and must never run while unlocked.
  let preAckCompleted = false
  let lockEtag: string | null = null
  // Minted per acquisition: the holder fields repeat across this gateway's runs, so renewal adoption and the
  // ownership release match on it. Declared here, not at acquisition, because the outer finally releases with it.
  const acquisitionToken = crypto.randomUUID()
  // ── Quarantine — set when the run's server could not be confirmed stopped. Declared at this (outer-try-spanning)
  // scope because the inner finally (heartbeat/lock) and the outer hand-off finally both read it: while `true` they
  // skip heartbeat.stop, the lock release and slot hand-off, and `scheduleQuarantineRelease` owns all three. Releasing
  // any of them while the server may still be writing the checkout is what the hold exists to prevent.
  let quarantined = false

  // ── Checkout provenance — what this run started from ────────────────────────────────────────
  // Set once, right after a successful `ensureClone` + `inspect` (still under the repo lock).
  // Declared here (outer-try-spanning) so both the success/quarantine/cancel/failure branches
  // below and the prompt-construction step can read it. `provenanceLine` is the deterministic,
  // code-generated human-facing line derived from it — computed once alongside `provenance` so
  // every codepath that appends it is guaranteed to append the SAME text.
  let provenance: CheckoutProvenance | undefined
  let provenanceLine: string | undefined

  try {
    // ── Workspace readiness gate ──────────────────────────────────────────────────────────────
    // Fail-closed: any error result or thrown exception → treat as not-ready.
    // This prevents creating a thread, acquiring a lock, or creating run-state
    // for a workspace that is not yet serving OpenCode.
    let workspaceReady = false
    // Only a workspace that reports an OpenCode V2 version (major 2 or above) is ready. A missing, older or unreadable
    // version is not: the gateway has no other loop to run it on.
    try {
      const readyzResult = await readyz()
      workspaceReady = readyzResult.success === true && readyzResult.data.ready === true
      if (workspaceReady && readyzResult.success === true) {
        const selected = selectOpenCodeGeneration(readyzResult.data.opencodeVersion)
        if (!selected.success || selected.data !== 'v2') {
          logger.warn({channelId, repo}, 'run: the workspace does not report an OpenCode V2 version — not ready')
          workspaceReady = false
        }
      }
    } catch {
      // Thrown exception (e.g. timeout) → fail closed
      workspaceReady = false
    }

    if (workspaceReady === false) {
      logger.warn({channelId, repo}, 'run: workspace not ready — aborting')
      // Gate 1 failure: terminalize the admitted run to FAILED before replying.
      // 'unreachable' maps to 'workspace-unreachable' via the operator projection.
      await failAdmittedRun(deps, repo, runId, task.adoptionEtag, 'unreachable')
      await request.replySink.send('source', {
        content: 'The workspace is not reachable right now. Please try again later.',
      })
      return
    }

    // ── Thread factory (transport-specific, optional) ─────────────────────────────────────────
    // Called after gates pass, before lock acquisition. The Discord adapter provides this to
    // create the response thread at the right pipeline stage. Non-Discord callers (in-memory
    // sinks, future web transports) omit it — the engine uses an empty thread ID in run-state.
    //
    // Bounded timeout: a hung threadFactory would pin the concurrency slot indefinitely.
    // Uses Promise.race with a setTimeout so the timeout is compatible with fake timers in tests.
    const THREAD_FACTORY_TIMEOUT_MS = 10_000
    let threadId = ''
    if (request.threadFactory !== undefined) {
      let threadResult: Awaited<ReturnType<NonNullable<typeof request.threadFactory>>>
      try {
        threadResult = await Promise.race([
          request.threadFactory(),
          new Promise<never>((_, reject) => {
            setTimeout(() => {
              reject(new Error(`threadFactory timed out after ${THREAD_FACTORY_TIMEOUT_MS}ms`))
            }, THREAD_FACTORY_TIMEOUT_MS)
          }),
        ])
      } catch (threadError) {
        // If the timeout fired, threadFactory may still resolve later — after the engine has
        // already aborted and released the concurrency slot. That late resolution is intentionally
        // abandoned: the created thread/sinks are orphaned, but the user sees a clean failure
        // and can retry. This is the safe outcome for a slow-but-not-dead Discord API call.
        logger.error(
          {channelId, repo, err: toErrorMessage(threadError)},
          'run: threadFactory threw or timed out — aborting',
        )
        // Gate 2 (throw/timeout) failure: terminalize the admitted run to FAILED before replying.
        await failAdmittedRun(deps, repo, runId, task.adoptionEtag)
        await request.replySink.send('source', {content: 'Could not start the task — please try again.'})
        return
      }
      if (threadResult.ok === false) {
        logger.error({channelId, repo, err: threadResult.error}, 'run: threadFactory failed — aborting')
        // Gate 2 (ok:false) failure: terminalize the admitted run to FAILED before replying.
        await failAdmittedRun(deps, repo, runId, task.adoptionEtag)
        await request.replySink.send('source', {content: 'Could not start the task — please try again.'})
        return
      }
      threadId = threadResult.threadId
    }

    // ── Acquire repo lock ─────────────────────────────────────────────────────────────────────────

    const lockResult = await acquireLock(coordinationConfig, repo, identity, request.surface, runId, coordLogger, {
      confirmExpiredHolder: deps.checkRepoQuiescence,
      acquisitionToken,
    })

    if (lockResult.success === false) {
      logger.error({repo, runId, err: lockResult.error.message}, 'run: lock acquisition error')
      // Gate 3 (lock error) failure: terminalize the admitted run to FAILED before replying.
      await failAdmittedRun(deps, repo, runId, task.adoptionEtag)
      await request.replySink.send('thread', {content: 'Could not start the task — please try again.'})
      return
    }

    if (lockResult.data.acquired === false) {
      // Lock held — terminal "waiting" reply; do NOT expose holder ID to Discord
      const blocked = lockResult.data.outcome === 'expired-holder'
      logger.info(
        {repo, runId, outcome: lockResult.data.outcome, holder: lockResult.data.holder?.holder_id ?? 'unknown'},
        blocked ? 'run: expired lease not corroborated — not taking over' : 'run: lock held by another',
      )
      // Gate 3 (lock not acquired) failure: terminalize the admitted run to FAILED before replying.
      await failAdmittedRun(deps, repo, runId, task.adoptionEtag)
      await request.replySink.send('thread', {
        content: blocked
          ? 'A previous task in this repo may still be running, so a new one was not started. Try again in a few minutes.'
          : 'Another task is already in progress for this repo. Try again when it completes.',
      })
      return
    }

    // Lock acquired — must release in inner finally
    lockEtag = lockResult.data.etag

    // ── Run-state adoption: PENDING → ACKNOWLEDGED ────────────────────────────────────────────
    // The run was already created (PENDING) by launchWork during admission.
    // Adopt it here by transitioning PENDING → ACKNOWLEDGED using the adoption etag.
    // This is the seam between admission (launchWork) and execution (here).
    // thread_id IS now persisted at adoption: it's load-bearing for discord approval-scope
    // resolution (projection.ts scopeIdFor) and recovery thread-notes (recovery.ts resolveThread).
    // The thread_id was set at createRun time to an empty string (pre-thread); once threadFactory
    // resolves a live thread id above, fold it into this same conditional write.
    // Owned BEFORE the write is issued: a task queued past the pending threshold carries an old heartbeat, and the
    // ACK can be visible in the store while its response is still pending. From here to the true end of the run (the
    // outer finally, which every exit below reaches, or the quarantine hold's deferred stop) the stranded-run sweep
    // must treat the record as owned.
    markRunLive(runId, repo)
    const ackResult = await transitionRun(
      coordinationConfig,
      identity,
      repo,
      runId,
      'ACKNOWLEDGED',
      task.adoptionEtag,
      coordLogger,
      {threadId},
    )
    if (ackResult.success === false) {
      // ── Graceful loser: cancel-wins-adoption race ──────────────────────────────────
      // The etag mismatch may mean an operator cancel committed PENDING → CANCELLED
      // before this ACK transition. Re-read to distinguish that from a genuine failure:
      // a stale-etag failAdmittedRun call would 412 anyway and log a misleading error.
      const currentPhase = await readCurrentRunPhase(deps, repo, runId)
      if (currentPhase === 'CANCELLED') {
        logger.info({repo, runId}, 'run: ACK lost the adoption race to an operator cancel — exiting cleanly')
        await releaseLock(coordinationConfig, repo, lockEtag, coordLogger)
        return
      }

      logger.error({repo, runId, err: ackResult.error.message}, 'run: transitionRun ACKNOWLEDGED failed')
      // Gate 4 (ACK fail): run is still PENDING; terminalize to FAILED using adoptionEtag.
      await failAdmittedRun(deps, repo, runId, task.adoptionEtag)
      await request.replySink.send('thread', {content: 'Could not start the task — please try again.'})
      await releaseLock(coordinationConfig, repo, lockEtag, coordLogger)
      return
    }

    // ACK succeeded — mark pre-ACK section complete so the dual-finally catch does not run.
    preAckCompleted = true

    let runEtag = ackResult.data.etag

    // Push the ACKNOWLEDGED state to the observation pipeline (best-effort, fire-and-forget).
    notifyObserverBestEffort(deps, ackResult.data.state)

    const heartbeat = createHeartbeatController(
      coordinationConfig,
      identity,
      repo,
      runId,
      lockEtag,
      runEtag,
      coordLogger,
      acquisitionToken,
    )
    heartbeat.start()

    let heartbeatStopped = false
    // Every terminal write, of every phase, goes through the retrying helper: a lost conditional write or a transient
    // store error must not strand the record in EXECUTING (the periodic sweep is the backstop, not the plan). Up to
    // three bounded writes, 500 ms then 1 s apart, each re-reading the stored record first and never writing over a
    // terminal record or another run's.
    const transitionTerminal = async (
      phase: RunState['phase'],
      etag: string,
      options?: Parameters<typeof transitionRun>[7],
    ) => {
      const attempt = async (attemptEtag: string) =>
        transitionRun(coordinationConfig, identity, repo, runId, phase, attemptEtag, coordLogger, options)
      return transitionRetryingStaleEtag({
        config: coordinationConfig,
        identity,
        repo,
        runId,
        etag,
        logger,
        attempt,
        ...TERMINAL_WRITE_RETRY,
        // A write abandoned at its bound that commits after we gave up: observers still need the terminal frame.
        onLateCommit: written => {
          notifyObserverBestEffort(deps, written.state)
        },
      })
    }

    // ── Ownership ledger — tracks background subagents this run dispatches ──
    //
    // Created fresh per run and handed to `runOpenCodeCoreV2`, which adopts an
    // entry when it observes a background dispatch and settles/unknowns entries
    // via its own reconciliation. `runOpenCodeCoreV2` does not return until the
    // ledger drains (or the run's deadline expires) — so everything below that
    // already runs after `runOpenCodeCoreV2` resolves (heartbeat.stop, the
    // COMPLETED/FAILED/CANCELLED transition, and the outer handoff finally)
    // naturally runs only after drain, with no separate drain stage needed here.
    const ownershipLedger = createOwnershipLedger()

    // Persist ownership onto run state continuously as the ledger changes
    // (adopt/settle/markUnknown), not only at completion — a restart can land
    // at any point during the run. Shape matches what `lock-audit.ts` reads:
    // `details.rootSessionId` (string) and `details.ownedSessionIds` (string[]).
    // Fire-and-forget toward the caller and best-effort.
    //
    // One write at a time (fro-bot/agent#2049). `patchRunDetails` reads the ETag fresh and writes
    // conditionally, so two overlapping calls make the later PUT lose with a 412 — and one shell call fires
    // this hook 2-3 times within ~30 ms. The hook runs synchronously on every ledger change, so the newest
    // `info` is always the current snapshot: it overwrites any pending one (last writer wins; the payload is
    // a full snapshot, so a union would keep settled sessions forever) and the loop below writes it once the
    // in-flight write finishes. A payload equal to the last one written (shell-only ledger changes never
    // reach the payload) is skipped. A failed write is not remembered as written, so the next change
    // retries it.
    interface OwnershipSnapshot {
      readonly rootSessionId: string
      readonly ownedSessionIds: readonly string[]
    }
    const ownershipKey = (info: OwnershipSnapshot): string =>
      JSON.stringify([info.rootSessionId, [...info.ownedSessionIds].sort()])
    let pendingOwnership: OwnershipSnapshot | undefined
    let lastWrittenOwnershipKey: string | undefined
    let ownershipWrites: Promise<void> | undefined

    async function drainOwnershipQueue(): Promise<void> {
      while (pendingOwnership !== undefined) {
        const info = pendingOwnership
        pendingOwnership = undefined
        const key = ownershipKey(info)
        if (key === lastWrittenOwnershipKey) continue
        try {
          const result = await patchRunDetails(
            coordinationConfig,
            identity,
            repo,
            runId,
            {rootSessionId: info.rootSessionId, ownedSessionIds: [...info.ownedSessionIds]},
            coordLogger,
          )
          if (result.success === true) {
            lastWrittenOwnershipKey = key
          } else {
            logger.warn({repo, runId, err: result.error.message}, 'run: failed to persist ownership onto run state')
          }
        } catch (error: unknown) {
          logger.warn(
            {repo, runId, err: toErrorMessage(error)},
            'run: patchRunDetails threw while persisting ownership',
          )
        }
      }
    }

    function persistOwnership(info: OwnershipSnapshot): void {
      pendingOwnership = info
      if (ownershipWrites !== undefined) return
      ownershipWrites = drainOwnershipQueue().finally(() => {
        ownershipWrites = undefined
        // A change that lands after the loop's last check but before this callback would otherwise sit unwritten.
        if (pendingOwnership !== undefined) persistOwnership(pendingOwnership)
      })
    }

    // Wait for the queue to go idle — before the terminal path stops the heartbeat and writes the terminal
    // record, so the last ownership write (typically the release fired just before the core resolves) cannot
    // commit between `heartbeat.stop()` capturing its ETag and the terminal PUT. Bounded: a stalled store
    // must not hold the terminal write, which has its own retry budget.
    async function settleOwnershipWrites(): Promise<void> {
      let timer: ReturnType<typeof setTimeout> | undefined
      const bound = new Promise<'bound'>(resolve => {
        timer = setTimeout(() => resolve('bound'), TERMINAL_WRITE_RETRY.attemptTimeoutMs)
      })
      // The queue can restart from its own `finally`, so wait until it is idle, not just for one drain.
      for (let current = ownershipWrites; current !== undefined; current = ownershipWrites) {
        if ((await Promise.race([current, bound])) === 'bound') break
      }
      clearTimeout(timer)
    }

    const {statusSink, replySink} = request

    // ── Provenance delivery helpers ─────────────────────────────────────────────────
    // `provenanceLine` is deterministic and code-generated (never written by the model).
    // It must reach EVERY final reply on EVERY transport. The reply sink's buffer
    // (append/flush) is the one delivery channel guaranteed on both surfaces: Discord's
    // flush() posts the buffer, and the web ReplySink's flush() is its ONLY final-answer
    // channel (its send() is a no-op — see web-sinks.ts). Appending into the buffer
    // BEFORE flush() (or before reading `buffered()` as `finalText`) guarantees delivery
    // without any transport-specific code. Separately, `withProvenanceLine` appends the
    // same text to the literal failure-note strings (`userMessage`/`quarantineMessage`)
    // that Discord delivers via `resolveToFailure`/`send` — a channel the web transport
    // does not use (its resolveToFailure/send are no-ops), so it needs no such handling.
    let provenanceLineAppended = false
    function appendProvenanceLineToBuffer(): void {
      if (provenanceLine === undefined || provenanceLineAppended) return
      provenanceLineAppended = true
      const current = replySink.buffered()
      replySink.append(current.trim().length > 0 ? `\n\n${provenanceLine}` : provenanceLine)
    }
    function withProvenanceLine(text: string): string {
      return provenanceLine === undefined ? text : `${text}\n\n${provenanceLine}`
    }

    // ── Preparation early-termination ── refused/failed/client-timeout, all before EXECUTING ──────
    // Never creates an OpenCode session, never builds or sends a prompt. Structurally mirrors the
    // pre-ACK gates (readyz/threadFactory/lock): reply via `replySink.send` DIRECTLY, never through
    // `statusSink.resolveToFailure` — that API takes text only and cannot carry the Recover button
    // (`MessageContentOptions.components`), and no OpenCode output could exist yet to preserve.
    async function terminatePreparationEarly(
      replyText: string,
      checkoutPreparation: CheckoutPreparation | undefined,
    ): Promise<void> {
      statusSink.setReaction('failed')

      if (heartbeatStopped === false) {
        const stopResult = await heartbeat.stop()
        heartbeatStopped = true
        if (stopResult.success === true) {
          runEtag = stopResult.data.runEtag
          lockEtag = stopResult.data.lockEtag
        } else {
          // A failed stop still reports the freshest lock and RunState ETags the heartbeat confirmed.
          lockEtag = stopResult.error.lockEtag
          runEtag = stopResult.error.runEtag
          logger.warn(
            {repo, runId, err: stopResult.error.message, tickPending: stopResult.error.tickPending},
            'run: heartbeat stop failed during preparation termination; using the ETags it last confirmed',
          )
        }
      }

      const failedResult = await transitionTerminal(
        'FAILED',
        runEtag,
        checkoutPreparation === undefined ? undefined : {detailsPatch: {checkoutPreparation}},
      )
      if (failedResult.success === false) {
        logger.error({repo, runId, err: failedResult.error.message}, 'run: transitionRun FAILED (preparation) failed')
      } else {
        notifyObserverBestEffort(deps, failedResult.data.state)
      }
      // The operator is told whatever the write result: the record is the sweep's to repair, the failure is real.
      // eslint-disable-next-line no-void
      void deps.operatorPushDispatcher?.dispatchRunFailed(runId, 'workspace-unavailable')

      // The button is attached whenever the reply ends with RECOVER_SUFFIX (every refusal except
      // maintenance-hold, plus an apply-failed reply whose mutation may have started) - never for
      // a client timeout or maintenance-hold, which point nowhere useful for the operator to click.
      // Only the Discord transport gets it - a web launch has no button surface and persists
      // `checkoutPreparation` alone (see `buildRecoverEntryButton`'s own doc comment).
      const components =
        request.surface === 'discord' && replyText.endsWith(RECOVER_SUFFIX)
          ? [buildRecoverEntryButton({channelId})]
          : undefined
      await request.replySink
        .send('thread', components === undefined ? {content: replyText} : {content: replyText, components})
        .catch((error: unknown) => {
          logger.warn({repo, runId, err: toErrorMessage(error)}, 'run: failed to send preparation-termination reply')
        })
    }

    // One warning per refused/failed preparation, so "why was this run refused?" is answerable from
    // gateway logs alone. Reasons and counts only — never a path, config key, submodule or branch
    // name: those come from an agent-writable checkout (see `capDetailArray` in provenance.ts) and
    // the full, capped detail already lives in the persisted `checkoutPreparation` record.
    function logPreparationOutcome(result: UpdateRefused | UpdateFailed): void {
      if (result.kind === 'failed') {
        logger.warn(
          {repo, runId, reason: result.reason, mutationStarted: result.mutationStarted, permanent: result.permanent},
          'run: checkout preparation failed',
        )
        return
      }
      logger.warn(
        {
          repo,
          runId,
          reason: result.reason,
          ...(result.reason === 'dirty' ? {changedPathCount: result.changedPaths.length} : {}),
        },
        'run: checkout preparation refused',
      )
    }

    // ── The run's OpenCode server ──────────────────────────────────────────────────────────────
    // Confirmed until one is asked for: a run that never started a server has nothing to stop.
    let runServer: RunServer | undefined
    let serverStop: RunServerStop = {confirmed: true, exited: false, restarting: false}
    let startFailure: Exclude<RunServerStartFailure, {readonly kind: 'cancelled'}> | undefined
    /** The record fields of a run that is held because its server is not confirmed stopped. */
    const quarantineHoldPatch = (): Record<string, unknown> => ({
      quarantined: true,
      // Audit evidence for a later takeover decision; not consulted for any gating.
      // A lower bound: computed before the terminal write's retries, which delay the hold's real start.
      quarantineHoldUntil: new Date(Date.now() + QUARANTINE_HOLD_WINDOW_MS).toISOString(),
    })
    /**
     * Whether the service is restarting: this gateway has begun shutting down, or the workspace said it is closing. A
     * deploy stops the workspace first, so a run can lose its server before this gateway has heard anything.
     */
    const isShutDown = (): boolean =>
      deps.isShuttingDown?.() === true || deps.shutdownSignal?.aborted === true || serverStop.restarting
    /** Start the hold of a quarantined run: it owns the heartbeat, the lock and the slot from here. */
    const holdUntilServerStopped = (server: RunServer, heldLockEtag: string): void => {
      scheduleQuarantineRelease({
        heartbeat,
        server,
        lockEtag: heldLockEtag,
        acquisitionToken,
        repo,
        runId,
        channelId,
        queue,
        concurrency,
        deps,
        logger,
      })
      logger.error(
        {repo, runId, holdWindowMs: QUARANTINE_HOLD_WINDOW_MS},
        'run: run quarantined — server not confirmed stopped; lock and slot held while the stop is retried',
      )
    }

    try {
      // ── Checkout preparation: bring the checkout up to date via /update (Unit 7) ─────────────
      // Replaces the old unconditional ensureClone → inspect sequence. Runs here — after the repo
      // lock is held and heartbeat renewal is running, before the EXECUTING transition — because
      // /update reads and can mutate the shared per-repo checkout at
      // `/workspace/repos/{owner}/{repo}`. Running it before the lock (as gates 1-3 do) would let
      // a second gateway run on the same repo (a different channel or the operator web surface)
      // observe or mutate the tree concurrently with the lock holder. GitHub Action runs use a
      // separate lock and never touch this checkout.
      //
      // The HTTP deadline passed to /update is the lesser of 100s and this run's own remaining
      // wall-clock budget (plan Unit 7) — `client.update()` itself takes the min of the two, so
      // this just supplies its half honestly rather than always handing over the full 100s.
      const remainingUpdateBudgetMs = (): number => Math.max(0, runTimeoutMs - (Date.now() - runStartMs))

      // Single source of truth for where this repo's sessions run: `/workspace/repos/{owner}/{repo}`,
      // lowercased and validated once. The stored `binding.workspacePath` is NEVER used as an OpenCode
      // directory — the repo-quiescence check queries this same directory, and `session.status` returns `{}`
      // (indistinguishable from quiescent) for any directory without sessions.
      const workspaceTarget = canonicalWorkspaceTarget(binding.owner, binding.repo)
      if (workspaceTarget === null) {
        logger.error({channelId, owner: binding.owner, repo: binding.repo}, 'run: invalid owner/repo — aborting')
        throw new RunCoreError('workspace-unavailable', 'invalid owner/repo for workspace directory')
      }
      const sessionDirectory = workspaceTarget.directory

      let updateResult = await update(workspaceTarget.owner, workspaceTarget.repo, {
        remainingBudgetMs: remainingUpdateBudgetMs(),
      })

      if (updateResult.success === true && updateResult.data.kind === 'no-checkout') {
        // Rehydrate a missing checkout (e.g. after container recreation), then retry /update
        // against the freshly cloned tree — the one case that still needs ensureClone.
        const ensureCloneResult = await ensureClone(workspaceTarget.owner, workspaceTarget.repo)
        if (ensureCloneResult.success === false) {
          logger.warn(
            {
              channelId,
              owner: binding.owner,
              repo: binding.repo,
              failureKind: ensureCloneResult.error.kind,
            },
            'run: workspace clone unavailable — aborting',
          )
          const runCoreKind = classifyEnsureCloneFailure(ensureCloneResult.error)
          throw new RunCoreError(runCoreKind, `ensureClone failed: ${ensureCloneResult.error.kind}`)
        }
        // Fail closed if ensureClone reports any other path: the agent must run in the exact directory the
        // quiescence check queries, so a divergent checkout is a workspace error, never silently adopted.
        if (ensureCloneResult.data !== sessionDirectory) {
          logger.error(
            {channelId, owner: binding.owner, repo: binding.repo},
            'run: ensureClone returned a non-canonical workspace path — aborting',
          )
          throw new RunCoreError('workspace-unavailable', 'ensureClone returned a non-canonical workspace path')
        }
        updateResult = await update(workspaceTarget.owner, workspaceTarget.repo, {
          remainingBudgetMs: remainingUpdateBudgetMs(),
        })
      }

      // ── Automatic recovery of a dirty checkout (#1889) ───────────────────────────────────────
      // A run can leave uncommitted files in the shared checkout, and every later launch would be
      // refused as `dirty` until an operator intervened. Under the lock this run already holds, and
      // only when OpenCode is quiet, preserve-and-replace the checkout ONCE, then re-observe with
      // `update`. Every outcome that is not a decline ends in that second `update`, and the reply
      // comes from what it reports - never from the stale dirty refusal, which would claim "Nothing
      // was discarded" about a checkout whose state we no longer know. A decline (nothing moved)
      // keeps today's refusal, except quota/disk, which name their cause. See checkout-recovery.ts.
      //
      // Preparation is not wired to the operator cancel signal (registered only after EXECUTING), so
      // this window - up to the preview + recover + update ceilings - cannot be cancelled. Deferred.
      // One line telling the operator what happened to the previous checkout, set only once a recovery
      // was attempted and not declined: the confirmed (or looked-up) backup id, else the attempted note.
      // It rides on EVERY reply path below - refusal, follow-up timeout, thrown error, substituted
      // checkout and a continued run's provenance line - exactly once.
      let recoveryNote: string | undefined
      let rollbackFailed = false
      if (
        updateResult.success === true &&
        updateResult.data.kind === 'refused' &&
        updateResult.data.reason === 'dirty'
      ) {
        const dirtyRefusal = updateResult.data
        const recoveryContext = {
          owner: workspaceTarget.owner,
          repo: workspaceTarget.repo,
          repoSlug: repo,
          runId,
          remainingBudgetMs: remainingUpdateBudgetMs(),
          requiredBudgetMs: recoveryBudgetMs,
        }
        const recoveryOutcome = await tryAutoRecoverDirtyCheckout(
          {previewRecovery, recover, listBackups, logger},
          recoveryContext,
        )
        if (recoveryOutcome.kind === 'declined' && recoveryOutcome.reason === 'quota-exceeded') {
          logPreparationOutcome(dirtyRefusal)
          return await terminatePreparationEarly(
            formatRecoveryBlockedReply({reason: 'quota-exceeded', usage: recoveryOutcome.usage}, repo),
            toCheckoutPreparation(dirtyRefusal),
          )
        }
        if (recoveryOutcome.kind === 'declined' && recoveryOutcome.reason === 'insufficient-disk-space') {
          logPreparationOutcome(dirtyRefusal)
          return await terminatePreparationEarly(
            formatRecoveryBlockedReply({reason: 'insufficient-disk-space'}, repo),
            toCheckoutPreparation(dirtyRefusal),
          )
        }
        if (recoveryOutcome.kind !== 'declined') {
          const confirmedBackupId = recoveryOutcome.kind === 'recovered' ? recoveryOutcome.backupId : undefined
          // Provisional note: if the follow-up update itself were to throw, the failure still carries it.
          provenanceLine = pickRecoveryNote({backupId: confirmedBackupId, checkoutReady: false})
          updateResult = await update(workspaceTarget.owner, workspaceTarget.repo, {
            remainingBudgetMs: remainingUpdateBudgetMs(),
          })
          // The follow-up update queues behind the workspace's per-repo mutex, so any swap that was still
          // renaming has finished by now: only then is it safe to look this run's backup up.
          let backupId = confirmedBackupId
          if (recoveryOutcome.kind === 'ambiguous') {
            const lookup = await settleAmbiguousRecovery({listBackups, logger}, recoveryContext, recoveryOutcome.reason)
            if (lookup.kind === 'found') backupId = lookup.backupId
            rollbackFailed = recoveryOutcome.reason === 'rollback-failed'
          }
          // `rollback-failed` stopped before any quarantine, so no backup can belong to it.
          if (rollbackFailed) backupId = undefined
          // The wording follows what the follow-up update observed: the install is claimed only for a
          // known backup AND a ready checkout (a backup's metadata is written before the install).
          const checkoutReady = updateResult.success === true && updateResult.data.kind === 'ready'
          recoveryNote = pickRecoveryNote({backupId, checkoutReady})
          // Any failure from here on that is not a refusal reply (a thrown RunCoreError) still carries the note.
          provenanceLine = recoveryNote
        }
      }
      const withBackupNote = (replyText: string): string => {
        // A cleanup that could not be confirmed replaces the observed refusal's text: neither the
        // Recover suffix nor its button apply, because a manual recovery is refused while the leftover
        // journal exists. The refusal itself is still persisted as the run's checkoutPreparation.
        if (rollbackFailed) return formatRollbackFailedReply({flow: 'automatic'})
        return recoveryNote === undefined ? replyText : withRecoveryNote(replyText, recoveryNote)
      }

      if (updateResult.success === false) {
        // A client-side timeout means neither side knows what happened — distinct "state unknown"
        // reply, no `checkoutPreparation` (there is no workspace response to build one from).
        if (updateResult.error.kind === 'timeout') {
          return await terminatePreparationEarly(withBackupNote(CLIENT_TIMEOUT_REPLY), undefined)
        }
        // Every other transport error reuses the existing clone-error classification conventions:
        // a rejected control-API bearer (401) is operator-side (`workspace-unavailable`);
        // everything else (network/other-HTTP/parse) stays `unreachable`, inviting a retry.
        const runCoreKind =
          updateResult.error.kind === 'http-error' && updateResult.error.status === 401
            ? 'workspace-unavailable'
            : 'unreachable'
        throw new RunCoreError(runCoreKind, `update transport error: ${updateResult.error.kind}`)
      }

      const preparationResult = updateResult.data
      if (preparationResult.kind === 'no-checkout') {
        // A fresh clone reporting no-checkout again is a workspace bug, not a transient blip.
        throw new RunCoreError('workspace-unavailable', 'update still reports no-checkout after ensureClone')
      }

      if (preparationResult.kind === 'refused' && preparationResult.reason === 'checkout-substituted') {
        // Keep the existing checkout-substituted handling — /update refuses this exactly like
        // inspect() used to fail it: a tree that isn't the expected repository is a correctness
        // failure, routed through the SAME post-lock RunCoreError path as any other execution
        // failure, before any agent session starts.
        logger.error(
          {channelId, owner: binding.owner, repo: binding.repo},
          'run: checkout-substituted — tree is not the expected repository, aborting',
        )
        provenanceLine =
          recoveryNote === undefined
            ? formatSubstitutedCheckoutLine(repo)
            : `${formatSubstitutedCheckoutLine(repo)}\n${recoveryNote}`
        throw new RunCoreError('checkout-substituted', 'update refused: checkout-substituted')
      }

      if (preparationResult.kind === 'refused' || preparationResult.kind === 'failed') {
        // Every other refusal/failure terminalizes to FAILED with a CheckoutPreparation record and
        // the matching reply — never an OpenCode session, never a prompt.
        logPreparationOutcome(preparationResult)
        const replyText =
          preparationResult.kind === 'refused'
            ? formatPreparationRefusedReply(preparationResult)
            : formatPreparationFailedReply(preparationResult)
        return await terminatePreparationEarly(withBackupNote(replyText), toCheckoutPreparation(preparationResult))
      }

      // preparationResult.kind === 'ready' — synthesize the observation from UpdateReady rather
      // than an extra inspect() round-trip: a `ready` outcome's own admission gates (checkout-
      // profile.ts) already GUARANTEE clean, attached, no-operation-in-progress — those are exactly
      // the refusal reasons (dirty/detached/operation-in-progress) that would have refused instead
      // of reporting ready. Calling inspect() again would double the checkout-lock-holding time for
      // evidence /update's own success already implies.
      provenance = {
        kind: 'observed',
        observation: {
          head: {kind: 'attached', branch: preparationResult.branch, sha: preparationResult.sha},
          worktree: {kind: 'clean'},
          operationInProgress: 'none',
          observedAt: preparationResult.checkedAt,
        },
        remote: toRemoteFreshnessFromUpdateReady(preparationResult),
      }
      provenanceLine = formatProvenanceLine(repo, provenance)
      // A run that continues on a recovered checkout says so in the same deterministic line, so the
      // note reaches every final reply exactly once through the provenance delivery helpers above.
      if (recoveryNote !== undefined) provenanceLine = `${provenanceLine}\n${recoveryNote}`

      // Persist the STARTING provenance atomically with the EXECUTING phase write —
      // reusing the existing detailsPatch mechanism rather than a separate write. This
      // is what the run began from, not a claim about the whole run: later checkout
      // mutations by the agent are never reflected back onto this field.
      const executingOptions = {detailsPatch: {checkoutProvenance: provenance}}

      // The clean exit for an EXECUTING write that lost to an operator cancel: the caller returns after it.
      // No provenance is persisted on this exit, deliberately. Provenance is saved
      // atomically with THIS transition (detailsPatch above), and it never landed —
      // the operator's cancel committed first, so the agent never started. Provenance
      // records what a run STARTED FROM; a run that never started has no starting
      // state, and writing one anyway would record a start that didn't happen.
      // Registration happens only after EXECUTING succeeds (below), so there is no
      // abort-registry entry to delete here — the outer finally's unconditional
      // delete() is still a safe no-op for this runId.
      async function exitAfterLostCancelRace(): Promise<void> {
        logger.info({repo, runId}, 'run: EXECUTING lost the adoption race to an operator cancel — exiting cleanly')
        if (heartbeatStopped === false) {
          // Best-effort, but keep the freshest confirmed lock ETag: the outer finally releases with it.
          const stopped = await heartbeat.stop().catch(() => null)
          heartbeatStopped = true
          if (stopped !== null) {
            lockEtag = stopped.success === true ? stopped.data.lockEtag : stopped.error.lockEtag
          }
        }
      }

      let execResult = await transitionRun(
        coordinationConfig,
        identity,
        repo,
        runId,
        'EXECUTING',
        runEtag,
        coordLogger,
        executingOptions,
      )
      if (execResult.success === false) {
        // ── Graceful loser: cancel-wins-adoption race (ACKNOWLEDGED → EXECUTING) ──────
        // Same rendezvous as the ACK case above: an operator cancel may have committed
        // ACKNOWLEDGED → CANCELLED before this transition. Re-read before treating the
        // etag mismatch as a genuine failure.
        const stored = await readCurrentRunStateWithEtag(deps, repo, runId)
        if (stored?.phase === 'CANCELLED') {
          await exitAfterLostCancelRace()
          return
        }

        // ── Stale ETag: the heartbeat's own tick won the write ─────────────────────────
        // The heartbeat starts right after ACK with the ACK etag, and every tick rewrites the run
        // state under a new etag. Preparation that outlasts one interval therefore reaches this
        // transition holding a stale etag even though nothing is wrong. The same read that ruled out
        // a cancel shows the run is still this run's ACKNOWLEDGED record: retry once with its etag
        // and the same detailsPatch. Any other stored phase is a genuine failure and is not retried.
        if (stored !== null && stored.runId === runId && stored.phase === 'ACKNOWLEDGED') {
          logger.info(
            {repo, runId},
            'run: EXECUTING lost to a heartbeat write during preparation — retrying once with the stored etag',
          )
          execResult = await transitionRun(
            coordinationConfig,
            identity,
            repo,
            runId,
            'EXECUTING',
            stored.etag,
            coordLogger,
            executingOptions,
          )

          // An operator cancel can commit between the read above and this write. That is the same lost
          // race as the first check, not a failure: read once more (no third write) before giving up.
          if (execResult.success === false) {
            const afterRetry = await readCurrentRunStateWithEtag(deps, repo, runId)
            if (afterRetry?.phase === 'CANCELLED') {
              await exitAfterLostCancelRace()
              return
            }
          }
        }
        if (execResult.success === false) {
          throw new Error(`transitionRun EXECUTING failed: ${execResult.error.message}`)
        }
      }
      runEtag = execResult.data.etag

      // Push the EXECUTING state to the observation pipeline (best-effort, fire-and-forget).
      notifyObserverBestEffort(deps, execResult.data.state)

      // ── Operator-cancel registration ──────────────────────────────────────────
      // Registered only after EXECUTING commits — the pre-ACK/pre-EXECUTING window is
      // covered by the run-state conditional-write rendezvous (see the ACK/EXECUTING
      // etag-mismatch handling above and the cancellation orchestrator), not by this registry.
      // Always deleted in the outer finally below, regardless of settlement outcome.
      // The returned signal is composed into effectiveSignal at the timeout seam below.
      const cancelSignal = abortRegistry.register(runId)

      // ── Working reaction — best-effort, fire-and-forget ───────────────────────────────────────────────────────────────────
      statusSink.setReaction('working')

      // ── Execute prompt via OpenCode ─────────────────────────────────────────────────────────────────────────────────────────

      // Built before the server starts: a prompt that cannot be built needs no server.
      const promptText =
        request.promptBuilder === undefined
          ? buildDiscordPrompt({
              messageText: request.promptText,
              owner: binding.owner,
              repo: binding.repo,
              botUserId,
              persona,
            })
          : request.promptBuilder({
              messageText: request.promptText,
              owner: binding.owner,
              repo: binding.repo,
            })

      // ── Checkout provenance for the agent — engine-level insertion ─────────────────
      // Appended here, AFTER whichever prompt builder just ran (Discord's or a custom
      // one), so no builder can leave it out.
      const promptTextWithProvenance = `${promptText}\n\n${formatProvenanceForPrompt(provenance)}`

      // ── Remaining budget — single origin for hard abort AND approval deadline ──
      //
      // Both the AbortSignal.timeout (hard abort) and the approval deadline are
      // computed from the same wall-clock reference (runStartMs) so they are
      // aligned: the approval deadline always fires before the hard abort.
      // The server start counts toward the budget.
      const timeoutSignal = AbortSignal.timeout(Math.max(0, runTimeoutMs - (Date.now() - runStartMs)))

      // ── Cancel signal composition ───────────────────────────────────────────────
      // The run's effective signal is any-of(ceiling timeout, operator cancel, gateway shutdown). No
      // parallel abort mechanism: run-core-v2's own internal AbortSignal.any (inactivity
      // composition) nests cleanly on top of this — run-core-v2's interface is unchanged.
      const effectiveSignal = AbortSignal.any([
        timeoutSignal,
        cancelSignal,
        ...(deps.shutdownSignal === undefined ? [] : [deps.shutdownSignal]),
      ])

      runServer = createRunServer({
        calls: {start: deps.startOpencode, stop: deps.stopOpencode},
        owner: workspaceTarget.owner,
        repo: workspaceTarget.repo,
        runId,
        isRunOwned: isRunOwnedByThisProcess,
        logger,
      })
      try {
        const started = await runServer.start(effectiveSignal)
        if (started.success === false) {
          if (started.error.kind === 'cancelled') {
            throw new RunCoreError('timeout', 'Run timed out: signal aborted while starting the server')
          }
          startFailure = started.error
          const cause = started.error.kind === 'start-refused' ? started.error.code : started.error.kind
          logger.warn({repo, runId, cause}, 'run: the workspace did not start the server')
          throw new RunCoreError(
            needsOperator(started.error) ? 'workspace-unavailable' : 'unreachable',
            `server start failed: ${cause}`,
          )
        }

        const client = attachOpencodeV2(attachUrl, attachToken, runId)
        const remainingBudgetMs = Math.max(0, runTimeoutMs - (Date.now() - runStartMs))

        // ── Approval coordinator — per-run, wired to the program-scoped registry ──
        const approvalDeadlineMs = computeApprovalDeadlineMs(remainingBudgetMs)

        // ── Approval transport selection ──────────────────────────────────────────
        //
        // The engine's onPending hook is the transport-neutral extension point.
        // When the request carries a `createApprovalOnPending` factory (e.g. a web
        // transport), the engine calls it with all engine-owned context and uses
        // the returned callback. When absent (the default for Discord), the engine
        // constructs the Discord approval transport.
        //
        // The factory shape ensures the web transport receives canonical directory,
        // deadline, runId/repo, registry, and postReply factory — without the
        // transport duplicating engine internals or using stale binding paths.
        //
        // AbortSignal.timeout(10_000) avoids the dangling-timer leak from the old
        // Promise.race approach. AbortSignal.timeout is self-cleaning.
        //
        // ── "Always" is scoped to this run ──────────────────────────────────────────────
        // Upstream stores an `always` beyond the run (a saved row for the whole project), so the gateway never sends it:
        // the reply factory downgrades it to `once`. The operator's Always becomes a grant in this run's own in-memory set instead, which the coordinator uses to answer later
        // matching asks from the run's owned sessions, and which is dropped on every terminal path (see the `finally`
        // below and the coordinator's `dispose`). Nothing here outlives the run, and no other run can read it.
        const runGrants = createRunGrants({logger, runId})
        const upstreamReplyFactory: PostReplyFactory = createPostReplyFactoryV2(client)
        const postReplyFactory = scopeAlwaysToRun(upstreamReplyFactory, runGrants)

        // ── Approval transport selection — resolved before coordinator creation ──────
        // `resolvedApprovalOnPending` is resolved first. If the factory throws, the outer
        // catch handles it; the inner try/finally (which calls coordinator.dispose) is never
        // entered, so there is no risk of accessing an uninitialized coordinator.
        const resolvedApprovalOnPending: (req: PermissionRequest) => void =
          request.createApprovalOnPending === undefined
            ? createDiscordApprovalOnPending({
                approvalRegistry,
                replySink,
                threadId,
                runId,
                onRegistered: deps.createApprovalOnRegistered?.({approvalRegistry, runId, repo}),
                directory: sessionDirectory,
                approvalDeadlineMs,
                onDeadlineSettled: async () => {
                  // markVisibleOutputSent AFTER the send succeeds so flush() still
                  // adds _(no output)_ if the send fails (user needs the fallback).
                  const deadlineResult = await replySink.send('thread', {
                    content: 'Approval timed out — the task could not continue.',
                  })
                  const dr = deadlineResult as {success?: boolean} | undefined
                  if (dr?.success === true) {
                    replySink.markVisibleOutputSent()
                  }
                },
                postReplyFactory,
                logger,
              })
            : request.createApprovalOnPending({
                approvalRegistry,
                directory: sessionDirectory,
                approvalDeadlineMs,
                runId,
                repo,
                replySink,
                postReplyFactory,
              })

        const coordinator = createPermissionCoordinator({
          logger,
          runGrants: {
            grants: runGrants,
            runId,
            // A covered ask is answered `once` (or `reject` when the run is ending) straight to upstream.
            answer: async (req, decision) =>
              upstreamReplyFactory(req.sessionID)(req.requestID, sessionDirectory, decision),
            // An ask already open in the approval UI settles through the registry's claim gate, so a click racing it
            // cannot double-answer.
            settleCovered: async req => approvalRegistry.autoApprove(req.requestID),
          },
          onPending: req => {
            // Awaiting-approval reaction — best-effort, fire-and-forget.
            // Replaces the working reaction with the awaiting-approval cue.
            // The reaction is set here (in the engine) because it's transport-neutral
            // state management; the Discord embed/button rendering is in the transport.
            statusSink.setReaction('awaiting-approval')
            // Delegate to the resolved approval transport for notification + registry wiring.
            resolvedApprovalOnPending(req)
            // Operator push — fire-and-forget, opt-in, and last so it can never
            // preempt the real approval transports above. No-op when push is disabled.
            // eslint-disable-next-line no-void
            void deps.operatorPushDispatcher?.dispatchApprovalPending(req.requestID, runId)
          },
          onReplied: event => {
            // Authoritative echo from OpenCode — let the registry render + cascade.
            approvalRegistry.confirmReply(event)
          },
          onDispose: sessionIDs => {
            // Coordinator is per-run; dispose only the sessions it owned — never other runs.
            // eslint-disable-next-line no-void
            void Promise.all(sessionIDs.map(async sid => approvalRegistry.disposeRun(sid, 'run ended')))
          },
        })

        // ── Question coordinator — per-run, wired to the program-scoped question registry ──
        // Effects come from the run's V2 client. The deadline is evaluated when a question is asked, from the budget
        // left then (not at run start), so a late question never outlives the hard abort. Scope
        // matches cancellation's: the Discord thread for Discord runs, the run id otherwise.
        // The open question forms of this run: V2 addresses a reply by session and form id, which the loop records here.
        const v2Forms = createFormDirectoryV2()
        const announceQuestion = deps.createQuestionOnRegistered?.({runId, repo, surface: request.surface, replySink})
        // Runs after the registry holds the question: surface announcement first, push last so a
        // push failure can never preempt the surfaces. Neither can throw into the coordinator.
        const buildQuestionOnRegistered = (): ((asked: QuestionAskedRequest) => void) => asked => {
          announceQuestion?.(asked)
          // Fire-and-forget; the dispatcher is fail-soft by contract, and a rejection is swallowed anyway.
          deps.operatorPushDispatcher?.dispatchQuestionPending?.(runId)?.catch(() => undefined)
        }
        const questionCoordinator =
          deps.questionRegistry === undefined
            ? undefined
            : createQuestionCoordinator({
                logger,
                registry: deps.questionRegistry,
                effects: createQuestionEffectsV2({client, forms: v2Forms}),
                scopeId: request.surface === 'discord' ? threadId : runId,
                runId,
                computeDeadlineMs: () =>
                  computeApprovalDeadlineMs(Math.max(0, runTimeoutMs - (Date.now() - runStartMs))),
                onRegistered: buildQuestionOnRegistered(),
              })

        try {
          await runOpenCodeCoreV2({
            client,
            forms: v2Forms,
            directory: sessionDirectory,
            promptText: promptTextWithProvenance,
            sink: replySink,
            signal: effectiveSignal,
            logger,
            runId,
            coordinator,
            questions: questionCoordinator,
            onHumanWaitTerminal: deps.requestGate?.onTerminal,
            approvalMode,
            inactivityTimeoutMs: runInactivityTimeoutMs,
            streamSilenceTimeoutMs: STREAM_SILENCE_TIMEOUT_MS,
            onActivity: (summary: string) => {
              statusSink.noteActivity(summary)
            },
            onBusy: (busy: boolean) => {
              statusSink.setBusy(busy)
            },
            onSessionTitle: request.onSessionTitle,
            ownershipLedger,
            onOwnershipChange: persistOwnership,
          })
        } finally {
          // Fail-closed: dispose any still-open coordinator entries so pending approvals
          // don't hang if the run ended (normally or via error) before they were settled.
          coordinator.dispose('run ended')
          // Every terminal path (success, failure, cancel, timeout, barrier, quarantine) leaves through here: the run's
          // grants go with it. Idempotent with the coordinator's own dispose, which drops them first inside the barrier.
          runGrants.drop()
          // Pending questions are rejected (ending the agent's turn) before the run releases its
          // resources. Bounded by the reject call's own timeout; never rejects.
          await questionCoordinator?.dispose('run ended')
          // Every terminal path below stops the heartbeat and writes the terminal record next: let the ownership
          // queue go idle first so none of its writes lands between those two.
          await settleOwnershipWrites()
        }
      } finally {
        // Every way out of the run passes here, before any terminal write: the heartbeat is still running, so an
        // unconfirmed stop can be held. A confirmed one is what makes the workspace quiet.
        serverStop = await runServer.stop()
      }

      // ── Succeeded reaction — best-effort, fire-and-forget ────────────────────────────────────
      // Replaces the working/awaiting reaction with the succeeded cue.
      statusSink.setReaction('succeeded')

      // ── session.idle received — transition to COMPLETED ──────────────────────────────────────

      // The answer stands whatever the stop said, but an unconfirmed one keeps the repo held.
      if (serverStop.confirmed === false) {
        quarantined = true
        markRunQuarantined(runId)
      } else {
        const stopResult = await heartbeat.stop()
        heartbeatStopped = true

        if (stopResult.success === true) {
          runEtag = stopResult.data.runEtag
          lockEtag = stopResult.data.lockEtag
        } else {
          lockEtag = stopResult.error.lockEtag
          runEtag = stopResult.error.runEtag
          logger.warn(
            {repo, runId, err: stopResult.error.message, tickPending: stopResult.error.tickPending},
            'run: heartbeat stop failed; using last known etags',
          )
        }
      }

      const completedResult = await transitionTerminal(
        'COMPLETED',
        runEtag,
        quarantined ? {detailsPatch: quarantineHoldPatch()} : undefined,
      )
      // Capture the COMPLETED state now so we can notify AFTER the final-answer flush.
      // The notify is deferred to guarantee the web sink's flush() → final output frame
      // is pushed before observe(terminalState) fans the terminal status frame (which
      // closes run subscribers). For Discord, the reorder is inert: Discord does not
      // observe these frames; its flush posts to the thread independently.
      let completedStateForNotify: RunState | undefined
      if (completedResult.success === false) {
        logger.error({repo, runId, err: completedResult.error.message}, 'run: transitionRun COMPLETED failed')
        // Non-fatal: continue to flush sink and release resources
      } else {
        completedStateForNotify = completedResult.data.state
      }

      // ── Status controller final-answer transition ─────────────────────────────────────────────
      // Append the deterministic provenance line BEFORE reading the buffer, so both branches
      // below (the in-place status edit AND the raw flush) carry the same text.
      // Get the buffered text BEFORE flush so the controller can decide whether to edit in place.
      // resolveToAnswer returns:
      //   'handled'   → controller edited the status message into the answer; skip sink flush.
      //   'delegated' → controller deleted the status (or typing-only); flush via sink as normal.
      appendProvenanceLineToBuffer()
      // In the buffer, so it reaches both transports with the answer.
      if (quarantined) replySink.append(`\n\n${isShutDown() ? UNCONFIRMED_ON_RESTART_REPLY : SERVER_UNCONFIRMED_REPLY}`)
      const finalText = replySink.buffered()
      const answerResult = await statusSink.resolveToAnswer(finalText)
      if (answerResult.transition === 'delegated') {
        await replySink.flush().catch((flushError: unknown) => {
          logger.warn({repo, runId, err: String(flushError)}, 'run: sink.flush failed in completed path')
        })
      }
      // 'handled': answer is already in the status message — do not flush (would double-post).

      // Push the COMPLETED state to the observation pipeline AFTER the final-answer flush.
      // This guarantees the web sink's final output frame is delivered before the terminal
      // status frame (which closes run subscribers). Best-effort, fire-and-forget.
      if (completedStateForNotify !== undefined) {
        notifyObserverBestEffort(deps, completedStateForNotify)
      }
      if (quarantined && runServer !== undefined) holdUntilServerStopped(runServer, lockEtag)
    } catch (execError: unknown) {
      // ── Error classification ───────────────────────────────────────────────

      const isCoreError = execError instanceof RunCoreError
      const isTimeout = isCoreError && execError.kind === 'timeout'
      const isInactivityTimeout = isCoreError && execError.kind === 'inactivity-timeout'
      const isDrainTimeout = isCoreError && execError.kind === 'drain-timeout'
      const isStreamEnded = isCoreError && execError.kind === 'stream-ended'
      const isReachability = isCoreError && (execError.kind === 'unreachable' || execError.kind === 'auth')
      const isCheckoutSubstituted = isCoreError && execError.kind === 'checkout-substituted'
      const isWorkspaceUnavailable = isCoreError && execError.kind === 'workspace-unavailable'
      const isEmptyPrompt = execError instanceof EmptyPromptError

      // ── Cancel classification — registry probe, NOT composite abort-reason inspection ──
      // AbortSignal.any([timeoutSignal, cancelSignal]) propagates whichever child fired
      // first; reading the composite signal's `.reason` to decide "was this a cancel" is
      // racy. The registry's own controller state is ground truth (see abort-registry.ts).
      const wasCancelled = abortRegistry.isAborted(runId)

      const loggedProviderFailureReason = extractProviderFailureReason(execError)

      logger.error(
        {
          repo,
          runId,
          kind: isCoreError ? execError.kind : 'unknown',
          // The closed reason is operator-safe fixed text, so it may be logged for correlation.
          ...(loggedProviderFailureReason === undefined ? {} : {providerFailureReason: loggedProviderFailureReason}),
          cancelled: wasCancelled,
          // The error NAME only: the message can quote prompt-bearing or provider text.
          err: execError instanceof Error ? execError.name : typeof execError,
        },
        wasCancelled === true ? 'run: execution aborted by operator cancel' : 'run: execution failed',
      )

      // A restart ended the run, whatever error that surfaced as. Read once, so the record and the reply agree.
      // An operator cancel keeps its own outcome.
      const wasShutDown = isShutDown()

      // A server only exists once the lock is held, so the etag is set whenever there is a stop to confirm.
      if (serverStop.confirmed === false && runServer !== undefined && lockEtag !== null) {
        // ── Quarantine path ─────────────────────────────────────────────────────────
        // The workspace could not confirm that the run's server stopped. Report failure, but
        // do NOT stop the heartbeat, release the lock or hand off the slot below — a live
        // writer may still be mutating the checkout. The heartbeat keeps renewing the lock
        // lease while `holdUntilServerStopped` retries. This is a failed run with an
        // additional unresolved condition, never a success.
        quarantined = true
        // Visible to `cancelRun` from here: the abort-registry entry goes in the `finally` below, and the FAILED write
        // that follows can fail, so neither the entry nor the record can tell a cancel this run is held.
        markRunQuarantined(runId)

        statusSink.setReaction('failed')

        const interrupted = wasShutDown && wasCancelled === false
        const quarantineFailureKind = interrupted ? undefined : extractRunCoreKind(execError)
        // failureKind and, for a provider failure, the wire reason: built once so the 412 retry below
        // (which reuses this patch) persists the reason exactly like the first attempt.
        const quarantineDetailsPatch: Record<string, unknown> = {
          ...quarantineHoldPatch(),
          ...(interrupted ? undefined : failureDetailsPatch(execError)),
        }
        // The heartbeat is deliberately still running here, so its ticks keep moving the stored ETag under this
        // write: the retrying helper re-reads and retries with a fresh one, so the quarantine flag is not silently
        // lost to a 412. Not `runEtag = result.data.etag`: no further conditional write follows on this path
        // (the hold reads its own fresh ETags). Capture the ETag fresh from that call's own result if a later write is
        // ever added.
        const quarantineResult = await transitionRetryingStaleEtag({
          config: coordinationConfig,
          identity,
          repo,
          runId,
          etag: runEtag,
          logger,
          attempt: async attemptEtag =>
            transitionRun(coordinationConfig, identity, repo, runId, 'FAILED', attemptEtag, coordLogger, {
              detailsPatch: quarantineDetailsPatch,
            }),
          ...TERMINAL_WRITE_RETRY,
          onLateCommit: written => {
            notifyObserverBestEffort(deps, written.state)
          },
        })
        let quarantineStateForNotify: RunState | undefined
        if (quarantineResult.success === false) {
          logger.error(
            {repo, runId, err: quarantineResult.error.message},
            'run: transitionRun FAILED (quarantine) failed — record may misrepresent this run as non-terminal; the bounded hold below still applies regardless',
          )
        } else {
          quarantineStateForNotify = quarantineResult.data.state
        }

        // Best-effort flush of partial output — mirrors the existing failure-path ordering.
        // Provenance line appended first so the buffer-only web transport still carries it.
        appendProvenanceLineToBuffer()
        await replySink.flush().catch((flushError: unknown) => {
          logger.warn({repo, runId, err: String(flushError)}, 'run: sink.flush failed in quarantine path')
        })

        if (quarantineStateForNotify !== undefined) {
          notifyObserverBestEffort(deps, quarantineStateForNotify)
        }
        // The operator is told whatever the write result.
        // eslint-disable-next-line no-void
        void deps.operatorPushDispatcher?.dispatchRunFailed(runId, toOperatorFailureKind(quarantineFailureKind))

        const quarantineMessage = withProvenanceLine(
          wasShutDown
            ? interrupted
              ? INTERRUPTED_UNCONFIRMED_REPLY
              : UNCONFIRMED_ON_RESTART_REPLY
            : startFailure === undefined
              ? SERVER_UNCONFIRMED_AFTER_FAILURE_REPLY
              : formatStartFailureReply(startFailure),
        )
        const quarantineReplyResult = await statusSink.resolveToFailure(quarantineMessage).catch((error: unknown) => {
          logger.warn(
            {repo, runId, err: String(error)},
            'run: statusController.resolveToFailure failed in quarantine path — delegating',
          )
          return {transition: 'delegated' as const}
        })
        if (quarantineReplyResult.transition === 'delegated') {
          const quarantineSendResult = await replySink.send('thread', {content: quarantineMessage})
          if (quarantineSendResult !== undefined) {
            const result = quarantineSendResult as {success?: boolean; error?: {message: string}}
            if (result.success === false && result.error !== undefined) {
              logger.warn({repo, runId, err: result.error.message}, 'run: failed to send quarantine reply to thread')
            }
          }
        }

        // Bounded hold — see QUARANTINE_HOLD_WINDOW_MS. Scheduled, not awaited: this run
        // settles promptly like any other failure.
        holdUntilServerStopped(runServer, lockEtag)
      } else if (wasCancelled === true) {
        // ── Operator-cancel settlement path ──────────────────────────────────────────
        // Distinct from the generic FAILED path below: settles CANCELLED, suppresses the
        // user-facing failure reply (the cancellation thread notice is the communication), and
        // still flushes partial output.

        // Replaces the working/awaiting reaction with the failed cue — no distinct
        // "cancelled" reaction exists yet; reusing 'failed' here is a UX nit, not a
        // correctness issue (the thread notice carries the real signal).
        statusSink.setReaction('failed')

        // heartbeat.stop() FIRST — its runEtag/lockEtag are the authoritative
        // conditional-write etags. A stale etag on the subsequent transitionRun/releaseLock
        // calls makes those conditional writes silently 412 (releaseLock) or fail the
        // transition; a 412'd lock release TTL-orphans the lock rather than failing loudly.
        // This ordering discipline mirrors the COMPLETED/FAILED paths above.
        if (heartbeatStopped === false) {
          const stopResult = await heartbeat.stop()
          heartbeatStopped = true
          if (stopResult.success === true) {
            runEtag = stopResult.data.runEtag
            lockEtag = stopResult.data.lockEtag
          } else {
            lockEtag = stopResult.error.lockEtag
            runEtag = stopResult.error.runEtag
            logger.warn(
              {repo, runId, err: stopResult.error.message, tickPending: stopResult.error.tickPending},
              'run: heartbeat stop failed on cancel path; using last known etags',
            )
          }
        }

        // Best-effort flush of partial output BEFORE the transition/observer notify —
        // mirrors the existing failure-path ordering so the user's streamed output is
        // never lost on cancel. Deliberately NOT appending the provenance line here:
        // cancel suppresses the user-facing failure reply entirely (see below) — there
        // is no "final reply" on this path to attach a starting-state line to, and this
        // flush is exactly the agent's pre-cancel partial output, unmodified.
        // `suppressEmptyNotice`: the cancellation notice already told the thread the run ended, so a
        // run cancelled with nothing streamed must not follow it with a `_(no output)_` placeholder.
        await replySink.flush({suppressEmptyNotice: true}).catch((flushError: unknown) => {
          logger.warn({repo, runId, err: String(flushError)}, 'run: sink.flush failed in cancel path')
        })

        // Transition to CANCELLED (best-effort) with the fresh heartbeat-stop etag.
        // Attribution: the abort-registry entry may carry `cancelledBy` metadata,
        // written by `cancelRun` alongside its `abort()` call. This is the
        // single writer of the CANCELLED transition, so reading it back here (rather
        // than a follow-up write from the orchestrator) keeps attribution atomic with
        // the phase write and avoids a second etag round-trip.
        const cancelledByMetadata = abortRegistry.getMetadata(runId)
        const cancelledOptions =
          cancelledByMetadata === undefined ? undefined : {detailsPatch: {cancelledBy: cancelledByMetadata}}
        const cancelledResult = await transitionTerminal('CANCELLED', runEtag, cancelledOptions)
        if (cancelledResult.success === false) {
          logger.error({repo, runId, err: cancelledResult.error.message}, 'run: transitionRun CANCELLED failed')

          // Fallback: leaving the run non-terminal (EXECUTING) with the lock about to be
          // released by the outer finally is an inconsistent state until the next recovery
          // sweep. Attempt a best-effort FAILED terminalization rather than leaving this to
          // recovery alone. The CANCELLED failure above is commonly a 412 on a stale etag —
          // reusing that same etag for the FAILED write would 412 again, so re-read the
          // run-state first to get a fresh etag and to detect whether a concurrent writer
          // already landed a terminal phase (in which case FAILED is an invalid transition
          // and no fallback write should be attempted).
          const reReadResult = await readCurrentRunStateWithEtag(deps, repo, runId)
          if (reReadResult === null) {
            logger.warn(
              {repo, runId},
              'run: CANCELLED transition failed and run-state re-read also failed — skipping FAILED fallback; recovery sweep will reconcile',
            )
          } else if (
            reReadResult.phase === 'COMPLETED' ||
            reReadResult.phase === 'FAILED' ||
            reReadResult.phase === 'CANCELLED'
          ) {
            logger.info(
              {repo, runId, phase: reReadResult.phase},
              'run: CANCELLED transition failed but a concurrent writer already terminalized the run — skipping FAILED fallback',
            )
          } else {
            // The cancel path was entered via the wasCancelled registry check; execError is
            // still the caught throw and is classified here for the rare CANCELLED→FAILED
            // fallback (usually an AbortError → no RunCoreError.kind → failureKind omitted).
            const fallbackFailureKind = extractRunCoreKind(execError)
            const fallbackDetailsPatch = failureDetailsPatch(execError)
            const fallbackOptions =
              fallbackDetailsPatch === undefined ? undefined : {detailsPatch: fallbackDetailsPatch}
            const failedFallbackResult = await transitionRun(
              coordinationConfig,
              identity,
              repo,
              runId,
              'FAILED',
              reReadResult.etag,
              coordLogger,
              fallbackOptions,
            )
            if (failedFallbackResult.success === false) {
              logger.error(
                {repo, runId, err: failedFallbackResult.error.message},
                'run: FAILED fallback after CANCELLED transition failure also failed — leaving for recovery sweep',
              )
            } else {
              logger.warn({repo, runId}, 'run: CANCELLED transition failed — fell back to FAILED terminalization')
              notifyObserverBestEffort(deps, failedFallbackResult.data.state)
              // eslint-disable-next-line no-void
              void deps.operatorPushDispatcher?.dispatchRunFailed(runId, toOperatorFailureKind(fallbackFailureKind))
            }
          }
        } else {
          notifyObserverBestEffort(deps, cancelledResult.data.state)
        }

        // Release lock with the heartbeat-stop lockEtag via the existing ownership-checked
        // release path (outer finally, below) — no separate release call here; lockEtag
        // was already updated above so the outer finally's releaseLock uses the fresh value.

        // Suppress the user-facing failure reply for operator-initiated cancels — no
        // "task failed" message to the thread. The cancellation notice is posted separately.
        // Log instead so the suppression is observable in gateway logs.
        logger.info({repo, runId}, 'run: cancelled — suppressing user-facing failure reply')
      } else {
        // ── Failed reaction — best-effort, fire-and-forget ────────────────────────────────────────
        // Replaces the working/awaiting reaction with the failed cue.
        statusSink.setReaction('failed')

        // Stop heartbeat (best-effort) if not already stopped
        if (heartbeatStopped === false) {
          const stopResult = await heartbeat.stop()
          heartbeatStopped = true
          if (stopResult.success === true) {
            runEtag = stopResult.data.runEtag
            lockEtag = stopResult.data.lockEtag
          } else {
            lockEtag = stopResult.error.lockEtag
            runEtag = stopResult.error.runEtag
            logger.warn(
              {repo, runId, err: stopResult.error.message, tickPending: stopResult.error.tickPending},
              'run: heartbeat stop failed; using last known etags',
            )
          }
        }

        // Transition to FAILED (best-effort), carrying the classified failure kind
        // atomically with the phase write so the operator projections can read it back.
        // A shutdown surfaces as a timeout or a lost server, which the record must not claim: like startup recovery, say
        // nothing.
        const inFlightFailureKind = wasShutDown ? undefined : extractRunCoreKind(execError)
        const inFlightDetailsPatch = wasShutDown ? undefined : failureDetailsPatch(execError)
        const inFlightFailedOptions =
          inFlightDetailsPatch === undefined ? undefined : {detailsPatch: inFlightDetailsPatch}
        const failedResult = await transitionTerminal('FAILED', runEtag, inFlightFailedOptions)
        // Capture the FAILED state now so we can notify AFTER the partial-output flush.
        // The notify is deferred to guarantee the web sink's flush() → final output frame
        // is pushed before observe(terminalState) fans the terminal status frame (which
        // closes run subscribers). For Discord, the reorder is inert.
        let failedStateForNotify: RunState | undefined
        if (failedResult.success === false) {
          logger.error({repo, runId, err: failedResult.error.message}, 'run: transitionRun FAILED failed')
        } else {
          failedStateForNotify = failedResult.data.state
        }

        // Flush partial output (best-effort) so the user sees whatever streamed before the failure.
        // Wrapped in its own try/catch so a flush failure does not mask the original error.
        // Deliberately NOT appending the provenance line into this buffer: the real
        // DiscordStreamSink (and this flow's own test doubles) set `hasVisibleOutput()`
        // as a SIDE EFFECT of THIS flush succeeding — appending a code-generated line
        // here would make every failure look like it "posted updates above" even when
        // the agent produced nothing. The provenance line is still delivered on this
        // path via `withProvenanceLine(userMessage)` below (Discord's resolveToFailure/
        // send channel).
        // The failure reply below tells the thread what happened, so an empty buffer posts no `_(no output)_` (#2119).
        await replySink.flush({suppressEmptyNotice: true}).catch((flushError: unknown) => {
          logger.warn({repo, runId, err: String(flushError)}, 'run: sink.flush failed in error path')
        })

        // Push the FAILED state to the observation pipeline AFTER the partial-output flush.
        // This guarantees the web sink's final output frame is delivered before the terminal
        // status frame (which closes run subscribers). Best-effort, fire-and-forget.
        if (failedStateForNotify !== undefined) {
          notifyObserverBestEffort(deps, failedStateForNotify)
        }
        // The write can take up to ~32 s with its retries; an operator cancel that landed meanwhile owns the user's
        // message, so the failure reply and push are skipped (the cancel notice is the user's message).
        const cancelledDuringFailedWrite = abortRegistry.isAborted(runId)
        if (cancelledDuringFailedWrite) {
          logger.info({repo, runId}, 'run: operator cancel landed during the FAILED write — skipping the failure reply')
        } else {
          // The operator is told whatever the write result: the record is the sweep's to repair, the failure is real.
          // eslint-disable-next-line no-void
          void deps.operatorPushDispatcher?.dispatchRunFailed(runId, toOperatorFailureKind(inFlightFailureKind))
        }

        if (cancelledDuringFailedWrite === false) {
          // Coarse user message — no internal detail
          const timeoutDuration = formatTimeoutDuration(runTimeoutMs)
          const inactivityDuration = formatTimeoutDuration(runInactivityTimeoutMs)
          const hasVisibleOutput = replySink.hasVisibleOutput() === true
          // What ended the server, or kept it from starting, explains the failure better than its error kind.
          const serverMessage = wasShutDown
            ? INTERRUPTED_BY_SHUTDOWN_REPLY
            : startFailure === undefined
              ? serverStop.exited
                ? hasVisibleOutput === true
                  ? SERVER_EXITED_AFTER_OUTPUT_REPLY
                  : SERVER_EXITED_REPLY
                : undefined
              : formatStartFailureReply(startFailure)
          const userMessage = withProvenanceLine(
            serverMessage ??
              (isTimeout === true
                ? hasVisibleOutput === true
                  ? `The task reached the ${timeoutDuration} time limit after posting updates above. Start a new @fro-bot request with what to do next and include any needed context from the output above.`
                  : `The task reached the ${timeoutDuration} time limit. Please try again.`
                : isInactivityTimeout === true
                  ? hasVisibleOutput === true
                    ? `The task stopped producing output for ${inactivityDuration} after posting updates above. Start a new @fro-bot request with what to do next and include any needed context from the output above.`
                    : `The task stopped producing output for ${inactivityDuration}. Please try again.`
                  : isDrainTimeout === true
                    ? hasVisibleOutput === true
                      ? `The task's background work did not finish within the ${timeoutDuration} time limit and was cancelled. Start a new @fro-bot request with what to do next and include any needed context from the output above.`
                      : `The task's background work did not finish within the ${timeoutDuration} time limit and was cancelled. Please try again.`
                    : isCheckoutSubstituted === true
                      ? "The workspace checkout doesn't match this repository. An operator needs to look at it before this can continue."
                      : isWorkspaceUnavailable === true
                        ? 'The workspace could not prepare this repository. An operator needs to look at it before this can continue.'
                        : isReachability === true
                          ? 'The workspace is not reachable right now. Please try again later.'
                          : isEmptyPrompt === true
                            ? 'Nothing to do — please include a task in your message.'
                            : isStreamEnded === true
                              ? 'The task stream closed unexpectedly. Please try again.'
                              : 'The task failed. Please try again.'),
          )

          // ── Status controller failure transition ──────────────────────────────────────────────────
          // resolveToFailure returns:
          //   'handled'   → controller edited the status message into the failure note; skip sendMessage.
          //   'delegated' → no status to edit (or typing-only); post via sendMessage as normal.
          // Never both — single owner for the failure message.
          const failureResult = await statusSink.resolveToFailure(userMessage).catch((error: unknown) => {
            logger.warn({repo, runId, err: String(error)}, 'run: statusController.resolveToFailure failed — delegating')
            return {transition: 'delegated' as const}
          })
          if (failureResult.transition === 'delegated') {
            const failureSendResult = await replySink.send('thread', {content: userMessage})
            if (failureSendResult !== undefined) {
              const result = failureSendResult as {success?: boolean; error?: {message: string}}
              if (result.success === false && result.error !== undefined) {
                logger.warn({repo, runId, err: result.error.message}, 'run: failed to send error reply to thread')
              }
            }
          }
        }
      }
    } finally {
      // Delete the abort-registry entry unconditionally — the run is settling one way or
      // another (COMPLETED/FAILED/CANCELLED). Prevents leaking registry entries; a stray
      // abort() call after this point becomes the documented unknown-runId no-op.
      abortRegistry.delete(runId)

      // Stop heartbeat if not yet stopped (defensive — should not normally happen).
      // SKIPPED when quarantined: the lease must keep renewing so the reservation cannot
      // silently lapse via TTL expiry while owned background work is still unconfirmed.
      if (quarantined === false && heartbeatStopped === false) {
        const stopped = await heartbeat.stop().catch(() => null)
        if (stopped !== null) {
          lockEtag = stopped.success === true ? stopped.data.lockEtag : stopped.error.lockEtag
        }
      }

      // Dispose status controller — guaranteed cleanup of typing interval and debounce timer.
      // Must run in finally so timers never leak regardless of success or failure. Unrelated
      // to the resource claim (lock/heartbeat/slot), so this runs even when quarantined.
      await statusSink.dispose().catch((error: unknown) => {
        logger.warn({repo, runId, err: String(error)}, 'run: statusController.dispose failed')
      })

      // Release lock (best-effort) — SKIPPED when quarantined: the server is not confirmed stopped, so the hold
      // keeps the lock until it is.
      if (quarantined === true) {
        logger.warn({repo, runId}, 'run: quarantined — lock retained, heartbeat left running')
      } else {
        await releaseRunLock(deps, repo, runId, lockEtag, acquisitionToken)
      }
    }
  } catch (gateError: unknown) {
    // ── Dual-finally: terminalize on thrown errors in the pre-ACK gate section ──────────────
    // If a gate THROWS (not just returns) before the ACK transition succeeds, the run is still
    // PENDING and must be terminalized to FAILED. The explicit-return paths already call
    // failAdmittedRun before returning, so they never reach this catch.
    // Once preAckCompleted is true (ACK succeeded), the existing EXECUTING catch owns FAILED.
    if (preAckCompleted === false) {
      logger.error(
        {repo, runId, err: toErrorMessage(gateError)},
        'run: pre-ACK gate threw — terminalizing admitted run to FAILED',
      )
      await failAdmittedRun(deps, repo, runId, task.adoptionEtag)
      // Release the lock if it was acquired before the throw (best-effort — never let cleanup throw).
      if (lockEtag !== null) {
        await releaseLock(coordinationConfig, repo, lockEtag, coordLogger).catch((error: unknown) => {
          logger.warn(
            {repo, runId, err: String(error)},
            'run: releaseLock failed in dual-finally catch — lock will expire via TTL',
          )
        })
      }
    }
    throw gateError
  } finally {
    // The run is over for the sweep's purposes: every terminal write above has finished. A quarantined run stays live
    // through its hold; `scheduleQuarantineRelease` ends it after the deferred heartbeat stop.
    if (quarantined === false) {
      markRunEnded(runId)
    }

    // ── Atomic handoff — replaces bare concurrency.release ──────────────────
    //
    // While the channel slot is still held, attempt to drain the next queued task.
    // If a task is waiting → start it on the held slot (no release/re-acquire gap).
    // If the queue is empty → release the slot now.
    //
    // This closes the free-slot window: there is NO moment where tryAcquire could
    // return 'ok' for a channel that still has pending/handing-off work.
    //
    // Shutdown gate: if shutdown has been requested, skip the handoff and release
    // the slot immediately. The in-memory queue is lossy by design (documented in
    // AGENTS.md); dropping pending tasks on graceful shutdown matches that contract.
    // This is consistent with the messageCreate guard in program.ts that refuses
    // new mentions once isShuttingDown() returns true.
    //
    // The handed-off executeWorkOnHeldSlot is fire-and-forget from this run's perspective so
    // cleanup completes, but its own outer finally runs the same handoff/release
    // logic — so the chain continues and a thrown handoff still releases.
    //
    // Quarantine gate: a quarantined run's background work could not be confirmed
    // stopped — the resource claim (lock, held via the still-running heartbeat, and
    // this concurrency slot) must be retained, never released or handed off, even on
    // shutdown. Capacity staying unavailable past the execution deadline is the
    // accepted cost of never handing a live-writer workspace to the next run.
    if (quarantined === true) {
      logger.warn(
        {channelId, repo, runId},
        'run: quarantined — concurrency slot retained, no hand-off to the next queued task',
      )
    } else if (deps.isShuttingDown?.() === true) {
      // Shutdown in progress — drop pending queued tasks; release the slot.
      //
      // Queued tasks that are dropped here each have an admitted PENDING run-state
      // (created in launchWork). These PENDING records are NOT terminalized here
      // because the queue has no drain loop on shutdown — tasks are abandoned
      // in-memory and the ChannelQueue is not iterated. The recovery sweep
      // (recoverStaleRuns / findStaleRuns) will terminalize these orphan PENDING
      // records on next boot, once they age past the staleness threshold. This is
      // the correct backstop: adding a per-task drain here would require iterating
      // all channels and all queued tasks across the queue, which is complex and
      // fragile. The freshness window in findStaleRuns ensures a just-admitted
      // PENDING is not killed prematurely.
      try {
        concurrency.release(channelId)
      } catch (releaseError: unknown) {
        logger.warn(
          {channelId, err: toErrorMessage(releaseError)},
          'run: concurrency.release threw during shutdown — slot may leak',
        )
      }
    } else {
      const nextTask = queue.takeNext(channelId)
      if (nextTask === undefined) {
        // Queue is empty — release the slot now.
        try {
          concurrency.release(channelId)
        } catch (releaseError: unknown) {
          logger.warn({channelId, err: toErrorMessage(releaseError)}, 'run: concurrency.release threw — slot may leak')
        }
      } else {
        // Slot ownership transfers to the next run — do NOT call concurrency.release.
        // eslint-disable-next-line no-void
        void startRunOnHeldSlot(nextTask, 'run: handoff startRun failed')
      }
    }
  }
}

const AT_CAPACITY_REPLY = 'fro-bot is at capacity right now — please try again shortly.'

/**
 * Start the oldest queued task of a channel that has no run. A run that ends hands over to its queue itself; this covers
 * what it cannot see: admission writes the run record between finding the channel busy and queueing the task, and the
 * run ahead can end, or fail to be admitted, in that gap.
 *
 * `cap`: the channel has no run and no slot is free, so nothing will ever drain its queue.
 */
function startQueuedIfIdle(
  deps: RunMentionDeps,
  channelId: string,
):
  | {readonly kind: 'started'; readonly runId: string; readonly runPromise: Promise<void>}
  | {readonly kind: 'none' | 'cap'} {
  const {concurrency, queue} = deps
  if (deps.isShuttingDown?.() === true || queue.pendingCount(channelId) === 0) return {kind: 'none'}
  const slot = concurrency.tryAcquire(channelId)
  if (slot !== 'ok') return {kind: slot === 'cap' ? 'cap' : 'none'}
  const next = queue.takeNext(channelId)
  if (next === undefined) {
    concurrency.release(channelId)
    return {kind: 'none'}
  }
  return {kind: 'started', runId: next.runId, runPromise: startRunOnHeldSlot(next, 'run: queued startRun failed')}
}

// ---------------------------------------------------------------------------
// launchWork — the public, queue-and-cap-preserving front door
// ---------------------------------------------------------------------------

/**
 * Public front door for launching a unit of work.
 *
 * Transport-agnostic: accepts a `LaunchWorkRequest` with pre-constructed
 * `StatusSink` and `ReplySink` implementations. The Discord adapter
 * (`runMention`) calls this after mapping a Discord `Message` → `LaunchWorkRequest`.
 * A future web adapter will call this directly.
 *
 * Enforces the per-channel FIFO queue and global concurrency cap. A future
 * web caller goes through THIS and cannot bypass the queue/cap.
 *
 * Decides whether to run immediately or enqueue, in this order:
 * 1. Empty-prompt guard — returns `{accepted:false,'empty-prompt'}` before any admission.
 * 2. Decide disposition FIRST (without admitting):
 *    - `'cap'` (no slot AND queue full) → capacity reply, return `{accepted:false,'cap'}`, NO createRun. The one
 *      exception is a queued task whose run ahead ended during admission with no slot left (`startQueuedIfIdle`).
 * 3. For accepted dispositions (queued or immediate), run the fail-closed admission block:
 *    `createRun(PENDING)` → `runIndex.register` → `notifyObserver(PENDING)`.
 *    If anything after `createRun` throws, terminalize to FAILED before propagating.
 * 4. Disposition:
 *    - Queued → `enqueue(task{runId, adoptionEtag})`; return `{accepted:true, runId}`.
 *    - Immediate → start it in the in-flight set (`startRunOnHeldSlot`); return `{accepted:true, runId}`.
 *
 * Hard invariants:
 * - `'cap'` is TERMINAL — no queue and no retry, and a `'cap'` decided before admission makes no `createRun`.
 * - Internal identifiers (lock etags, holder IDs, workspace URLs, run IDs,
 *   raw errors) are logged but NEVER posted to the transport.
 * - Bearer token (`attachToken`) is never logged.
 * - Exactly ONE `createRun` per admitted run (ifNoneMatch:'*' preserved).
 *
 * @param request - Transport-neutral engine input (prompt, sinks, binding, identity).
 * @param deps - Runtime dependencies (concurrency, queue, coordination config, etc.).
 * @returns `LaunchAdmission` — the admission decision, resolved before the run completes.
 */
export async function launchWork(request: LaunchWorkRequest, deps: RunMentionDeps): Promise<LaunchAdmission> {
  const {concurrency, queue, coordinationConfig, identity, logger} = deps
  const channelId = request.channelId
  const binding = request.binding
  const repo = `${binding.owner}/${binding.repo}`
  const coordLogger = toRuntimeLogger(logger)

  // ── Empty-prompt front-door guard ────────────────────────────────────────────
  // Fail fast before any queue/concurrency/lock/run-state work.
  // The Discord adapter already strips the mention and checks for empty before
  // calling launchWork, but this guard ensures any future caller (e.g. a web
  // transport) cannot enter the engine with an empty prompt and hit the late
  // EmptyPromptError path (which would churn thread/lock/run-state before failing).
  //
  // Note: this is NOT the only gate. buildDiscordPrompt independently re-strips
  // leading mentions via botUserId and throws EmptyPromptError for the
  // non-leading-mention edge case. Both checks are intentional and complementary.
  if (request.promptText.trim().length === 0) {
    await request.replySink.send('source', {content: 'Nothing to do — please include a task in your message.'})
    return {accepted: false, reason: 'empty-prompt'}
  }

  // ── Persistence bound (opt-in callers only) ──────────────────────────────────
  // This is the boundary that writes the prompt to the run record, so it enforces the contract bound itself
  // even if a caller skipped its own check. Discord and other callers do not opt in and are unaffected.
  // No sink is notified: the prompt is operator-authored and stays out of replies.
  if (request.persistOperatorPrompt === true && request.promptText.length > OPERATOR_LAUNCH_PROMPT_MAX_LENGTH) {
    return {accepted: false, reason: OPERATOR_LAUNCH_PROMPT_TOO_LONG}
  }

  // ── Decide disposition FIRST (before admitting) ──────────────────────────────
  // The FIFO gate and concurrency cap determine disposition without creating any run-state.
  // Only after we know the run will be accepted do we run the admission block.

  // ── FIFO gate: if pending work exists, enqueue without consulting tryAcquire ──
  // A new request must never leapfrog older queued work, even if a slot is free.
  // Only the handoff paths, and `startQueuedIfIdle` when a channel has no run, may start the next task.
  const hasPending = queue.pendingCount(channelId) > 0

  // ── Concurrency cap + per-channel in-flight guard ──────────────────────────
  // Only consult tryAcquire when there is no pending work (FIFO gate takes priority).
  const slotResult = hasPending === false ? concurrency.tryAcquire(channelId) : 'busy'

  if (slotResult === 'cap') {
    // Hard capacity reject — non-admitted, no createRun.
    await request.replySink.send('source', {content: AT_CAPACITY_REPLY})
    return {accepted: false, reason: 'cap'}
  }

  // ── Admission block (fail-closed) ────────────────────────────────────────────
  // For both queued and immediate dispositions, admit the run now:
  //   1. createRun(PENDING) — single creator, ifNoneMatch:'*'
  //   2. runIndex.register — best-effort index entry
  //   3. notifyObserver(PENDING) — SSE shows 'queued'
  // If anything after createRun throws, terminalize to FAILED before propagating.

  const runId = request.runId !== undefined && request.runId !== '' ? request.runId : crypto.randomUUID()
  const now = new Date().toISOString()

  const initialRunState = {
    run_id: runId,
    surface: request.surface,
    thread_id: '', // thread not yet created at admission time; updated after threadFactory runs
    entity_ref: repo,
    phase: 'PENDING' as const,
    started_at: now,
    last_heartbeat: now,
    holder_id: identity,
    details: {
      channelId,
      owner: binding.owner,
      repo: binding.repo,
      // The operator's text exactly as submitted — never the built prompt or the provenance-wrapped text.
      ...(request.persistOperatorPrompt === true ? {[OPERATOR_PROMPT_DETAILS_KEY]: request.promptText} : {}),
    },
  }

  const createResult = await createRun(coordinationConfig, identity, repo, initialRunState, coordLogger)
  if (createResult.success === false) {
    // The error NAME only: the record being written carries the operator's prompt, and an adapter error
    // can echo request text.
    logger.error({repo, runId, err: createResult.error.name}, 'run: createRun failed during admission')
    await request.replySink.send('source', {content: 'Could not start the task — please try again.'})
    // Capacity was acquired (slotResult === 'ok') — release it since we're not proceeding.
    if (slotResult === 'ok') {
      concurrency.release(channelId)
      startQueuedIfIdle(deps, channelId)
    }
    // createRun failed — no run-state to terminalize; just reject admission.
    // The adapter message can quote the record being written (it carries the operator's prompt), so the thrown
    // message names the error type only and no `cause` is attached.
    throw new Error(`createRun failed: ${createResult.error.name}`)
  }

  const adoptionEtag = createResult.data.etag

  // Fail-closed: if register or notifyObserver throws after createRun succeeds,
  // terminalize the just-created run to FAILED so it is never orphaned as PENDING.
  try {
    // Register the run in the server-owned index so privileged routes can resolve
    // runId → {repo, surface} without trusting client-supplied owner/repo.
    // Best-effort: index is optional and register() is synchronous — never blocks execution.
    deps.runIndex?.register(runId, {repo, surface: request.surface, startedAt: now})

    // Notify the observation pipeline of the initial PENDING state.
    // Fire-and-forget: neither a sync throw nor an async rejection must abort admission.
    notifyObserverBestEffort(deps, initialRunState)
  } catch (admissionError: unknown) {
    // Fail-closed: terminalize the run to FAILED before propagating.
    logger.error(
      {repo, runId, err: admissionError instanceof Error ? admissionError.name : typeof admissionError},
      'run: admission block threw after createRun — terminalizing to FAILED',
    )
    await failAdmittedRun(deps, repo, runId, adoptionEtag)
    // Release the slot if we acquired it.
    if (slotResult === 'ok') {
      concurrency.release(channelId)
      startQueuedIfIdle(deps, channelId)
    }
    throw admissionError
  }

  // ── Dispatch based on disposition ────────────────────────────────────────────

  const task: RunTask = {request, deps, runId, adoptionEtag}

  if (slotResult === 'ok') {
    // Immediate path — slot already acquired. The in-flight set owns the promise; launchWork returns admission early.
    //
    // runPromise is also returned in the LaunchAdmission result so callers that need
    // to await the full run (e.g. the Discord adapter for backward compatibility) can
    // do so without polling the in-flight set. The web launch route ignores it.
    const runPromise = startRunOnHeldSlot(task, 'run: immediate executeWorkOnHeldSlot failed')
    return {accepted: true, runId, runPromise}
  }

  // Queued path (slotResult === 'busy' or hasPending was true).
  // The slot was NOT acquired (tryAcquire returned 'busy' or was skipped due to FIFO gate).
  const enqueueResult = queue.enqueue(channelId, task)

  if (enqueueResult === 'full') {
    // Queue is full — the just-admitted PENDING run-state is now orphaned.
    // Terminalize it to FAILED so the recovery sweep never sees it as a ghost.
    logger.warn({repo, runId, channelId}, 'run: queue full after admission — terminalizing PENDING to FAILED')
    await failAdmittedRun(deps, repo, runId, adoptionEtag)
    await request.replySink.send('source', {
      content: 'The queue is full for this channel — please wait for pending tasks to complete.',
    })
    return {accepted: false, reason: 'queue-full'}
  }

  // The run this was queued behind may be gone. Checked before any await, so nothing changes in between.
  const drained = startQueuedIfIdle(deps, channelId)
  if (drained.kind === 'started' && drained.runId === runId) {
    return {accepted: true, runId, runPromise: drained.runPromise}
  }
  if (drained.kind === 'cap') {
    // Another channel took the slot: take the task back rather than leave it where no run will come for it.
    queue.removeBy(channelId, queued => queued.runId === runId)
    await failAdmittedRun(deps, repo, runId, adoptionEtag)
    await request.replySink.send('source', {content: AT_CAPACITY_REPLY})
    return {accepted: false, reason: 'cap'}
  }

  await ackEnqueueResult(request, enqueueResult)
  return {accepted: true, runId}
}

// ---------------------------------------------------------------------------
// notifyObserverBestEffort — fire-and-forget observer notification
// ---------------------------------------------------------------------------

/**
 * The error NAME for a log line. The observer receives the run record, which carries the operator's prompt for a
 * web launch, so an error from it can quote that record in its message and `String(error)` would log it.
 */
function errorNameOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

/**
 * Notify the observation pipeline of a run-state transition.
 * Fire-and-forget: neither a sync throw nor an async rejection must abort the caller.
 */
function notifyObserverBestEffort(deps: RunMentionDeps, state: RunState): void {
  const logger = deps.logger
  try {
    deps.runObserver?.observe(state)?.catch((error: unknown) => {
      logger.warn({err: errorNameOf(error)}, 'run: runObserver.observe failed')
    })
  } catch (observeError: unknown) {
    logger.warn({err: errorNameOf(observeError)}, 'run: runObserver.observe threw — continuing (best-effort)')
  }
}

// ---------------------------------------------------------------------------
// failAdmittedRun — terminalize an admitted run to FAILED (best-effort)
// ---------------------------------------------------------------------------

/**
 * Terminalize an admitted run to FAILED.
 *
 * Used by the fail-closed admission block when register/observer throws after
 * `createRun` succeeds, and by the `executeWorkOnHeldSlot` early-abort gates.
 *
 * Uses the provided etag (the latest known etag for this run). Best-effort:
 * a failure to transition is logged but not propagated — the caller's error
 * takes precedence.
 *
 * `failureKind`, when provided, is persisted as `details.failureKind` on the
 * FAILED transition — used by the workspace-startup gates (clone/readyz) so
 * the operator projection can surface `workspace-unreachable`. Omitted for
 * all other pre-ACK failure paths (contention, transport, admission races).
 */
async function failAdmittedRun(
  deps: RunMentionDeps,
  repo: string,
  runId: string,
  currentEtag: string,
  failureKind?: string,
): Promise<void> {
  const {coordinationConfig, identity, logger} = deps
  const coordLogger = toRuntimeLogger(logger)
  const failResult = await transitionRun(
    coordinationConfig,
    identity,
    repo,
    runId,
    'FAILED',
    currentEtag,
    coordLogger,
    failureKind === undefined ? undefined : {detailsPatch: {failureKind}},
  )
  if (failResult.success === false) {
    logger.error({repo, runId, err: failResult.error.message}, 'run: failAdmittedRun — transitionRun FAILED failed')
  } else {
    notifyObserverBestEffort(deps, failResult.data.state)
  }
}

// ---------------------------------------------------------------------------
// ackEnqueueResult — send the appropriate ephemeral ack for an enqueue result
// ---------------------------------------------------------------------------

/**
 * Send the appropriate ephemeral ack for an enqueue result.
 * Centralises the two reply strings so they live in exactly one place.
 */
async function ackEnqueueResult(request: LaunchWorkRequest, result: 'queued' | 'full'): Promise<void> {
  if (result === 'queued') {
    await request.replySink.send('source', {content: "Queued — I'll start this when the current task finishes."})
  } else {
    await request.replySink.send('source', {
      content: 'The queue is full for this channel — please wait for pending tasks to complete.',
    })
  }
}

// ---------------------------------------------------------------------------
// runMention — thin Discord adapter
// ---------------------------------------------------------------------------

/**
 * Thin Discord adapter for mention-triggered runs.
 *
 * Maps a Discord `Message` → `LaunchWorkRequest` and calls `launchWork`.
 * This is the ONLY place in the codebase that touches a raw Discord `Message`
 * for execution purposes — the engine (`launchWork`/`executeWorkOnHeldSlot`)
 * is fully transport-neutral.
 *
 * ## Adapter responsibilities
 *
 * 1. **Empty-prompt fail-fast:** strips the bot mention from `message.content`
 *    via `botUserId`. If the result is empty, replies on the SOURCE message
 *    (not a thread) and returns immediately — no thread created, no lock
 *    acquired, no run-state written.
 *
 * 2. **Pre-thread acks:** cap/queue acks go to the source message via
 *    `sendMessage(message, ...)` before a thread exists.
 *
 * 3. **Thread factory:** provides a `threadFactory` on the `LaunchWorkRequest`
 *    that the engine calls after `readyz` passes (before lock).
 *    The factory creates the Discord thread, initializes the real
 *    `StatusSink`/`ReplySink` implementations (wrapping `createStatusController`
 *    and `createDiscordStreamSink`), and returns the thread ID.
 *    Thread creation is triggered by the engine at the correct pipeline stage
 *    but the Discord call is owned entirely by this adapter.
 *
 * 4. **Deferred proxy sinks:** before the thread exists, the proxy sinks route
 *    `send('source', ...)` to the source message and no-op everything else.
 *    After `threadFactory` runs, the real sinks take over.
 *
 * ## Hard invariants
 *
 * - `'cap'` is TERMINAL — no queue, no retry.
 * - Internal identifiers (lock etags, holder IDs, workspace URLs, run IDs,
 *   raw errors) are logged but NEVER posted to Discord.
 * - Bearer token (`attachToken`) is never logged.
 * - Every Discord send uses `allowedMentions: {parse: []}` (enforced by `io.ts`).
 */
export async function runMention(message: Message, binding: RepoBinding, deps: RunMentionDeps): Promise<void> {
  const {logger, botUserId} = deps
  const channelId = message.channel.id

  // ── Empty-prompt fail-fast ────────────────────────────────────────────────
  // Strip the bot mention from the message content. If the result is empty,
  // fail fast BEFORE thread/lock/run-state — reply on the source message.
  // This avoids the late EmptyPromptError path (which surfaced in-thread after
  // thread creation and lock acquisition) for the common bare-mention case.
  const mentionPattern = new RegExp(`<@!?${botUserId}>`, 'g')
  const strippedPrompt = message.content.replace(mentionPattern, '').trim()
  if (strippedPrompt.length === 0) {
    await sendMessage(message, {content: 'Nothing to do — please include a task in your message.'}, logger)
    return
  }

  // ── Deferred proxy sinks ──────────────────────────────────────────────────
  // Before the thread exists, proxy sinks route 'source' sends to the message
  // and no-op everything else. After threadFactory runs, real sinks take over.
  let realStatusSink: StatusSink | null = null
  let realReplySink: ReplySink | null = null
  let setThreadTitle: ((title: string) => void) | null = null

  const statusSink: StatusSink = {
    noteActivity: (summary: string) => {
      realStatusSink?.noteActivity(summary)
    },
    setBusy: (busy: boolean) => {
      realStatusSink?.setBusy(busy)
    },
    resolveToAnswer: async (text: string) => {
      if (realStatusSink !== null) return realStatusSink.resolveToAnswer(text)
      return {transition: 'delegated' as const}
    },
    resolveToFailure: async (note: string) => {
      if (realStatusSink !== null) return realStatusSink.resolveToFailure(note)
      return {transition: 'delegated' as const}
    },
    dispose: async () => {
      if (realStatusSink !== null) await realStatusSink.dispose()
    },
    setReaction: state => {
      // eslint-disable-next-line no-void
      void setRunReaction(message, state, logger)
    },
  }

  const replySink: ReplySink = {
    send: async (target, options) => {
      if (target === 'source') return sendMessage(message, options, logger)
      if (realReplySink !== null) return realReplySink.send(target, options)
      return undefined
    },
    append: (text: string) => {
      realReplySink?.append(text)
    },
    flush: async options => {
      if (realReplySink !== null) return realReplySink.flush(options)
      return undefined
    },
    buffered: () => realReplySink?.buffered() ?? '',
    hasVisibleOutput: () => realReplySink?.hasVisibleOutput() ?? false,
    markVisibleOutputSent: () => {
      realReplySink?.markVisibleOutputSent()
    },
    markVisibleOutputPending: () => {
      if (realReplySink !== null) return realReplySink.markVisibleOutputPending()
      return (_delivered: boolean) => {
        /* no-op settle handle — thread not yet created */
      }
    },
  }

  // ── Thread factory ────────────────────────────────────────────────────────
  // Called by the engine after readyz passes, before lock acquisition.
  // Creates the Discord thread, initializes real sinks, returns the thread ID.
  // The engine never imports Discord types — it only calls this opaque factory.
  const threadFactory: LaunchWorkRequest['threadFactory'] = async () => {
    let rawThread: Awaited<ReturnType<Message['startThread']>>
    const createdName = `fro-bot: ${binding.repo}`
    try {
      rawThread = await message.startThread({name: createdName})
    } catch (threadError) {
      return {ok: false, error: String(threadError)}
    }

    const thread: SinkThread = rawThread
    setThreadTitle = createThreadTitler({thread: rawThread, createdName, logger})

    // Initialize real StatusSink wrapping createStatusController
    const statusController = createStatusController({
      thread: rawThread,
      mode: deps.statusMode,
      logger,
    })
    realStatusSink = {
      noteActivity: (summary: string) => statusController.noteActivity(summary),
      setBusy: (busy: boolean) => statusController.setBusy(busy),
      resolveToAnswer: async (text: string) => statusController.resolveToAnswer(text),
      resolveToFailure: async (note: string) => statusController.resolveToFailure(note),
      dispose: async () => statusController.dispose(),
      setReaction: state => {
        // eslint-disable-next-line no-void
        void setRunReaction(message, state, logger)
      },
    }

    // Initialize real ReplySink wrapping createDiscordStreamSink + sendMessage
    const streamSink = createDiscordStreamSink(thread, {logger})
    realReplySink = {
      send: async (target, options) => {
        if (target === 'source') return sendMessage(message, options, logger)
        return sendMessage(rawThread, options, logger)
      },
      append: (text: string) => streamSink.append(text),
      flush: async options => streamSink.flush(options),
      buffered: () => streamSink.buffered(),
      hasVisibleOutput: () => streamSink.hasVisibleOutput(),
      markVisibleOutputSent: () => streamSink.markVisibleOutputSent(),
      markVisibleOutputPending: () => streamSink.markVisibleOutputPending(),
    }

    return {ok: true, threadId: rawThread.id}
  }

  // ── Build the LaunchWorkRequest ───────────────────────────────────────────
  // promptText is the already-stripped prompt (mention removed, trimmed).
  // The engine does not re-strip or re-validate.
  const request: LaunchWorkRequest = {
    promptText: strippedPrompt,
    channelId,
    guildId: message.guild?.id,
    surface: 'discord',
    binding,
    requester: {kind: 'discord-user', userId: message.author.id},
    statusSink,
    replySink,
    threadFactory,
    onSessionTitle: title => setThreadTitle?.(title),
  }

  // ── Delegate to launchWork (the transport-agnostic front door) ────────────
  // Pre-thread acks (cap/queue) go via replySink.send('source', ...) which
  // routes to sendMessage(message, ...) above. The engine handles everything else.
  //
  // launchWork returns a LaunchAdmission result immediately after the run is
  // admitted (or rejected) — it does NOT await the run itself. The gateway
  // in-flight set owns the immediate-path promise.
  //
  // runMention awaits the admission result, then awaits the runPromise (if present)
  // so the Discord event handler sees the run complete before returning. This
  // preserves the existing Discord behavior (reply timing unchanged) while
  // allowing a web launch route to return 202 after admission only.
  const admission = await launchWork(request, deps)

  // For the immediate path, await the run promise so the Discord handler sees
  // the full run lifecycle before returning (reply timing unchanged).
  // For cap/queue/empty-prompt paths, runPromise is absent and this is a no-op.
  if (admission.accepted === true && admission.runPromise !== undefined) {
    await admission.runPromise
  }
}

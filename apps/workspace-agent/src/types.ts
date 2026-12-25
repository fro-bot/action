/**
 * Request/response types for the workspace-agent HTTP service.
 *
 * These types define the contract between the gateway (PR D workspace-api client)
 * and the workspace-agent server. The gateway MUST import from
 * `packages/gateway/src/workspace-api/types.ts`, whose types are wire-compatible with these
 * (some intentionally narrower for stricter consumer-side checking).
 *
 * SECURITY: `repoPath` is NOT in CloneRequest. The agent derives the path internally.
 * The caller never controls where the repo is cloned.
 */

import type {OpenCodeV2StartError} from '@fro-bot/runtime/workspace-v2'
import type {LayoutRefusalReason, Obstruction} from './checkout-profile.js'
import type {RecoveryJournalPhase, UpdateJournalPhase} from './journal.js'

/** POST /clone request body. */
export interface CloneRequest {
  readonly owner: string
  readonly repo: string
  /** Installation access token (ghs_*). Never logged, never persisted. */
  readonly token: string
}

/** POST /clone success response. */
export interface CloneSuccess {
  readonly ok: true
  /** Absolute path inside the workspace container, e.g. /workspace/repos/fro-bot/agent */
  readonly path: string
  /** HEAD SHA after clone. */
  readonly commit: string
}

/** POST /clone error response. */
export interface CloneFailure {
  readonly ok: false
  readonly error: CloneErrorCode
  /** Optional machine-readable sub-code (e.g. 'ENOSPC'). */
  readonly code?: string
}

export type CloneErrorCode =
  | 'invalid-owner'
  | 'invalid-repo'
  | 'invalid-token-shape'
  | 'malformed-body'
  | 'body-too-large'
  | 'clone-failed'
  | 'clone-timeout'
  | 'clone-aborted'
  | 'git-not-available'
  | 'enospc'
  | 'disk-full'
  | 'permission-denied'
  | 'too-many-files'
  | 'repo-exists'
  | 'path-escaped-workspace'
  | 'head-resolution-failed'
  | 'overloaded'
  /**
   * The post-clone ownership handoff (handoff.ts) failed — a deterministic failure: the same
   * staged tree fails the same way on every retry (a hardlink, a filesystem-boundary crossing,
   * an unsupported node type, or the handoff's own deadline/entry cap). Never `clone-timeout`
   * (reserved for `git clone` itself timing out) and never `too-many-files` (reserved for an
   * EMFILE from git) — those are gateway-classified as transient/operator-environment issues,
   * not "this repository can never be handed off". The specific reason
   * (`'hardlink' | 'foreign-filesystem' | 'unsupported-entry' | 'deadline-exceeded' | 'max-entries'`,
   * see handoff.ts `HandoffFailureReason`) is carried in `CloneFailure.code`.
   */
  | 'checkout-handoff-failed'
  /**
   * A journal (journal.ts) already exists for this repository — an update or recovery mutation
   * was interrupted (or is still in flight) and left state that clone must not silently clone
   * over. NOT deterministic in the same sense as `checkout-handoff-failed`: once the outstanding
   * journal is resolved (by `/update` or `/recover` in later units, or by an operator running
   * `/fro-bot recover-checkout`), a retried clone can succeed. The gateway does not yet special-
   * case this code (see `packages/gateway/src/workspace-api/client.ts`'s `CLONE_ERROR_CODES` and
   * `packages/gateway/src/execute/run.ts`'s `PERMANENT_CLONE_ERROR_CODES`) — until it does, it
   * falls through `classifyEnsureCloneFailure` to the default `'unreachable'` bucket, which invites
   * a retry rather than pointing at recovery. Track updating that classification alongside Unit 4
   * (`/update`) or Unit 7 (preparation in the run path).
   */
  | 'journal-in-progress'

/** POST /inspect request body. */
export interface InspectRequest {
  readonly owner: string
  readonly repo: string
}

/** Observed HEAD state of a checkout — attached to a branch, or detached. */
export type CheckoutHead =
  | {readonly kind: 'attached'; readonly branch: string; readonly sha: string}
  | {readonly kind: 'detached'; readonly sha: string}

/** Observed worktree cleanliness. `dirty` always carries all four counts together. */
export type WorktreeState =
  | {readonly kind: 'clean'}
  | {
      readonly kind: 'dirty'
      readonly staged: number
      readonly unstaged: number
      readonly untracked: number
      readonly conflicted: number
    }

/** In-progress git operation detected from state files in the git directory. */
export type CheckoutOperation = 'none' | 'merge' | 'rebase' | 'am' | 'cherry-pick' | 'revert' | 'bisect'

/** A single point-in-time observation of an existing checkout. Never mutates the checkout. */
export interface CheckoutObservation {
  readonly head: CheckoutHead
  readonly worktree: WorktreeState
  readonly operationInProgress: CheckoutOperation
  /** ISO-8601 timestamp, from an injected clock. */
  readonly observedAt: string
}

/** POST /inspect success response. */
export interface InspectSuccess {
  readonly ok: true
  readonly observation: CheckoutObservation
}

/** POST /inspect error response. */
export interface InspectFailure {
  readonly ok: false
  readonly error: InspectErrorCode
}

export type InspectErrorCode =
  | 'invalid-owner'
  | 'invalid-repo'
  | 'malformed-body'
  | 'body-too-large'
  | 'no-checkout'
  | 'checkout-substituted'
  | 'inspection-failed'
  | 'inspection-timeout'

/** POST /update request body. */
export interface UpdateRequest {
  readonly owner: string
  readonly repo: string
  /** Installation access token (ghs_*). Used only by the network half; never logged. */
  readonly token: string
}

/** How the checkout's branch tip changed (or didn't) as a result of this update. */
export type UpdateChangeKind = 'fast-forward' | 'unchanged'

/**
 * The checkout was already eligible and is now current — unchanged, or fast-forwarded to the
 * remote tip. Carries CHECKED remote evidence; a `ready` result is never produced from an
 * unchecked or cached observation.
 */
export interface UpdateReady {
  readonly kind: 'ready'
  readonly change: UpdateChangeKind
  readonly branch: string
  readonly sha: string
  /** HEAD before the update, when `change` is `fast-forward`. Omitted when `change` is `unchanged`. */
  readonly fromSha?: string
  /** ISO-8601 timestamp, from an injected clock, when the remote evidence was checked. */
  readonly checkedAt: string
}

/**
 * Every reason `/update` can refuse to run for, closed and final — see the plan's Unit 2 "Policy"
 * fixtures for why classifying `detached`/`non-default-branch`/`diverged`/`ahead`/`obstructed` is
 * update.ts's job, not checkout-profile.ts's.
 */
export type UpdateRefusalReason =
  | 'needs-recovery'
  | 'checkout-substituted'
  | 'unsupported-layout'
  | 'unsupported-config'
  | 'operation-in-progress'
  | 'dirty'
  | 'submodule-initialized'
  | 'detached'
  | 'non-default-branch'
  | 'diverged'
  | 'ahead'
  | 'obstructed'
  /**
   * This repository is under a sticky, in-process maintenance hold (repo-mutex.ts's
   * `markRepoHeld`/`repoHoldReason`) — some earlier `/update` (or `/clone`) ended with an
   * UNCONFIRMED subprocess termination, so the service cannot rule out a leaked process still
   * touching this repository's on-disk state. Checked FIRST, before journal reconciliation —
   * before anything else — and cleared only by a process restart.
   */
  | 'maintenance-hold'

/**
 * The checkout is ineligible; no mutation was ever attempted, and NO network profile was ever
 * built or spawned reaching this result — every admission check runs entirely local-only, as
 * AGENT_UID. Discriminated by `reason`, each carrying exactly the detail its refusal reply needs.
 */
export type UpdateRefused =
  | {readonly kind: 'refused'; readonly reason: 'needs-recovery'}
  | {readonly kind: 'refused'; readonly reason: 'checkout-substituted'}
  | {readonly kind: 'refused'; readonly reason: 'unsupported-layout'; readonly layoutReason: LayoutRefusalReason}
  | {readonly kind: 'refused'; readonly reason: 'unsupported-config'; readonly disallowedKeys: readonly string[]}
  | {readonly kind: 'refused'; readonly reason: 'operation-in-progress'; readonly operation: CheckoutOperation}
  | {readonly kind: 'refused'; readonly reason: 'dirty'; readonly changedPaths: readonly string[]}
  | {readonly kind: 'refused'; readonly reason: 'submodule-initialized'; readonly submodules: readonly string[]}
  | {readonly kind: 'refused'; readonly reason: 'detached'}
  | {readonly kind: 'refused'; readonly reason: 'non-default-branch'; readonly branch: string}
  | {readonly kind: 'refused'; readonly reason: 'diverged'}
  | {readonly kind: 'refused'; readonly reason: 'ahead'}
  | {readonly kind: 'refused'; readonly reason: 'obstructed'; readonly obstructions: readonly Obstruction[]}
  | {readonly kind: 'refused'; readonly reason: 'maintenance-hold'}

/**
 * Every reason `/update` can fail for, closed. Fetch-phase reasons (`fetch-*`, `remote-moved`)
 * always carry `mutationStarted: false` — nothing in the checkout was ever touched, and the
 * journal (if any exists yet at that point) is cleared. `apply-failed`'s `mutationStarted` and
 * journal disposition depend on whether the fast-forward merge command itself had already been
 * spawned — see that reason's own doc comment. `termination-unconfirmed` always leaves the journal
 * at `applying` UNLESS it happened before the journal ever reached `applying` in the first place
 * (a network-phase git call whose termination could not be confirmed) — in that earlier case there
 * is no `applying` journal to leave behind, and `mutationStarted` is `false`; the repository is
 * placed under a maintenance hold either way (repo-mutex.ts's `markRepoHeld`), since an unconfirmed
 * termination means a leaked process may still be running regardless of which phase it happened in.
 */
export type UpdateFailureReason =
  /**
   * The client's `AbortSignal` fired before the apply phase began (checked only up through the
   * fetch phase — once the journal records `applying`, the mutation runs to completion or
   * confirmed termination regardless of a later disconnect).
   */
  | 'aborted'
  /**
   * A local admission check could not determine an answer (a git subprocess timed out, its
   * termination went unconfirmed, or it returned something this module can't parse) and failed
   * closed rather than guessing.
   */
  | 'inspection-failed'
  /** The remote rejected the credential (401, or an auth challenge never satisfied). Not permanent — a fresh token may succeed. */
  | 'fetch-auth-rejected'
  /** The remote reported 404 — explicit positive evidence the repository doesn't exist (or isn't visible to this token). Permanent. */
  | 'fetch-not-found'
  /** The remote reported 403 — explicit positive evidence access is denied. Permanent. */
  | 'fetch-forbidden'
  /** The remote reported 429. Not permanent — expected to clear. */
  | 'fetch-rate-limited'
  /** The remote host could not be reached (connection refused, DNS failure, TLS failure). Not permanent. */
  | 'fetch-unreachable'
  /** The fetch phase (ls-remote or fetch) did not complete within the network budget. Not permanent. */
  | 'fetch-timeout'
  /** A fetch-phase git invocation failed for a reason this module's classifier doesn't recognize. Not permanent — unclassified failures are never assumed permanent. */
  | 'fetch-failed'
  /** The remote's default-branch tip moved between observations, twice in a row (the one retry was exhausted). Not permanent. */
  | 'remote-moved'
  /**
   * A CONFIRMED (non-zero exit, or a positively-detected mismatch — never an unconfirmed
   * termination, which is always reported as `termination-unconfirmed` instead) failure somewhere
   * in the apply phase. `mutationStarted` depends on exactly WHERE: the object import and every
   * pre-merge re-admission re-check (layout, config, cleanliness, submodules, re-observed
   * head/branch/operation state) run before the fast-forward merge itself is ever spawned — the
   * checkout's refs, HEAD, and working tree are untouched at that point (the import is additive-
   * only), so those report `mutationStarted: false` and the journal is cleared. Once the merge
   * command has actually been spawned, any subsequent confirmed failure (a non-zero exit, or a
   * post-merge verification mismatch — branch, HEAD SHA, or working-tree cleanliness against the
   * target) reports `mutationStarted: true` and the journal stays at `applying` for recovery.
   */
  | 'apply-failed'
  /**
   * A pack-stream or merge subprocess's termination could not be CONFIRMED (mirrors
   * `PackStreamOutcome`'s/`GitOutcome`'s own `termination-unconfirmed`). `mutationStarted:
   * 'possibly'` — never a synonym for `true`.
   */
  | 'termination-unconfirmed'

/**
 * An attempt was made and did not succeed. `mutationStarted` is `'possibly'` only when subprocess
 * termination itself went unconfirmed — never a synonym for `true`.
 */
export interface UpdateFailed {
  readonly kind: 'failed'
  readonly reason: UpdateFailureReason
  readonly mutationStarted: boolean | 'possibly'
  readonly permanent: boolean
}

/**
 * No checkout exists at this repository's path, and no journal is in flight for it either — the
 * gateway should clone, not update.
 */
export interface UpdateNoCheckout {
  readonly kind: 'no-checkout'
}

/** The discriminated result of a `/update` attempt. Never flags — exactly one of these four shapes. */
export type UpdateResult = UpdateReady | UpdateRefused | UpdateFailed | UpdateNoCheckout

/**
 * POST /update validation failure — an HTTP-layer request-shape problem (oversized body,
 * unparseable JSON, an invalid owner/repo/token) caught BEFORE `executeUpdate` is ever called.
 * Deliberately a separate, `ok`-discriminated shape from `UpdateResult`: `UpdateResult`'s
 * `refused`/`failed` variants are the DOMAIN outcome of a well-formed request `executeUpdate`
 * actually attempted, and carry no HTTP-layer-only reasons (`malformed-body`, `body-too-large`,
 * ...) in their closed unions.
 */
export interface UpdateValidationFailure {
  readonly ok: false
  readonly error: 'malformed-body' | 'body-too-large' | 'invalid-owner' | 'invalid-repo' | 'invalid-token-shape'
}

/** GET /healthz response. */
export interface HealthzResponse {
  readonly ok: true
  /** OpenCode server readiness. Present when the server lifecycle is managed. */
  readonly opencode?: 'ready' | 'starting' | 'down' | 'degraded'
  /** The OpenCode version the image runs. Absent when the image does not report one. See `/readyz`. */
  readonly opencodeVersion?: string
}

/** GET /readyz response. */
export interface ReadyzResponse {
  readonly ready: boolean
  /**
   * OpenCode server readiness. 'unknown' when no status ref is available.
   * 'degraded' = retries exhausted, clone API still alive, /readyz returns 503.
   */
  readonly opencode: 'ready' | 'starting' | 'down' | 'degraded' | 'unknown'
  /**
   * The OpenCode version this image runs (`WORKSPACE_IMAGE_OPENCODE_VERSION`, exported by the entrypoint from the image's recorded version). The gateway
   * admits a run only when it is a V2 version (major 2 or above); a missing or older version reads as not ready.
   * Present while not ready too, so the gateway does not wait for readiness to read it.
   */
  readonly opencodeVersion?: string
}

/** POST /recover/preview request body. */
export interface PreviewRecoveryRequest {
  readonly owner: string
  readonly repo: string
}

export interface DirtyCounts {
  readonly staged: number
  readonly unstaged: number
  readonly untracked: number
  readonly conflicted: number
}

/** Current usage against the fixed retention quota. */
export interface RetentionUsage {
  readonly generationCount: number
  /** True if any existing generation's size could not be measured (malformed/unreadable metadata) — the quota check fails closed rather than treating it as zero bytes. */
  readonly hasUnknownSize: boolean
  readonly totalBytes: number
  readonly maxGenerations: number
  readonly maxBytes: number
}

/** Full preview — `inspectionSafe: true` — every admission check the checkout would face passed. */
export interface SafeRecoveryPreview {
  readonly inspectionSafe: true
  readonly headSha: string | undefined
  readonly branch: string | undefined
  readonly dirty: DirtyCounts
  readonly operationInProgress: CheckoutOperation
  readonly ignoredCount: number
  readonly estimatedSizeBytes: number
  readonly entryCount: number
  readonly sizeMeasurementComplete: boolean
  readonly retention: RetentionUsage
  readonly fingerprint: string
}

/** Opaque preview — `inspectionSafe: false` — admission would refuse the checkout; no git ever ran in it. */
export interface OpaqueRecoveryPreview {
  readonly inspectionSafe: false
  readonly estimatedSizeBytes: number
  readonly entryCount: number
  readonly sizeMeasurementComplete: boolean
  readonly retention: RetentionUsage
  readonly fingerprint: string
}

export type RecoveryPreview = SafeRecoveryPreview | OpaqueRecoveryPreview

/**
 * An interrupted UPDATE journal reported as RECOVERABLE via `/recover`, rather than a dead-end
 * refusal. (Review round F, F6) Carries a filesystem-only (no git) size/entry-count observation of
 * the checkout at confirm time, so the projected quota and disk-headroom checks have real evidence
 * instead of a fixed zero. `fingerprint` digests the journal's own identity (phase, from/to SHAs,
 * AND `startedAt` — distinguishing one interrupted-update instance from a later one at the same
 * phase/SHAs) together with the size observation, never a live git inspection.
 */
export interface RecoverableUpdatePreview {
  readonly phase: UpdateJournalPhase
  readonly fromSha: string
  readonly toSha: string
  readonly startedAt: string
  readonly estimatedSizeBytes: number
  readonly entryCount: number
  readonly sizeMeasurementComplete: boolean
  readonly fingerprint: string
}

/** A journal (update or recovery) currently in flight for this repository. */
export type JournalInProgressPhase = UpdateJournalPhase | RecoveryJournalPhase | 'malformed'

export type PreviewRecoveryResult =
  | {readonly kind: 'no-checkout'}
  | {readonly kind: 'refused'; readonly reason: 'checkout-substituted'}
  | {readonly kind: 'refused'; readonly reason: 'maintenance-hold'}
  | {readonly kind: 'refused'; readonly reason: 'journal-in-progress'; readonly phase: JournalInProgressPhase}
  | {readonly kind: 'failed'; readonly reason: 'inspection-failed'}
  | {readonly kind: 'failed'; readonly reason: 'termination-unconfirmed'}
  | {readonly kind: 'ok'; readonly preview: RecoveryPreview}
  | {readonly kind: 'recoverable-update'; readonly update: RecoverableUpdatePreview}

/** POST /recover request body. */
export interface ExecuteRecoveryRequest {
  readonly owner: string
  readonly repo: string
  readonly token: string
  /** The fingerprint the operator saw from `previewRecovery`; recomputed and compared under the mutex. */
  readonly fingerprint: string
  /**
   * The gateway run that triggered this recovery, recorded in the generation's metadata so
   * `checkout-backup list` can attribute it. Optional: a manual recovery has none. Validated
   * against `isValidRunId` (backups.ts) at the HTTP layer; a malformed value is a 400.
   */
  readonly runId?: string
}

export type ExecuteRecoveryFailureReason =
  | 'inspection-failed'
  | 'fetch-failed'
  | 'build-failed'
  /**
   * A pre-quarantine failure (build, handoff or client abort) whose rollback - staging removal and
   * restoring or removing the `building` journal - could not be confirmed. Unlike `build-failed`, a
   * `building` journal (and possibly staging) is left behind: the next `/update` refuses
   * `needs-recovery` and a preview refuses `journal-in-progress` until startup reconciliation
   * retries the cleanup when the workspace restarts. If that retry fails too, the journal stays and
   * an admin must clear it. The original checkout itself is untouched.
   */
  | 'rollback-failed'
  | 'quarantine-failed'
  | 'install-failed'
  | 'verification-failed'
  | 'termination-unconfirmed'

export type ExecuteRecoveryResult =
  | {readonly kind: 'no-checkout'}
  | {readonly kind: 'refused'; readonly reason: 'maintenance-hold'}
  | {readonly kind: 'refused'; readonly reason: 'journal-in-progress'; readonly phase: JournalInProgressPhase}
  | {readonly kind: 'refused'; readonly reason: 'checkout-changed'}
  | {readonly kind: 'refused'; readonly reason: 'quota-exceeded'; readonly usage: RetentionUsage}
  | {readonly kind: 'refused'; readonly reason: 'insufficient-disk-space'}
  | {readonly kind: 'failed'; readonly reason: ExecuteRecoveryFailureReason}
  | {readonly kind: 'ok'; readonly recoveryId: string; readonly sha: string; readonly branch: string}

/**
 * POST /recover/preview validation failure — an HTTP-layer request-shape problem caught BEFORE
 * `previewRecovery` is ever called. Mirrors `UpdateValidationFailure`'s pattern.
 */
export interface PreviewRecoveryValidationFailure {
  readonly ok: false
  readonly error: 'malformed-body' | 'body-too-large' | 'invalid-owner' | 'invalid-repo'
}

/** POST /recover validation failure — an HTTP-layer request-shape problem caught BEFORE `executeRecovery` is ever called. */
export interface ExecuteRecoveryValidationFailure {
  readonly ok: false
  readonly error:
    | 'malformed-body'
    | 'body-too-large'
    | 'invalid-owner'
    | 'invalid-repo'
    | 'invalid-token-shape'
    | 'invalid-fingerprint'
    | 'invalid-run-id'
}

/** GET/DELETE /backups/... validation failure — owner/repo path-segment problems caught BEFORE `listBackups`/`deleteBackup` is ever called. An invalid `id` reuses `DeleteBackupResult`'s own `{kind: 'refused', reason: 'invalid-id'}` shape instead of a second, redundant type. */
export interface BackupsValidationFailure {
  readonly ok: false
  readonly error: 'invalid-owner' | 'invalid-repo'
}

/** One listable quarantine generation. `metadataOk: false` means metadata.json failed to parse — the entry is still listed and deletable, but size/HEAD/branch are unknown rather than guessed. */
export interface BackupEntry {
  readonly id: string
  readonly metadataOk: boolean
  readonly createdAt: string
  readonly sizeBytes: number
  /** False when the size is unknown. */
  readonly sizeComplete: boolean
  readonly originalHeadSha: string | undefined
  readonly originalBranch: string | undefined
  /** The gateway run that triggered the recovery. Absent for manual recoveries and for metadata written before attribution existed. */
  readonly runId?: string
}

/** GET /backups/:owner/:repo response. */
export type ListBackupsResult =
  | {readonly kind: 'ok'; readonly backups: readonly BackupEntry[]; readonly totalBytes: number}
  | {readonly kind: 'failed'}

/** DELETE /backups/:owner/:repo/:id response. */
export type DeleteBackupResult =
  | {readonly kind: 'ok'}
  | {
      readonly kind: 'refused'
      readonly reason: 'invalid-id' | 'not-found' | 'maintenance-hold' | 'recovery-in-progress'
    }
  | {readonly kind: 'failed'}

/** POST /opencode/start body: start the OpenCode server of one run on one repository's checkout. */
export interface StartRunRequest {
  readonly owner: string
  readonly repo: string
  readonly runId: string
}

/**
 * POST /opencode/start answer. `ok` means the server is ready and the :9200 proxy forwards requests that carry the run
 * id. After any other answer the run has no server, and nothing it made is left. The exception is a process that could
 * not be confirmed dead: the repository stays held, and a stop answers `exit-unconfirmed`.
 */
export type StartRunResult =
  | {readonly ok: true}
  /** Another run has this repository's server. Stop it first. */
  | {readonly ok: false; readonly error: 'repository-busy'; readonly runId: string}
  /** OpenCode did not start; `reason` is the start error kind (`plugin-gate`, `not-ready`, `spawn-failed`, …). */
  | {readonly ok: false; readonly error: 'server-start-failed'; readonly reason: OpenCodeV2StartError['kind']}
  | {
      readonly ok: false
      readonly error:
        | 'shutting-down'
        /** Boot is not finished, or the config or credential blob is broken. */
        | 'not-ready'
        /** This run id already names another repository. */
        | 'run-mismatch'
        | 'no-checkout'
        /** A stop arrived for this run. */
        | 'stopped'
        /** This run's server died. It is not restarted. */
        | 'server-exited'
        /** The run's database or key files could not be written. */
        | 'prepare-failed'
        | 'permission-gate'
        | 'credential-missing'
        | 'model-config-invalid'
        /** An earlier stop of this run could not confirm the process exit. */
        | 'exit-unconfirmed'
    }

/**
 * POST /opencode/stop answer. `ok` means no process of this run is left: `stopped` (stopped now), `exited` (it had
 * died), `none` (no server is registered for the run id).
 */
export type StopRunResult = (
  | {readonly ok: true; readonly server: 'stopped' | 'exited' | 'none'}
  | {readonly ok: false; readonly error: 'exit-unconfirmed'}
) & {
  /** Set while the service is closing: it is ending every process in its container, whatever this answer says. */
  readonly shuttingDown?: true
}

/** A start or stop request refused before it reached a server. */
export interface RunValidationFailure {
  readonly ok: false
  readonly error: 'malformed-body' | 'body-too-large' | 'invalid-owner' | 'invalid-repo' | 'invalid-run-id'
}

/** Where the :9200 proxy sends a run's requests. */
export type RunTarget =
  | {
      readonly kind: 'ready'
      /** Loopback base URL of the server this service started for the run. */
      readonly url: string
      /** The `Authorization` header value of that server. Never logged. */
      readonly authorization: string
      /** The run's checkout: the only directory its requests may name. */
      readonly directory: string
    }
  | {readonly kind: 'starting'}
  | {readonly kind: 'exited'}
  | {readonly kind: 'unknown'}

/** Minimal structured logger the workspace-agent supervisors, proxies and credential helpers take. */
export interface Logger {
  readonly info: (msg: string, meta?: Record<string, unknown>) => void
  readonly warn: (msg: string, meta?: Record<string, unknown>) => void
  readonly error: (msg: string, meta?: Record<string, unknown>) => void
}

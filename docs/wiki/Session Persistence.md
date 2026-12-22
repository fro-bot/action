---
type: subsystem
last-updated: "2026-12-21"
updated-by: "ses_d6a512d51ffezEWOB6iswf9Lcs"
sources:
  - src/services/cache/paths.ts
  - src/harness/phases/log-snapshot.ts
  - packages/runtime/src/shared/safe-read.ts
  - packages/runtime/src/agent/server-v2.ts
  - src/harness/phases/execute-v2.ts
  - packages/runtime/src/session/version.ts
  - packages/runtime/src/session/generation.ts
  - packages/runtime/src/session/backend-v2.ts
  - packages/runtime/src/session/storage-v2.ts
  - packages/runtime/src/session/storage-mappers-v2.ts
  - packages/runtime/src/session/storage-message-mappers-v2.ts
  - packages/runtime/src/session/search-v2.ts
  - packages/runtime/src/agent/held-claims-v2.ts
  - packages/opencode-plugin/src/session-tools.ts
  - src/harness/phases/session-v2.ts
  - src/harness/phases/v1-import-wait.ts
  - src/harness/phases/release-v2.ts
  - src/harness/phases/prune-v2.ts
  - src/services/cache/cache-key.ts
  - src/shared/cache-save-result.ts
  - packages/runtime/src/session/logical-key.ts
  - packages/runtime/src/shared/invocation-identity.ts
  - src/services/artifact/upload.ts
  - packages/runtime/src/session/types.ts
  - packages/runtime/src/object-store/content-sync.ts
  - packages/runtime/src/object-store/s3-adapter.ts
  - packages/runtime/src/object-store/sanitize-s3-error.ts
  - packages/runtime/src/object-store/key-builder.ts
  - packages/runtime/src/object-store/validation.ts
  - packages/runtime/src/object-store/types.ts
  - packages/runtime/src/object-store/settings.ts
  - packages/runtime/src/object-store/encryption.ts
  - src/services/cache/restore.ts
  - src/services/cache/save.ts
  - RFCs/RFC-004-Session-Management.md
  - RFCs/RFC-002-Cache-Infrastructure.md
  - RFCs/RFC-019-S3-Storage-Backend.md
  - ARCHITECTURE.md
  - src/harness/post.ts
  - src/services/cache/types.ts
  - src/harness/phases/cleanup.ts
summary: "Generation-isolated session transport, V1-to-V2 history import, session tools, and durable run memory"
---

# Session Persistence

The defining feature of Fro Bot is persistent memory. Unlike typical CI-based AI agents that start fresh every run, Fro Bot preserves its session history across workflow invocations — subject to the trigger constraint documented below. This means the agent can reference prior investigations, avoid repeating work, and build institutional knowledge of a codebase over time.

## The Persistence Stack

Current session persistence combines transport and native V2 readers:

1. **Cache layer** (`src/services/cache/`) — Saves and restores the OpenCode storage directory to/from GitHub Actions cache, with optional S3 write-through backup.
2. **Session layer** (`packages/runtime/src/session/`) — Reads, searches, and manages active session context through native V2 routes and mappers. Part of `@fro-bot/runtime` (see [[Architecture Overview]]).

V2 writes no synthetic run summary (see [Run Summary Writeback](#run-summary-writeback)); future discovery uses the conversation that was actually delivered.

## Cache Strategy

The data directory (`~/.local/share/opencode/`) is cached using agent- and branch-qualified keys (`src/services/cache/cache-key.ts`):

```text
opencode-v2-storage-{agent}-{repo}-{branch}-{os}
```

The repository segment replaces its slash with a dash. Branch-specific restore is preferred, with repository-wide fallback for continuity; branch scoping is not an absolute isolation boundary. The OS component distinguishes cross-platform runners.

Session history comes only from V2 saves. Restore first checks the configured object store's `sessions-v2/` object. Only after that misses does Actions-cache restore try the V2 branch tier, then the V2 repository tier, one call each with the same path list. Objects under the V1 `sessions/` prefix and cache entries under `opencode-storage-` are never read, listed or deleted, so a repository whose only history is there starts fresh. The main step and post hook always save V2 paths.

`skip-cache: true` (or the legacy `SKIP_CACHE=true`) bypasses session restore and save, including the S3 session object. The Action saves the input in step state so the post hook honors it even if the main step stopped before recording a save result. Logs and run metadata remain eligible under their own rules.

### V1 history import on a V2 run

A V1-format `opencode.db` already on disk (for example on a persistent self-hosted runner) is still imported when a V2 invocation starts. The import is a history import, not a prompt. `src/harness/phases/v1-import-wait.ts` polls `/api/experimental/migration/v1` until it reports completed. Required or running states keep waiting; errors fail immediately. The whole wait is bounded to 300 seconds, reported progress that stalls for 60 seconds fails earlier, and five consecutive unreadable observations fail rather than count as success. No prompt and no session save follow a failed import gate.

Before spawning, restored V2 held execution claims are cleared (`held-claims-v2.ts`), preventing a killed invocation's claimed work from automatically resuming. Provider secrets use external key files on ordinary runs and a separate key proxy on isolated runs. Stale `auth.json` is removed so it cannot be imported into the persisted database. These are separate preparation steps: clearing claims is not deleting session history. [[Setup and Configuration]] describes credential and permission gates.

### Save keys and transport checks

Restore and save use these keys differently. Each generation has branch- and repository-scoped restore prefixes, tried in the tier order above, while the key a run writes appends its run ID, run attempt, and invocation identity (the save-key format is in the [Invocation Identity](#invocation-identity-job-qualified-keys) table).

The run-attempt component exists because Actions cache entries are immutable: a re-run keeps the same `GITHUB_RUN_ID`, so without the attempt suffix the second attempt's save collided with the first attempt's entry. The invocation identity exists for the same reason one level up: run ID and attempt name the _workflow run_, not the job, so two jobs of one run (for example a `needs:`-chained "Remediate" then "Observe") used to compute the identical key. The second job restored the first job's just-saved entry, then failed to save (`Unable to reserve cache … another job may be creating this cache`), and its session state was lost. The identity is derived deterministically, so the post-action retry saves under exactly the key the main step tried; see [Invocation Identity](#invocation-identity-job-qualified-keys) for its derivation and every key it qualifies.

Each attempt of each job now writes its own entry. Both restore prefixes stop before the run ID, so they continue to match every save key regardless of run, attempt, or job, including older entries written before the identity suffix existed; the cost is that re-runs and multi-job runs consume additional entries against the repository's cache budget, which LRU eviction absorbs. Losing a job's session state was judged the worse outcome.

On restore, the cache module performs several safety checks:

- **Corruption detection** — Verifies the storage path is a readable directory. If not, cleans and continues with empty state.
- **Version check** — Reads a `.version` file and compares against the expected `STORAGE_VERSION` constant. On mismatch, starts fresh to avoid format incompatibilities.
- **Credential cleanup** — Deletes any `auth.json` that might have been accidentally included in a previous cache save. Credentials are ephemeral and should never persist.

The Actions cache is saved up to twice: once during the cleanup phase of the main step, and again in the post-action hook (`post.ts`) when the first save did not persist. The post-action hook exists because GitHub Actions may kill the main step's `finally` block, and losing cache would mean losing all session history. The object store keeps one shared `sessions-v2/opencode.db` per repo, so only a run that holds the coordination lease may write it, and even then the upload is conditional on what that run read at restore (see [Conditional session publish](#conditional-session-publish)). The main step publishes when it acquired the lock (cleanup holds a lock ETag or a lease renewal). A dedup-skipped or routing-skipped run returns before the lock is taken and writes the Actions cache alone; its job summary reads `Object Store Publish: withheld (no lease acquired)`. The post-action hook runs after the lease is released and holds no restored ETag, so its retry passes `objectStorePublish: 'withhold'` to `saveCache` and writes the Actions cache alone.

### Trigger-specific cache write availability

GitHub scopes the cache JWT by **trigger class**, not by who fired the individual run: because `issue_comment` and `issues` are initiable by an actor without repository write access, every run on those triggers gets a read-only `ACTIONS_RUNTIME_TOKEN`. On those runs the Actions cache can still restore state, but its write token is not equally capable. A run started by a maintainer is affected exactly as much as one started by an outside contributor — this repository's own workflow admits only `OWNER`, `MEMBER`, and `COLLABORATOR` on `issue_comment`, and its cache writes were still denied. `@actions/cache` authenticates with that runner-injected token rather than `GITHUB_TOKEN`, so adding or changing a workflow `permissions:` block cannot make the cache writable; the permissions shown for `GITHUB_TOKEN` are irrelevant to this cache operation. `workflow_dispatch` and `schedule` runs are not affected.

This mapping from event to cache scope is attributed to a platform policy change and is not documented by GitHub; it is the current best explanation for the observed behavior on GitHub-hosted runners rather than a published contract. The triggers named here are the ones whose behavior was observed directly — `pull_request` and `pull_request_review_comment` were not, and fork pull requests carry their own separate cache-scope restrictions. See [the incident write-up](../solutions/integration-issues/read-only-actions-cache-token-broke-session-continuity-2026-08-11.md) for the evidence and the month it went unnoticed.

The result is that a run can restore prior state successfully while its cache write is rejected. Mention-driven runs therefore read session state but may be unable to write their new state. This is a GitHub platform constraint, not a Fro Bot configuration bug. `s3-backup` defaults to `false`; enabling it with a configured bucket makes the object store the durable path for session state, and restore consults it before the Actions cache. Object-store sync is best-effort and non-fatal, so continuity depends on the upload succeeding. If the upload fails, the run still falls through to the Actions cache write, which may also be denied.

`@actions/cache` hides both write denials and reservation collisions behind a `-1` sentinel instead of throwing, so the save path cannot distinguish those causes at that boundary. The cache write is therefore reported as not persisted rather than as a confident diagnosis. The post-action hook remains the Actions-cache retry path when the main-step save did not persist; it does not retry the object-store upload. What "did not persist" means precisely is the subject of the next section.

### What a Save Reports

`saveCache` returns a structured `CacheSaveResult` (`src/shared/cache-save-result.ts`) rather than a boolean. The shape has two independent persistence axes — `cachePersisted` and `storePersisted` — plus a named `outcome` describing the terminal condition that produced them. Durability overall is the disjunction of the two axes, never either one alone.

The reason for the shape is that a boolean collapsed three genuinely different situations into the same value: a deliberate opt-out (`skip-cache: true`, or the legacy `SKIP_CACHE=true` environment variable), a denied write, and a successful write. Naming them separately makes the run's actual persistence story legible in the job summary and in the `cache-save-result` action output. The outcomes are `skipped-by-configuration`, `skipped-empty`, `checkpoint-declined`, `ownership-declined`, `cache-rejected`, `cache-error`, and `persisted`.

`ownership-declined` means the save was never attempted at all. Cleanup's persistence safety gate (`runCleanup`, `src/harness/phases/cleanup.ts`) refused it because it could not confirm no other writer was still touching this session's state: background subagent work this run owns was still unresolved, the OpenCode server's shutdown never confirmed the writer had quiesced, or the coordination lease could not be renewed. The three reasons are checked in a fixed order and only the first match is reported, on the reasoning that a reader needs one clear cause rather than a list of everything that happened to be true. Unlike the other outcomes here, it is not a retry candidate — it maps to its own `declined-for-safety` state value (see [[Execution Lifecycle]]) precisely so the post-action hook honors the refusal instead of second-guessing it with less information than cleanup had. [[Background Subagents and Ownership]] covers the gate and why a save on top of a live writer is worse than no save at all.

`cache-rejected` deserves a note about what it does _not_ claim. `@actions/cache` distinguishes a policy denial, a reservation collision, a finalize error, a 5xx, and an upload failure internally, but none of those survive the `saveCache()` call boundary — every one returns the same `-1`. `cache-rejected` therefore covers all of them because the boundary cannot tell them apart, not because one was determined over the others. The source comments are explicit that this is an inference and that the cause must not be guessed from the trigger type or runner configuration: a self-hosted runner can hold a writable token on a comment trigger, and a transient service failure can happen regardless of token permissions.

An "already exists" error thrown by the cache adapter is **not** treated as success. It used to be folded into `persisted` on the theory that a concurrent job had committed the key, but with job-agnostic keys that "concurrent job" was a different job and this invocation's state was silently lost. It now maps to `cache-rejected` — the same outcome as the `-1` sentinel for the same reservation collision — so the state value is `not-persisted` (or `store-only` if the object store landed) and the post hook retries.

Before saving, `saveCache` in `src/services/cache/save.ts` checks whether there is anything worth caching — but this check is subtler than "is the storage directory non-empty." Recent OpenCode versions persist sessions in an `opencode.db` SQLite file in the _parent_ of the storage directory, not inside it, so a naive empty-directory check would skip the save on every real run. The save path checkpoints SQLite before building the transport paths, and today's cache and object-store save sets include `opencode.db` but not `opencode.db-wal` or `opencode.db-shm`. A non-empty `opencode.db` is therefore the DB-side signal; WAL-only data is expected to have been merged before the save check.

## Object Store (S3 Backup)

GitHub Actions cache has a 10 GB limit per repository and entries expire after 7 days of inactivity. For repositories where losing agent memory would be costly, the optional S3-compatible object store backend (RFC-019) provides durable persistence that survives cache eviction — and, per the trigger constraint above, is the only path to continuity at all on GitHub-hosted runners for `issue_comment` and `issues` runs.

The implementation lives in `packages/runtime/src/object-store/` and consists of five modules:

- **`s3-adapter.ts`** — Creates an `ObjectStoreAdapter` wrapping `@aws-sdk/client-s3`. Handles upload (PutObject, optionally guarded by `If-Match` or `If-None-Match`), download (GetObject with streaming pipeline, returning the object's ETag), and list (ListObjectsV2 with pagination). A caller can ask the listing to be complete: a listing cut short by the page cap, or a truncated page without a continuation token, then returns an error instead of a partial key list. A refused conditional upload is logged at info level as "precondition not met" rather than as a failure, because the caller reports it as an expected outcome. A companion `listWithMetadata` operation returns each key alongside its S3 `LastModified` timestamp, which lets callers scan an object prefix by recency rather than reading every record — the gateway's operator run-index reads runs this way to surface only recent activity (see [[Operator Web Control Surface]]). All S3 error messages are sanitized to strip credentials before logging. The client retries up to 3 times and caps list pagination at 100 iterations, the same cap the metadata variant applies.

- **`content-sync.ts`** — Orchestrates bidirectional sync of three content types. `syncSessionsToStore` uploads only the main SQLite database file (`opencode.db`) to S3; the `-wal` and `-shm` sidecars are deliberately excluded from upload. `syncSessionsFromStore` requires a complete listing and fetches only the canonical database key (`<prefix>opencode.db`), with path traversal validation, and reports whether that key was restored (with its ETag) or failed. A legacy sidecar object is never restored, and no second key that normalizes to the same local path can swap the database's bytes under the canonical ETag. `syncArtifactsToStore` uploads the OpenCode log directory tree. `syncMetadataToStore` writes a JSON metadata blob (token usage, timing, session IDs, costs) to S3 via a secure temp file.

- **`key-builder.ts`** — Constructs S3 object keys from config prefix, agent identity, repository, and content type (`sessions-v2`, `artifacts`, `metadata`, and the coordination types). Every component is sanitized and validated.

- **`validation.ts`** — Endpoint validation, prefix validation, key component sanitization, and download path traversal checks. `validateEndpoint` requires HTTPS unless `s3-allow-insecure-endpoint` is set. It rejects `localhost`, `*.localhost` and IP-literal hosts (IPv4, and IPv6 with the brackets removed first) in the loopback, private, unique-local, link-local, unspecified (`0.0.0.0/8`, `::`), CGNAT (`100.64.0.0/10`), and documentation (RFC 5737 and `2001:db8::/32`) ranges, including IPv4-mapped and translated IPv6 forms; one trailing dot on a hostname is ignored. `s3-allow-insecure-endpoint` lifts these address checks. These metadata targets are always rejected, even with the flag set: `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`, their IPv4-mapped and translated forms, and `metadata.google.internal`. Address classification lives in `packages/runtime/src/net/ip-classification.ts`, shared with the gateway's push-endpoint validator. Known limits: hostnames are not DNS-resolved, and NAT64, IPv4-compatible IPv6, the benchmarking range `198.18.0.0/15`, `.internal` and `.local` names, and the bare single-label name `metadata` are not classified.

- **`types.ts`** — Defines the `ObjectStoreAdapter` interface, the `UploadCondition` a file upload may carry, and typed error factories (`ValidationError`, `PathTraversalError`, `ObjectStoreOperationError`). `isPreconditionFailedError` recognizes a refused conditional write: S3's 412 `PreconditionFailed`, or 409 `ConditionalRequestConflict` when another write to the key was in flight; in both cases nothing was written. The interface keeps the core upload/download/list operations required and exposes the conditional (ETag-guarded) and recency-aware operations — `conditionalPut`, `conditionalDelete`, `getObject`, and `listWithMetadata` — as optional, so backends that do not need them are not forced to implement them. `conditionalPut` also accepts an optional `tagging` string: the coordination layer (see [[Execution Lifecycle]]) tags its run-state objects so a bucket lifecycle policy can expire them on its own schedule. Tagging is applied only on real AWS S3 (`config.endpoint == null`); custom S3-compatible endpoints skip it, since their tagging support varies. Session database objects themselves are not tagged — the tag path is specific to the short-lived coordination records, not the durable session backup.

The coordination read and delete operations also accept an optional abort signal. The S3 adapter passes it to the SDK request and, for a streamed `getObject` response, destroys the body stream when the signal aborts. Cancellation therefore covers both waiting for headers and consuming the body, and returns an error result rather than a successful partial read. This lets the post-action lock-release deadline bound real I/O, not merely stop awaiting a request that continues in the background ([[Execution Lifecycle]]).

The adapter's error formatter (`packages/runtime/src/object-store/sanitize-s3-error.ts`) redacts signing parameters and authorization values before truncating the diagnostic to 500 characters. It scans signing parameters without repeatedly rescanning long names, so malformed error text does not turn redaction into an expensive part of a failed storage operation.

### How It Integrates

The object store integrates with restore, save, and cleanup:

1. **On restore** — When the object store is configured, `restoreCache` in `src/services/cache/restore.ts` consults it **before** the Actions cache, not merely as a miss-time fallback. This ordering exists because some runs — mention-triggered runs in particular — cannot write the Actions cache, so their own state only ever lands in the object store; their successful S3 upload was invisible to a restore that took any cache hit first, including a stale prefix-fallback hit from an unrelated earlier run, leaving them to start cold every time. Consulting durable storage first lets the most recent real session win. A store hit still requires the main session database — sidecar WAL/SHM files alone remain a miss, as with the cache path — and the downloaded storage is validated the same way a cache restore is. A store failure or a disabled store falls through to the cache path unchanged, so the behavior is inert until durable storage is configured. A successful S3 restore reports `source: 'storage'` in the `CacheResult` (vs. `source: 'cache'` for an Actions cache hit). Whatever tier supplied the database, the result also carries what the object-store read found (`objectStoreRead`: `restored`, `empty` or `failed`) and, for `restored`, the database's ETag. A read failure is kept distinct from an empty store on purpose: after a listing error or a failed canonical download, the Actions-cache fallback may have supplied an older database than the one the store holds.

2. **On save** — When publication is permitted by the caller's lease, `saveCache` in `src/services/cache/save.ts` calls `syncSessionsToStore` **before** the Actions cache write, not after. That ordering is what lets the object store carry continuity on triggers whose cache write is denied. A caller passing `objectStorePublish: 'withhold'` (no lease) or `'withhold-read-failed'` (a lease holder whose store read failed) skips only that shared-session upload and still attempts the Actions cache. The sync is best-effort and non-fatal, so a failed upload leaves the run falling through to a cache write that may itself be denied — S3 holds a recent copy when the upload succeeded, not unconditionally.

3. **On cleanup** — The cleanup phase in `src/harness/phases/cleanup.ts` uploads run artifacts and metadata to S3 via `syncArtifactsToStore` and `syncMetadataToStore`. This happens after server shutdown and before the cache save; `saveCache` performs the SQLite checkpoint. These invocation-scoped objects are distinct from the shared session database whose publication requires the lease.

### Conditional session publish

The lease serializes Action runs, but it does not prove that the store still holds the database a run started from. Until #2674 and #2685 the session upload was an unconditional last-writer-wins `PutObject`, so a run whose store read had failed, and which then fell back to an older Actions-cache entry, could publish that older database over a newer one. Two changes close that gap.

First, `run.ts` turns the restore's `CacheResult` into two facts with `isSessionStoreReadFailed` and `toSessionStoreBase` (both in `content-sync.ts`) and hands them to cleanup. A read that failed, or one that restored a database but reported no ETag (a backend that cannot support the conditional write), counts as failed: cleanup then saves with `objectStorePublish: 'withhold-read-failed'`, writes the Actions cache only, and the job summary reads `Object Store Publish: withheld (object store read failed)`.

Second, when the read succeeded, the resulting `SessionStoreBase` conditions the upload of `opencode.db`: `If-Match` the restored ETag when the store held a database, or `If-None-Match: *` when it was confirmed empty, so a first run can seed it but cannot overwrite a database another run created meanwhile. If the precondition fails, `syncSessionsToStore` counts the file as `conflicted` rather than `failed`, leaves the stored object untouched and logs one warning. `saveCache` then sets `storePublishConflicted` on its `CacheSaveResult`, and the job summary reads `withheld (stored database changed)`. Without a base (no store consulted) the upload stays unconditional. In every withheld case the job summary drops the advice to enable `s3-backup`, since the store is already on.

S3 operations are always best-effort: failures are logged as warnings but never abort the run. The action supports AWS S3, Cloudflare R2, Backblaze B2, and MinIO, with SSE encryption auto-selected per endpoint type (`aws:kms` for AWS, `AES256` for custom endpoints).

### Isolated logs and verified upload reads

On `isolate-agent` runs, the shared OpenCode log directory can be handed to a later isolated step before the earlier step's post hook executes. `src/harness/phases/log-snapshot.ts` therefore copies logs only after confirmed sandbox take-back into a private runner-owned directory under `RUNNER_TEMP`. Both cleanup and the post hook use that invocation's snapshot; a missing snapshot never falls back to the shared directory. `ISOLATED_RUN` is set at bootstrap from the input, and `run` reads the raw input itself for cleanup, so a run whose sandbox never started, or whose bootstrap failed before a lifecycle existed, still counts as isolated and uploads nothing from the shared path.

The copy admits only regular runner-owned files and spends one budget across the whole tree: 100 MiB and 10,000 visited entries. Symlinks and special files are skipped; exceeding either bound discards the partial copy rather than publishing it as complete. Unsafe sandbox teardown suppresses log publication entirely. Session and artifact uploads also use verified file handles (`packages/runtime/src/shared/safe-read.ts`, called by `s3-adapter.ts`), so a symlink or special file at an upload path is refused and the size comes from the handle actually streamed. This protects file selection, not the truth of model-written log content.

The common settings parser (`packages/runtime/src/object-store/settings.ts`) gives the Action, gateway, and backfill the same prefix, endpoint, expected-owner, and encryption validation. A supplied expected owner is a 12-digit AWS account ID, and a KMS key requires an effective `aws:kms` mode; custom endpoints therefore need that mode explicitly when using KMS. Surface-specific credential reads and region requirements stay outside the parser. See [[Setup and Configuration]].

## Session Operations

Session operations use the native V2 session API through `SessionClientV2` (`packages/runtime/src/session/backend-v2.ts`), a structural client that callers adapt to the server's HTTP routes. Ordinary listing and message retrieval do not directly inspect database rows. Transport repair and held-claim cleanup are explicit exceptions outside those read APIs.

The key operations (`packages/runtime/src/session/storage-v2.ts`):

- **`listSessionsForDirectoryV2`** — Lists root, unarchived sessions created in the workspace directory, newest first, following up to `SESSION_LIST_MAX_PAGES` pages.
- **`getSessionV2` / `getSessionMessagesV2`** — Retrieves a single session's metadata or the messages of its active window.
- **`getSessionTodosV2`** — Recovers the todo list from the last completed `todowrite` in the readable messages, because V2 has no todo endpoint.
- **`listSessionsForPruningV2`** — Lists root sessions for retention, archived ones included.

Every read returns a `Result`, so an outage is never mistaken for an empty list. The mappers never throw, which keeps one malformed session from crashing the run.

These runtime-side operations are distinct from the native agent tools described below: the operations above are invoked by harness/runtime code outside of model tool calls, never by the model directly. The native tools are what the model itself calls mid-run.

### Native Agent Session Tools

V2 provides the same four tool names through `@fro.bot/opencode-plugin`, backed by `storage-v2.ts`, `search-v2.ts`, and the V2 mappers. Reads and searches cover the active context window since the latest compaction, including its compaction summary, rather than promising an unlimited original transcript. Todos are recovered from the last completed `todowrite` in that window. The Action's eager context lookup uses those same reader primitives, so plugin tools and injected history agree on session IDs and titles. The plugin must be active before a V2 run is admitted.

Tool availability comes from the required Fro Bot plugin and its activation gate, not a best-effort copied JavaScript asset.

## Mapper Architecture

The mappers `storage-mappers-v2.ts` and `storage-message-mappers-v2.ts` parse the server's raw session and active-context payloads. Every mapper takes `unknown` and returns the local `SessionInfoV2`, `MessageV2` and `TodoItemV2` shapes (`types-v2.ts`) without throwing. Its logical-key resolver (`src/harness/phases/session-v2.ts`) matches the latest eligible root titled `fro-bot: <logical key>`, and execution reasserts that title after a prompt because V2 can regenerate it. A listing failure is explicitly different from no matching session.

The local types in `types-v2.ts` are authoritative — they define the canonical shapes that all downstream code consumes. `types.ts` keeps the shapes shared with prompt construction (`SessionSummary`, `SessionSearchResult`, `SessionMatch`).

## Session Search

The search module (`packages/runtime/src/session/search-v2.ts`) provides two capabilities consumed by both the prompt builder and the native `session_list` / `session_search` agent tools:

- **`listSessionsV2`** — Returns recent non-child sessions sorted by `updatedAt`. Child sessions (those with a `parentID`, representing agent-spawned branches) are filtered out of the main listing, and so are archived sessions (`session.time.archived` set). A session that has been retired by overflow recovery (below) therefore disappears from the listing while remaining in storage for history.
- **`searchSessionsV2`** — Full-text search across session message content, reading at most `SEARCH_MAX_SESSIONS` sessions. Returns excerpts with context so the agent can decide which prior sessions are relevant without reading every message. Callers can pass an `excludeSessionIds` set to skip specific sessions — used by recovery flows that must not re-surface the session they are replacing.

During the session-prep phase of each run (see [[Execution Lifecycle]]), the system searches for sessions related to the current issue or PR. Matching excerpts are injected into the prompt as "Relevant Prior Work," giving the agent a lightweight summary of past interactions. Mid-run, the agent can additionally reach for the same search directly via the native `session_search` tool instead of waiting on the pre-injected excerpts.

### Archiving and Overflow Recovery

When a session grows past the model's context window, continuing to resume it would fail on every attempt. The execution backend (`src/harness/phases/execute-v2.ts`) retires such a session by stamping `time.archived` on it through `updateSession({archived: true})`. The call is bounded and best-effort: a session left unarchived is re-continued next run. Once archived, the session is invisible to `listSessionsV2` and, crucially, to logical-key resolution (below), so the next run resolves to a fresh thread instead of resuming the overflowed one. The retired session is not deleted; it stays in storage for audit until pruning eventually reclaims it.

## Logical Session Keys

Continuity depends on each run resolving to a stable _logical session key_ derived from the triggering context (`packages/runtime/src/session/logical-key.ts`). For entity-bound events — issue comments, PR reviews, and the like — the key is built from the issue or PR identity, so a follow-up comment resumes the same thread the agent was already working in. The V2 resolver (`resolveSessionForLogicalKeyV2`, `src/harness/phases/session-v2.ts`) lists the unarchived root sessions of the workspace directory and matches by title, so an overflowed session that was archived by recovery can never be re-selected, even though its title still matches; the resolver skips past it to an eligible thread or starts fresh.

Time-based triggers are subtler. Earlier, `schedule` runs keyed their logical session on the cron expression alone. Every scheduled run therefore resumed one ever-growing thread. As that single session's history bloated, the agent would read it, conclude the work was already done, and exit without making any tool calls — reporting success while silently doing nothing. To fix this, the schedule key now appends the workflow run ID to the cron-derived hash. Each scheduled run starts a fresh thread, while same-run reruns (which share a run ID) still resume correctly. The key is also qualified by the job's invocation identity (see [Invocation Identity](#invocation-identity-job-qualified-keys)): two jobs of one scheduled run — say, Remediate then Observe — are different tasks, and without the job component the second resolved the first's key and continued its root session. The trade-off is deliberate: scheduled maintenance tasks are expected to be idempotent against the repository state they inspect, not against an accumulating conversation, so cross-run memory flows through persisted conversation text and native session search rather than a shared thread.

## Pruning

V2 applies the retention policy through `src/harness/phases/prune-v2.ts` during its bounded, quiet-directory pre-shutdown phase. It does not wait until Finalize after the server has exited.

Without pruning, the storage directory would grow unboundedly. The pruning module uses a dual-condition retention policy:

A session is kept if **either**:

- Its age is below the maximum age cutoff (default: 30 days), **or**
- It is among the newest `session-retention` root sessions (default: 50).

The count is a floor, not a cap: the newest 50 survive even once they age out, and every session inside the age window survives however many there are. `session-retention` therefore cannot bound storage during a burst of runs. `DELETE /api/session/:id` removes a session together with its child sessions, so one call per root avoids orphans.

## Run Summary Writeback

The current `ExecutionBackend` contract in `src/harness/phases/execute-v2.ts` has no summary-write capability. V2 release still observes late work, refreshes usage, and prunes sessions before shutdown; it does not enqueue a synthetic summary. Cross-run discovery therefore relies on delivered conversation text and the session-history tools rather than a harness-generated writeback message. See [[Background Subagents and Ownership]].

V2 writes no summary. Its only route for adding text to a session, `POST /api/session/:id/synthetic`, admits the text to the session inbox and delivers it as a message at the next step boundary. With `resume: false` and the server about to shut down, nothing delivers it, so the old V2 write never reached the transcript. It stayed as a queued inbox row in the saved database, and a run that started within ten minutes read that row as queued work on every pass and never drained quiet (#2029). Nothing on V2 read the summary: prior-work search matches message text, and no summary message ever existed.

## Implementation Reference

Symbol-level reference for mechanisms that [ARCHITECTURE.md](../../ARCHITECTURE.md) summarizes under Cross-Cutting Concerns.

### SQLite WAL Checkpoint Repair (Cache Bootstrap Trap)

`src/services/cache/checkpoint.ts` (`checkpointDatabase`) merges the session database's write-ahead log into `opencode.db` via SQLite's truncating checkpoint. It runs inside `saveCache` before inspecting or transporting bytes and during restore before server startup. This prevents the newest restored entry from repeatedly trapping a repository behind an unmerged WAL. Success is judged by the WAL's on-disk size, not the pragma's reported checkpoint count.

A checkpoint is not evidence that a writer stopped: an idle process can write again afterwards. Current release therefore confirms the V2 child process exit (`packages/runtime/src/agent/server-v2.ts`) before saving, and isolated runs additionally confirm namespace and uid teardown. Unconfirmed release declines persistence; the old V1 listening-port shutdown probe is not the current safety boundary.

The write-ahead log itself no longer crosses either transport on save. The transportable-basename constants in `packages/runtime/src/session/version.ts` include only the main database, and `buildCachePathsV2` (`src/services/cache/paths.ts`) is shared by V2 cache restore and save. The object store's overwrites are not atomic across files, so an old sidecar must never be paired with a newer main file: the object-store download fetches only the canonical database key, and restore still removes any WAL or SHM sidecar already on disk before opening a database.

`src/services/cache/integrity.ts` (`verifyDatabaseUsable`) closes the gap a hot WAL would otherwise mask: a structurally corrupt database with no pending write-ahead data reports `nothing-to-checkpoint` and would sail through unprobed, later getting re-persisted under a fresh key. It runs only on the restore path (`SELECT count(*) FROM sqlite_master`, a schema-page read, not a full `PRAGMA integrity_check`) and only when `checkpointDatabase` itself reports `nothing-to-checkpoint`.

`src/services/cache/sqlite-errors.ts` (`isStructuralCorruptionError`) is a positive allowlist — matching only SQLite's own wording for "file is not a database" and "database disk image is malformed" — never a catch-all. Deleting a repository's session history (`cleanStorage`) is the most destructive action either module takes, so any unrecognized failure (permission denied, disk full, I/O error, a missing parent directory, a merely non-writable-but-readable database) defaults to `structural: false` / `usable: true` and is left alone rather than wiped. Only a positive corruption classification routes into `cleanStorage`, the same clean-slate path `restoreCache` already uses for cache-corruption and storage-version mismatches.

### Cache Save Result Contract

The outcome shape and what each outcome means are described under [What a Save Reports](#what-a-save-reports). This section covers how a result becomes a state value and where that value is written.

`toCacheSaveStateValue` (`src/shared/cache-save-result.ts`) maps a `CacheSaveResult` to one of five `CacheSaveStateValue`s (`durable`, `store-only`, `skipped`, `declined-for-safety`, `not-persisted`) via `OUTCOME_TO_STATE_VALUE`, a `satisfies Record<CacheSaveOutcome, ...>`-pinned table (the same exhaustiveness pattern as `RESPONSE_SURFACE_POLICIES` in `packages/runtime/src/agent/prompt.ts`): a new outcome added to the union without a case here fails `check-types` rather than silently mapping to nothing. `cache-rejected`/`cache-error` map to `store-only` when `storePersisted` is true, `not-persisted` otherwise — a store-only save is durable through the other backend, never inferred as a retry-worthy failure.

`src/harness/phases/cleanup.ts` writes that value on every path a result exists (not just the successful one) to three places: `core.saveState(STATE_KEYS.CACHE_SAVED, ...)` for the post hook, `setCacheSaveResultOutput` (`src/harness/config/outputs.ts`) for the `cache-save-result` Action output (declared in `action.yaml`), and `writeCacheSaveResultSummary` (`src/features/observability/job-summary.ts`) for a standalone "Session Persistence" job-summary row — written separately from `writeJobSummary` because the save happens in cleanup, after `runFinalizeWithResult` has already written and flushed the main summary table. `src/harness/post.ts` reads `CACHE_SAVED` back via `parseCacheSaveStateValue` (absent or unrecognized values, e.g. from an older action version, fail toward `not-persisted` — retry, never skip) and skips its retry on `durable`/`store-only`/`skipped`/`declined-for-safety`, retrying only on `not-persisted`. The `declined-for-safety` skip is not an optimization like the other three (the rationale is in [[Background Subagents and Ownership]]); unlike `not-persisted`, which always retries because the post hook is the last chance to persist state. The post hook cannot set the `cache-save-result` output for its own retry: `runs.post:` steps execute after every other step in the job, so no step could exist to read a value set there; it writes its own job-summary row instead, since that may report a red state the main step's summary never saw.

### Invocation Identity (job-qualified keys)

`getInvocationIdentity` (`packages/runtime/src/shared/invocation-identity.ts`, re-exported by `src/shared/env.ts`) supplies the job-level component that the run ID and attempt (which name the _workflow run_, not the job; see [Cache Strategy](#cache-strategy)) lack: the sanitized `GITHUB_JOB`, plus `-m<8 hex>` — a short hash of the canonicalized matrix context — for a matrix leg. It is deterministic (no random nonce), so a re-run of the same job derives the same identity, and it is derived from env (`GITHUB_JOB`, `INPUT_MATRIX-CONTEXT`) rather than handed off through state, so the main step and the post-action hook always agree. The `matrix-context` input defaults to `${{ toJSON(matrix) }}` in `action.yaml` (`matrix` is an allowed context for input defaults in the action metadata schema); `null`/`{}`/empty add nothing, and outside a runner (`GITHUB_JOB` unset) the identity is `null` and the segment is omitted.

| Surface | Format | Where |
| --- | --- | --- |
| Cache save key | `{primary}-{runId}-{runAttempt}[-{identity}]` | `buildSaveCacheKey` (`src/services/cache/cache-key.ts`) |
| Log artifact name | `opencode-logs-{runId}-{runAttempt}[-{identity}]` | `buildLogArtifactName` (`src/services/artifact/upload.ts`) |
| Schedule session key | `schedule-{cronHash}-{runId}[-{identity}]` | `buildLogicalKey` (`packages/runtime/src/session/logical-key.ts`) |
| Dispatch session key | `dispatch-{runId}[-{identity}]` | same |
| Issue / PR / discussion session keys | `issue-{n}`, `pr-{n}`, `discussion-{n}` — unchanged | same |

The identity goes _after_ `runId-runAttempt` in the save key, which keeps the restore prefixes matching (see [Cache Strategy](#cache-strategy)). A re-run of the same job gets a new `runAttempt` (fresh, savable cache key and artifact name) but the same run-scoped session key — the logical key is deliberately run-scoped, not attempt-scoped, so a re-run continues its session. Only run-scoped keys (schedule, dispatch) are job-qualified: they name the _run_, so the executing job is part of the entity. Entity-bound keys name a GitHub object and intentionally stay shared across jobs and runs. Known limit: matrix legs only differ when the leg's matrix values differ, and two calls of one reusable workflow whose inner job id is identical share `GITHUB_JOB`.

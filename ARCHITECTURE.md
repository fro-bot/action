# Architecture

This document describes the system design, invariants, and data flows for the fro-bot/agent monorepo. For directory layout and where to add new code, see [STRUCTURE.md](STRUCTURE.md). For operational knowledge, symbol tables, and commands, see [AGENTS.md](AGENTS.md).

> **Deep dives:** [Architecture Overview](docs/wiki/Architecture%20Overview.md) · [Execution Lifecycle](docs/wiki/Execution%20Lifecycle.md) · [Conventions and Patterns](docs/wiki/Conventions%20and%20Patterns.md)

## Bird's-Eye Overview

This monorepo ships its deployable surfaces from one codebase:

- **GitHub Action** — a CI harness that runs OpenCode agents in response to GitHub webhook events (issues, PRs, comments, reviews, scheduled runs, workflow dispatches). The Action entry points are `src/main.ts` and `src/post.ts`; the real logic lives in the 4-layer `src/` tree and `packages/runtime/`. Sessions persist across CI runs via GitHub Actions cache when the trigger permits cache writes, and via an S3-compatible object store; `issue_comment` and `issues` runs cannot write the cache and depend on the object store for continuity.
- **`@fro-bot/gateway`** (`packages/gateway/`) — a Discord-first daemon that listens for `@fro-bot` mentions in bound guild channels and runs OpenCode inside a sandboxed workspace container. Includes an operator web surface (Hono, gateway-net only), an inbound announce webhook, and an S3-backed coordination layer. The `/fro-bot dispatch` slash command is separate: it asks the bound repo's `fro-bot.yaml` workflow to run through the GitHub Actions API and returns the run URL, never touching the gateway's queue, cap or run-state.
- **`@fro.bot/harness`** (`packages/harness/`) — the patched OpenCode build package, retired from every runtime path: the Action and the gateway run stock OpenCode V2 only. Its release workflows are removed; the final build (`1.19.5+harness.bf7f7dfe`) and the published packages stay available, and the package source remains until its removal.

Supporting packages: `@fro-bot/runtime` (`packages/runtime/`) owns shared runtime primitives and version-pin constants; `@fro-bot/action` (`apps/action/`) is a thin wrapper whose build produces the committed root `dist/`; `@fro-bot/workspace-agent` (`apps/workspace-agent/`) is the Hono sidecar inside the workspace container. `@fro.bot/opencode-plugin` (`packages/opencode-plugin/`) is the OpenCode V2 plugin published to npm: the `session_*` tools, a guard that rejects `subagent` calls resuming a session, and opt-in run tracing. V2 skips a plugin that fails to load and keeps serving, so its id (`fro-bot.opencode-plugin`) is fixed and the surfaces confirm it by id. The Action and the workspace image load it; the gateway does not.

## Codemap

Symbols verified against the live source tree. Where a symbol has moved to `packages/runtime/`, the canonical location is noted. Per-directory `AGENTS.md` files list the finer-grained helpers; unabridged rows are in [Architecture Overview](docs/wiki/Architecture%20Overview.md#codemap-reference).

### Action / Root `src/`

| Symbol | Type | Location | Role |
| --- | --- | --- | --- |
| `run` | Function | `src/harness/run.ts` | Main entry, phase orchestration |
| `runPost` | Function | `src/harness/post.ts` | Post-action cache save |
| `runSetup` | Function | `src/services/setup/setup.ts` | Setup orchestration |
| `buildCIConfigV2` | Function | `src/services/setup/ci-config-v2.ts` | CI config assembly, passed to the server at start |
| `writeSystematicConfig` | Function | `src/services/setup/systematic-config.ts` | Systematic plugin config writer |
| `installPluginsV2` | Function | `src/services/setup/plugin-install-v2.ts` | Setup-time Systematic and fro.bot plugin install |
| `restoreCache` | Function | `src/services/cache/restore.ts` | Restore OpenCode state |
| `saveCache` | Function | `src/services/cache/save.ts` | Persist state; returns a `CacheSaveResult` |
| `toCacheSaveStateValue` | Function | `src/shared/cache-save-result.ts` | `CacheSaveResult` → `CACHE_SAVED` value |
| `checkpointDatabase` | Function | `src/services/cache/checkpoint.ts` | Merge SQLite WAL into the main DB |
| `executeOpenCodeV2` | Function | `src/features/agent/execution-v2.ts` | V2 execution orchestration |
| `runDrain` | Function | `src/harness/phases/execute.ts` | Drain phase for owned background work |
| `normalizeEvent` / `parseGitHubContext` | Function | `src/services/github/context.ts` | Raw payload → `NormalizedEvent`; global context → `GitHubContext` |
| `routeEvent` | Function | `src/features/triggers/router.ts` | Event routing |
| `postComment` | Function | `src/features/comments/writer.ts` | Create or update comment |
| `submitReview` | Function | `src/features/reviews/reviewer.ts` | Submit PR review |
| `parseActionInputs` | Function | `src/harness/config/inputs.ts` | Parse/validate inputs |
| `createLogger` | Function | `src/shared/logger.ts` | Logger with redaction |
| `ActionInputs` | Interface | `src/shared/types.ts` | Input schema |
| `NormalizedEvent` | Union | `src/services/github/types.ts` | 8-variant event union |
| `TriggerResult` | Interface | `src/features/triggers/types.ts` | Routing decision |

### `packages/runtime/` (canonical prompt + agent primitives)

`src/features/agent/prompt.ts` re-exports from `@fro-bot/runtime`; the implementations live here.

| Symbol | Type | Location | Role |
| --- | --- | --- | --- |
| `buildAgentPrompt` / `buildAgentContextSection` | Function | `packages/runtime/src/agent/prompt.ts` | XML-tagged prompt with authority hierarchy |
| `buildHarnessRulesSection` | Function | `packages/runtime/src/agent/prompt-thread.ts` | Non-negotiable harness rules |
| `sendPromptToSessionV2` | Function | `src/features/agent/prompt-sender-v2.ts` | Send prompt to a V2 session |
| `runPromptAttemptV2` | Function | `src/features/agent/retry-v2.ts` | Prompt with retry logic |
| `pollForSessionCompletionObservationV2` | Function | `src/features/agent/session-poll-v2.ts` | Poll for completion |
| `processEventStreamV2` | Function | `src/features/agent/streaming-v2.ts` | Process the V2 event stream |
| `startActionOpenCodeV2` | Function | `src/harness/phases/v2-server.ts` | V2 server lifecycle for the Action |
| `createLeaseLoop` | Function | `packages/runtime/src/coordination/lease-loop.ts` | Shared lock-lease renewal loop (Action and gateway) |
| `createOwnershipLedger` | Function | `packages/runtime/src/agent/ownership-ledger.ts` | Background subagent ownership ledger |
| `reconcileLedgerOnce` / `createLedgerReconciler` | Function | `packages/runtime/src/agent/ledger-reconcile.ts` | Settle dropped ledger entries |
| `createRemoteQuestionClientV2` | Function | `packages/runtime/src/agent/remote-question-client-v2.ts` | `question` form reply/cancel client |
| `TriggerDirective` | Interface | `packages/runtime/src/agent/prompt.ts` | Directive + appendMode for triggers |
| `DEFAULT_SYSTEMATIC_VERSION` | Constant | `packages/runtime/src/shared/constants.ts` | Pinned Systematic version |
| `DEFAULT_OPENCODE_VERSION` | Constant | `packages/runtime/src/shared/constants.ts` | Stock OpenCode V2 pin, derived from `opencode-v2-pin.json` (the only version the Action runs; a V1 `opencode-version` is rejected at input parsing) |
| `opencode-v2-pin.json` | JSON | `packages/runtime/src/shared/opencode-v2-pin.json` | Stock V2 version + asset sha256 |

### `packages/gateway/`

| Symbol | Type | Location | Role |
| --- | --- | --- | --- |
| `runMention` / `launchWork` | Function | `packages/gateway/src/execute/run.ts` | Mention lifecycle; fire-and-return web launch |
| `buildDiscordPrompt` | Function | `packages/gateway/src/execute/prompt.ts` | Discord prompt builder |
| `buildOperatorApp` | Function | `packages/gateway/src/web/server.ts` | Operator Hono app factory |
| `createWorkflowDispatcher` | Function | `packages/gateway/src/github/dispatch.ts` | `/fro-bot dispatch` workflow-dispatch adapter |
| `createDiscordApprovalOnPending` | Function | `packages/gateway/src/approvals/discord-transport.ts` | Discord approval transport |
| `createRequestGate` | Function | `packages/gateway/src/approvals/request-gate.ts` | Shared approval/question settlement gate |
| `createQuestionRegistry` | Function | `packages/gateway/src/approvals/question-registry.ts` | Question family of the gate |
| `createQuestionCoordinator` | Function | `packages/gateway/src/approvals/question-coordinator.ts` | Per-run `question.*` event seam |
| `createDiscordQuestionOnRegistered` | Function | `packages/gateway/src/approvals/discord-question-transport.ts` | Discord question transport |
| `buildPendingQuestionsRoute` / `buildQuestionDecisionRoute` | Function | `packages/gateway/src/web/operator/{pending-questions-route,question-decision-route}.ts` | Question list and answer/skip routes |
| `recoverStaleRuns` | Function | `packages/gateway/src/execute/recovery.ts` | Stale-run sweeps |
| `classifyInspectResult` | Function | `packages/gateway/src/execute/provenance.ts` | `inspect()` → failure or `CheckoutProvenance` |
| `parseOperatorCheckoutProvenance` | Function | `packages/gateway/src/operator-contract/provenance.ts` | Persisted provenance → operator DTO |
| `inspectCheckout` | Function | `apps/workspace-agent/src/inspect.ts` | `POST /inspect` read-only checkout report |
| `executeClone` | Function | `apps/workspace-agent/src/clone.ts` | `POST /clone` via root staging + handoff |
| `executeUpdate` | Function | `apps/workspace-agent/src/update.ts` | `POST /update` journaled fast-forward |
| `previewRecovery` / `executeRecovery` | Function | `apps/workspace-agent/src/recover.ts` | `POST /recover/preview` and `/recover` |
| `listBackups` / `deleteBackup` | Function | `apps/workspace-agent/src/backups.ts` | `/backups/:owner/:repo[/:id]` handlers |
| `buildOpencodeLaunchSpec` | Function | `apps/workspace-agent/src/opencode-server.ts` | Single OpenCode launch spec (agent uid, allowlisted env) |
| `gitInvocation` | Function | `apps/workspace-agent/src/git-safety.ts` | Neutralized credential-free git invocation |
| `createApp` | Function | `apps/workspace-agent/src/server.ts` | Control-API Hono app; required `auth` union |
| `withRepoLock` | Function | `apps/workspace-agent/src/repo-mutex.ts` | Per-repo mutation mutex and maintenance hold |
| `createRecoverCheckoutCommand` / `createCheckoutBackupCommand` | Function | `packages/gateway/src/discord/commands/{recover-checkout,checkout-backup}.ts` | `/fro-bot recover-checkout` and `checkout-backup` |
| `createCancelCommand` / `resolveCancelTarget` | Function | `packages/gateway/src/discord/commands/{cancel,cancel-target}.ts` | `/fro-bot cancel`: server-side run targeting, then the shared `cancelRun` engine |
| `OPERATOR_CONTRACT_VERSION` | Constant | `packages/gateway/src/operator-contract/version.ts` | Pinned operator contract version (`1.16.0`) |
| `resolveClient` / `parseCanonicalAddress` | Function | `packages/gateway/src/web/ingress/{resolve-client,canonical-address}.ts` | Trusted-proxy-aware client address; strict IP parser |
| `createPushHealthTracker` / `observePushAdapterHealth` | Function | `packages/gateway/src/web/operator-push/{push-health,push-health-adapter}.ts` | Passive operator push health |

## Invariants

These are CI-enforced constraints. Violating any of them breaks the build or the system contract.

1. **4-layer import rule.** The root `src/` tree is strictly layered: `shared/` → `services/` → `features/` → `harness/`. Each layer may only import from layers below it. Cross-layer imports in the wrong direction are a type error and a lint error.
2. **Committed `dist/` must stay in sync.** CI runs `bun run build` and fails if `git diff dist/` shows changes. The pre-push hook enforces the same check locally. Never edit `dist/` by hand.
3. **Strict booleans.** No implicit falsy checks (`!value`). Use explicit comparisons (`=== null`, `=== undefined`, `.length === 0`). Enforced by ESLint.
4. **Functions only — no classes for stateful patterns.** Closures, not ES6 classes, carry state across the codebase (the only classes are a handful of `Error` subclasses in the gateway). Enforced by convention and code review.
5. **Exactly one comment or review per invocation (Response Protocol).** Exactly one GitHub comment or PR review is delivered per Action run. For every trigger except `workflow_dispatch`/`schedule` this is **action-enforced**: the model writes its response to a run-scoped file and the harness posts it once via the Octokit writers, binding the target and surface to the trusted event. For `workflow_dispatch`/`schedule` the model still self-posts via `gh`, prompt-enforced in `buildHarnessRulesSection()`. A mention event the operator lists in `credential-events` stays action-enforced: the model gets the credential for requested work (branch, commit, push, PR) but never posts the reply, and the brokered push is off for it.
6. **`NormalizedEvent` is never bypassed.** All webhook payloads must pass through `normalizeEvent()` before routing. The router never reads `context.payload` directly. Raw event access is an anti-pattern caught in code review.
7. **No type suppression.** `as any`, `@ts-ignore`, and `@ts-expect-error` are forbidden project-wide.
8. **Redaction-before-query (gateway operator surface).** On operator-web routes, the denylist check runs after the server-owned binding lookup (the predicate consumes the binding's deny keys) and before any run-state read or GitHub API call. Repo access is bindings-only (bound and not denylisted, no GitHub-rights check). A repo redacted in `metadata/repos.yaml` is never queried and never reaches the audit stream. Cold-start failure → deny all (fail-closed). Discord surfaces do not currently consult the denylist post-binding.
9. **Client identity is never guessed, and derived accounting keys never stand in for exact identity (gateway ingress).** The client behind every public operator-surface request is a `ResolvedClientAddress` from `resolveClient()` (`packages/gateway/src/web/ingress/resolve-client.ts`) against the configured `OperatorIngressPolicy`. Trust and binding decisions use only its exact canonical identity (`.canonical`); the derived `.accountingKey` (IPv6 → /64, IPv4 → /32) only buckets traffic, after `resolveClient`. An unresolvable request rejects before any bucket or state entry is allocated, never collapsed onto a shared fallback key. `GATEWAY_OPERATOR_TRUSTED_PROXIES` is required whenever the operator surface is enabled (see Operator Ingress Trust Policy below).

> See also: [Conventions and Patterns](docs/wiki/Conventions%20and%20Patterns.md)

## Data Flow

Three distinct execution flows operate in this system. They share the `packages/runtime/` primitives but have separate entry points, triggers, and lifecycles.

### 1. Action Phase Pipeline

Triggered by a GitHub webhook event dispatched to the Action runner.

```
main.ts
  └─→ harness/run.ts (run)
        │
        ├─→ bootstrap phase
        │     parseActionInputs → ensureOpenCodeAvailable
        ├─→ routing phase
        │     parseGitHubContext → normalizeEvent → routeEvent (TriggerResult; skip if no match)
        ├─→ dedup phase
        │     skip if the agent already ran for this PR/issue within the dedup window
        ├─→ coordination-lock phase
        │     per-repo Action lock (`action.json`) when S3 is enabled; fail closed on lock error
        ├─→ acknowledge phase
        │     acknowledgeReceipt (reaction + comment stub)
        ├─→ cache-restore phase
        │     S3 first → Actions cache; repair the restored SQLite database (WAL checkpoint or
        │     clean slate); startActionOpenCodeV2 starts the V2 server
        ├─→ session-prep phase
        │     processAttachments → buildAgentPrompt (packages/runtime)
        ├─→ execute phase
        │     executeOpenCodeV2 → sendPromptToSessionV2 → runPromptAttemptV2 → processEventStreamV2 (SSE)
        │     (permission asks auto-denied; `question` tool never offered; adopted background
        │      children tracked by a per-invocation OwnershipLedger)
        ├─→ drain phase
        │     runDrain: owned background work settles before anything below publishes,
        │     persists, or releases (bounded by the run's deadline)
        ├─→ review-reconciliation phase
        │     reconcile formal review state after agent execution
        ├─→ finalize phase
        │     set outputs → writeJobSummary → deliver the response contract (review-required,
        │     review-permitted, or comment-only from trusted routing context)
        └─→ cleanup phase
              prune sessions → shutdown server → sync artifacts → saveCache (declined as
              `ownership-declined` when a live writer cannot be ruled out) → CACHE_SAVED state
              → release lock in finally

post.ts (separate Action step)
  └─→ harness/post.ts (runPost)
        └─→ saveCache retry unless CACHE_SAVED is durable/store-only/skipped/declined-for-safety
```

> See also: [Execution Lifecycle](docs/wiki/Execution%20Lifecycle.md#annotated-action-phase-pipeline)

### 2. Gateway Mention-Loop

Triggered by an `@fro-bot` mention in a Discord guild channel bound to a repo.

```
Discord messageCreate event
  └─→ packages/gateway/src/discord/mentions.ts
        │
        ├─→ thread guard (skip if already in a thread)
        ├─→ authorization gate (REST member fetch, role or ManageChannels; fail closed)
        ├─→ binding lookup (S3 object-store index → RepoBinding)
        └─→ runMention (packages/gateway/src/execute/run.ts)
              │
              ├─→ concurrency cap + per-channel FIFO queue → thread creation on source message
              ├─→ S3 conditional-write lock (coordination/lock.ts; the lease loop renews the lease)
              ├─→ checkout preparation (under the repo lock, before EXECUTING)
              │     POST /update (clone only on `no-checkout`) → CheckoutProvenance persisted
              │     with EXECUTING; refused/failed ends the run with a CheckoutPreparation reply
              │     (a `dirty` refusal first tries one automatic recovery, then updates again)
              ├─→ run-state lifecycle: PENDING → ACKNOWLEDGED → EXECUTING
              ├─→ execute/run-core-v2.ts
              │     buildDiscordPrompt → OpenCode (workspace:9200, bearer auth)
              │     → SSE event stream → discord/streaming.ts → thread reply
              ├─→ background dispatch observation: completed `task` with
              │     state.metadata.background === true → ledger.adopt + coordinator.addOwnedSession
              ├─→ tool approval (root or adopted descendant)
              │     permission.asked → Discord embed (Approve/Deny) → approval registry; a terminal
              │     Discord delivery failure auto-denies on the server
              ├─→ agent question (root or adopted descendant)
              │     question.asked → question registry (deadline from the budget left) → web SSE
              │     frame or Discord prompt → answer/skip, or deadline skip with an empty reply
              │     (pending approvals and questions pause the inactivity watchdog)
              └─→ completion
                    root session.idle with an adopted dispatch → drain (ledger settlement, child
                    notices, root freshness); provenance line appended to the final reply
                    run → COMPLETED; heartbeat stop; lock release
                    on failure → FAILED; coarse error reply to thread
```

> See also: [Architecture Overview](docs/wiki/Architecture%20Overview.md#annotated-data-flow) · [Operator Web Control Surface](docs/wiki/Operator%20Web%20Control%20Surface.md)

## Cross-Cutting Concerns

### Redaction and Logging Gate

Every function takes an injected `logger` parameter (never `console.log`). The logger (`createLogger` in `src/shared/logger.ts`) auto-redacts secrets and sensitive values before any log line is emitted. In the gateway, the operator denylist gate (`packages/gateway/src/operator-contract/redaction.ts`, `REDACTION_OBLIGATION`) enforces that redacted repo identity is never stored, logged, or returned — only deny keys (`databaseId` / `nodeId`) are retained.

> See also: [Conventions and Patterns](docs/wiki/Conventions%20and%20Patterns.md)

### NormalizedEvent Discriminated Union

All GitHub webhook payloads are normalized through `normalizeEvent()` (`src/services/github/context.ts`) into a typed `NormalizedEvent` discriminated union (`src/services/github/types.ts`) with 8 variants before any routing logic runs. The router (`routeEvent`) operates exclusively on `NormalizedEvent`; raw `context.payload` access is forbidden. This is Invariant 6 above.

> See also: [Execution Lifecycle](docs/wiki/Execution%20Lifecycle.md)

### XML-Tagged Prompt Architecture

The invariant system policy (`buildSystemPolicy`, `packages/runtime/src/agent/system-policy.ts`) holds every delivery and surface rule and no run values. `executeOpenCodeV2` writes it, with the `system-prompt-append` text, to the root session's instruction entries before each prompt; a failed write ends the run unprompted. The XML-tagged user turn (`buildAgentPrompt`, `packages/runtime/src/agent/prompt.ts`) opens with the `<delivery_selector>` that governs delivery, then reference data, then `<task>` and the subordinate `<user_supplied_instructions>`.

> See also: [Prompt Architecture](docs/wiki/Prompt%20Architecture.md)

### Two-Layer Session Management

Session persistence spans two layers that are easy to conflate. The **agent-side** layer is the Fro Bot plugin's native session tools, which let the model query prior sessions during execution. The **action-side** layer is the Action's V2 session reads (prior-work search, logical-key resolution) and pruning around the run; it writes no run summary. Both read the same V2 session store through the server's HTTP routes; neither calls the other directly.

> See also: [Session Persistence](docs/wiki/Session%20Persistence.md) — canonical reference for the native tool inventory, config-dir registration, fallback behavior, and detailed session lifecycle.

### SQLite WAL Checkpoint Repair (Cache Bootstrap Trap)

`checkpointDatabase` (`src/services/cache/checkpoint.ts`) merges the session database's write-ahead log into `opencode.db` in `saveCache` (`src/services/cache/save.ts`) and again in `runCacheRestore` (`src/harness/phases/cache-restore.ts`), so a poisoned newest cache entry heals in place.

- Success is judged by the WAL's on-disk size, never the pragma's `checkpointed` count. Only `opencode.db` crosses either transport (`DB_V2_TRANSPORTABLE_BASENAMES`, `buildCachePaths`).
- The server must be quiescent first: `OpenCodeV2ServerHandle.shutdown()` (`packages/runtime/src/agent/server-v2.ts`) waits for the child to exit, and `cleanup.ts` awaits it before saving.
- `src/services/cache/integrity.ts` and `sqlite-errors.ts` wipe session history only on a positively classified corruption.

> See also: [Session Persistence](docs/wiki/Session%20Persistence.md#sqlite-wal-checkpoint-repair-cache-bootstrap-trap)

### Cache Save Result Contract

`saveCache` returns a `CacheSaveResult` (`src/shared/cache-save-result.ts`), never a boolean: independent `cachePersisted` / `storePersisted` axes plus a named `CacheSaveOutcome`, mapped by `toCacheSaveStateValue` through a `satisfies Record<CacheSaveOutcome, ...>` table so an unmapped outcome fails `check-types`.

- `cache-rejected` is an inference (`@actions/cache`'s `-1` hides the cause); never derive the cause from trigger or runner config.
- `ownership-declined` maps to `declined-for-safety`, never `not-persisted`: `src/harness/post.ts` retries only `not-persisted`, and unknown state values fail toward retry.
- `runCleanup` (`src/harness/phases/cleanup.ts`) writes the value to `STATE_KEYS.CACHE_SAVED`, the `cache-save-result` output, and a job-summary row.

> See also: [Session Persistence](docs/wiki/Session%20Persistence.md#cache-save-result-contract)

### Invocation Identity (job-qualified keys)

`getInvocationIdentity` (`packages/runtime/src/shared/invocation-identity.ts`) adds the job-level component that `GITHUB_RUN_ID` + `GITHUB_RUN_ATTEMPT` lack: sanitized `GITHUB_JOB`, plus `-m<8 hex>` for a matrix leg. It is deterministic and derived from env, never handed off through state.

- The cache save key (`buildSaveCacheKey`) and the log artifact name carry it after `runId-runAttempt`; schedule/dispatch session keys (`buildLogicalKey`, `packages/runtime/src/session/logical-key.ts`) carry it after the run ID only, so a rerun resumes the same session.
- Entity-bound keys (`issue-{n}`, `pr-{n}`, `discussion-{n}`) stay unqualified; logical keys stay run-scoped, not attempt-scoped.

> See also: [Session Persistence](docs/wiki/Session%20Persistence.md#invocation-identity-job-qualified-keys)

### S3 Conditional-Write Locks (Gateway `repo.json`, Action `action.json`)

Per-repo S3 conditional-write locks (`If-None-Match` / `If-Match`) built by `getLockKey` (`packages/runtime/src/coordination/lock.ts`): gateway runs exclude each other on `locks/repo.json`, Action runs on `locks/action.json`; the surfaces do not exclude each other. The Action acquires in `src/harness/phases/acquire-lock.ts` (15-minute TTL) and releases in `cleanup.ts`; both surfaces renew through one `createLeaseLoop` (`packages/runtime/src/coordination/lease-loop.ts`).

- With S3 configured, a lock error fails the Action closed; a contended Action exits 0 as `skipped`; a run without the lock never persists session state.
- Ordinary renewal and release are guarded by the lock's ETag (`If-Match`). Adopting a renewal whose result was lost, and ownership-based cleanup (the gateway's release retry, the post hook's delete), check the acquisition instead: holder id, job or run id and the per-acquisition `acquisition_token`. A record without a token is never adopted.
- The Action holder id stays `action:<runId>:<attempt>`; older agent versions match exactly that shape. The job identity rides in `holder_job`.
- The gateway corroborates every expired lease before replacing it (`ConfirmExpiredHolder` `clear`, via `packages/gateway/src/execute/repo-quiescence-v2.ts`). Only the Action reclaims an expired lease directly, and only from an Action holder (`reclaimableWithoutConfirmation`). This is snapshot corroboration, not fencing.

> See also: [Execution Lifecycle](docs/wiki/Execution%20Lifecycle.md#s3-conditional-write-locks-gateway-repojson-action-actionjson)

### Background Subagent Ownership Ledger (Gateway)

`runMention` creates a per-run `OwnershipLedger` (`packages/runtime/src/agent/ownership-ledger.ts`) for `runOpenCodeCoreV2` (`packages/gateway/src/execute/run-core-v2.ts`), keyed on child session id (never job id). Entries are `outstanding`, `settled`, or `unknown`, and `unknown` blocks both `isDrainComplete()` and `isPersistenceSafe()`.

- Root `session.idle` with a non-empty ledger enters drain. The drain-completion gate (`execute/drain-completion-v2.ts`) releases the run only when the ledger is drained, every queued notice has been delivered, root idle evidence is current, and the run's directory has stayed quiet. Reconciliation settles tracked entries only; it never adopts.
- Teardown settles through `settleOwnedSessionsV2`; an unconfirmed root or child means `quarantined` (held lock, no slot hand-off).
- The `@fro.bot/opencode-plugin` guard refuses every `subagent` resume on the workspace server, so each background job has its own child session.
- A run is admitted only when the workspace's `/readyz` `opencodeVersion` is major 2 or higher; the image refuses to build or start on anything else.

> See also: [Background Subagents and Ownership](docs/wiki/Background%20Subagents%20and%20Ownership.md#background-subagent-ownership-ledger-gateway)

### Background Subagent Ownership Ledger (Action)

`runExecute` (`src/harness/phases/execute.ts`) creates one `OwnershipLedger` per invocation and threads it to `processEventStreamV2` (`src/features/agent/streaming-v2.ts`). Settlement comes only from the injected `<task id state>` notice on the root session; a descendant's `session.idle` / `session.error` never ends the root's turn.

- `runDrain` runs between execute and review reconciliation: reconcile, poll `isDrainComplete()` to the shared deadline, then abort whatever is not `settled`. `runCleanup` consumes `isPersistenceSafe()` (`ownership-declined`).
- `buildCIConfigV2` (`src/services/setup/ci-config-v2.ts`) strips `subagent_depth` from the operator config with a warning.
- On V2 the `@fro.bot/opencode-plugin` guard admits a `subagent` resume only for a child this run dispatched from the calling session, on the Action host, and refuses every other `sessionID`.
- The subagent notice log (`src/features/agent/subagent-notice-log.ts`) is diagnostic only and never an input to settlement. Notice bodies and descriptions are untrusted and never logged.

> See also: [Background Subagents and Ownership](docs/wiki/Background%20Subagents%20and%20Ownership.md#reconciliation-and-notices)

### Generation-Scoped Completion Evidence (Action)

The root's turn ends on the V2 terminal event (`observeRootTerminal`, `src/features/agent/session-poll-v2.ts`), read from the per-invocation `ActivityTrackerV2` (`src/features/agent/streaming-v2.ts`).

- `ledgerBlocksCompletion()` guards every admission point: an unsettled ledger entry holds completion.
- A provisional observation never releases a guard or authorizes completion; unavailable evidence reaches the watchdog or deadline, never a guessed success.

> See also: [Background Subagents and Ownership](docs/wiki/Background%20Subagents%20and%20Ownership.md#generation-scoped-completion-evidence-action)

### Approval Denial on Undeliverable Discord Notification

`createDiscordApprovalOnPending` (`packages/gateway/src/approvals/discord-transport.ts`) posts the approval embed. A TERMINAL Discord failure (`UnknownChannel` / `MissingAccess`, matched on `DiscordAPIError.code`, never message text) denies server-side via `approvalRegistry.rejectUndeliverable` rather than waiting out the budget, but only if the entry is still the same registration and still `open`. Retryable failures leave the entry open. The denial is logged at `error` with a distinct thread note.

> See also: [Operator Web Control Surface](docs/wiki/Operator%20Web%20Control%20Surface.md#approval-denial-on-undeliverable-discord-notification)

### Agent Questions (Gateway)

`question.asked` from the root session or an adopted background child is a second family of human wait next to tool approvals; asks from sessions the run does not own are ignored. `createRequestGate` (`packages/gateway/src/approvals/request-gate.ts`) is the single settlement path for both families: one-winner `open → claimed → confirmed` states, a registry-owned deadline, authoritative echo settlement, and exactly one terminal notification per request.

- Skip and deadline reply with an empty answer (the agent continues); reject is for cancel, teardown, and malformed or oversize asks only.
- `run-core-v2.ts` pauses the inactivity watchdog while any human wait is pending; the gauge never influences drain.
- Question and answer text is untrusted plain text: bounded and control-stripped (`approvals/question-detail.ts`), rendered inert, never logged. Options are named by index, never label.

> See also: [Operator Web Control Surface](docs/wiki/Operator%20Web%20Control%20Surface.md#agent-questions-gateway)

### Checkout Provenance (Gateway + Workspace)

Gateway runs share one checkout per repository and record what they started from. Under the repo lock and before `EXECUTING`, `launchWork` / `runMention` (`packages/gateway/src/execute/run.ts`) call `update()` (`POST /update`, `apps/workspace-agent/src/update.ts`) first; `ensureClone` runs only on `no-checkout`.

- Refused or failed updates end the run before `EXECUTING` as `checkoutPreparation` (`execute/provenance.ts`, `preparation-reply.ts`); a `ready` result becomes `CheckoutProvenance`, rendered as a code-written "started from" line, never model-written.
- `/inspect` (`apps/workspace-agent/src/inspect.ts`) treats the checkout as hostile input: git runs as the agent uid and fails closed.
- Checkout types are duplicated across `apps/workspace-agent` and `packages/gateway`, pinned by `scripts/checkout-types-drift-guard.test.ts`.

> See also: [Operator Web Control Surface](docs/wiki/Operator%20Web%20Control%20Surface.md#checkout-provenance-gateway--workspace)

### OpenCode Question Tool Disabled (Action)

Nobody can answer an interactive `question` in CI, so the Action denies it in its effective permissions (`buildPermissionRulesV2`, `packages/runtime/src/agent/permission-rules-v2.ts`) and cancels any form request that still reaches the CI stream. The gateway keeps the tool.

> See also: [Setup and Configuration](docs/wiki/Setup%20and%20Configuration.md#opencode-question-tool-disabled-action)

### Mitmproxy Egress Topology (Workspace)

The workspace container runs inside a sandboxed Docker Compose network. All outbound traffic from the workspace is routed through a `mitmproxy` instance on `egress-net`; the workspace itself is on `sandbox-net` with no direct internet access. The proxy enforces an allowlist of outbound hosts. The gateway reaches the workspace via Docker Compose service DNS (`workspace:9100` for the workspace agent, `workspace:9200` for the OpenCode reverse proxy).

```
workspace container (sandbox-net)
  └─→ mitmproxy (sandbox-net ↔ egress-net)
        └─→ internet (allowlisted hosts only)

gateway container (gateway-net)
  └─→ workspace:9100  (workspace-agent clone/inspect control API, bearer auth)
  └─→ workspace:9200  (OpenCode reverse proxy, bearer auth)
```

### Workspace UID Isolation (Service vs. Agent)

The workspace-agent **service** (`apps/workspace-agent/src/main.ts`) stays root with a reduced capability set (`deploy/compose.yaml`); **OpenCode and everything it spawns** run as the unprivileged `opencode` account (uid/gid `10001`). `apps/workspace-agent/src/identity.ts` is the single source for ids, homes, and state directory names; `deploy/workspace.Dockerfile` must match.

- OpenCode spawns only through `buildOpencodeLaunchSpec` (`opencode-server.ts`): absolute path, agent uid, allowlist-built environment.
- Clone, update, and recovery run in root-owned staging, serialize per repository (`repo-mutex.ts`, sticky `maintenance-hold`), and journal root-owned (`journal.ts`).
- The `:9100` control API requires the `WORKSPACE_OPENCODE_TOKEN` bearer (`createApp`).
- Kernel boundaries are verified by `deploy/tests/isolation-harness.sh` and `deploy/validate-stack.sh`, not unit tests.

> See also: [Setup and Configuration](docs/wiki/Setup%20and%20Configuration.md#workspace-uid-isolation-service-vs-agent)

### Action Agent UID Isolation (`isolate-agent`)

With `isolate-agent`, the Action creates a per-run local user, hands it only the paths the agent needs, and launches the OpenCode server as that user inside a read-only view of the filesystem: a private mount namespace where only the checkout, the response, session and `gh` config directories, the agent's home and private temp directories are writable. Code: `packages/runtime/src/agent/sandbox-identity.ts` and `sandbox-view.ts`, `src/harness/phases/sandbox-lifecycle.ts`, `src/services/setup/sandbox-handoff.ts` and `sandbox-preflight.ts`.

- Published installs only: the preflight refuses a local `uses: ./`, an alias or a symlinked install. `_actions` is a reserved subtree no handoff grant may touch.
- Every process-producing step goes through `lifecycle.launch`, and the lifecycle is the sole owner of signal handling while a sandbox is live.
- The handoff happens after the held-claim clear and before the spawn. The exit order is fixed: shut down the server; `release` waits for every in-flight `lifecycle.launch` before it verifies teardown and takes files back; kill every member of the launch's mount namespace and confirm it is empty, kill and verify every sandbox process, take files back, then read, publish and persist. A dead launcher is never the confirmation.
- An unconfirmed stop or unsafe take-back fails the run and declines publication and persistence; the post hook never retries a save for an isolated run.
- Provider keys and remote MCP `headers` never reach the agent's user: a key proxy child (`packages/runtime/src/agent/key-proxy.ts`) holds them and serves provider routes and `/mcp/<id>` routes. It starts first and stops last.
- Grants outside the writable set are read and execute only, and narrow: the agent's `PATH` mirrors the runner's, and only tool roots that `PATH` needs are granted (`src/services/setup/sandbox-tool-roots.ts`). Never grant the runner home.
- Logs are published only from the run's own snapshot (`src/harness/phases/log-snapshot.ts`); the shared log directory is never a fallback.
- Runner-side git runs through `src/features/delegated/trusted-git.ts` against metadata restored from a pre-agent copy; reads of sandbox-writable paths refuse symlinks and special files (`packages/runtime/src/shared/safe-read.ts`).

> See also: [Setup and Configuration](docs/wiki/Setup%20and%20Configuration.md#withholding-is-not-an-os-boundary), [key proxy](docs/wiki/Setup%20and%20Configuration.md#isolate-agent-the-key-proxy)

### Run Tracing (Action + Plugin)

Opt-in OpenTelemetry tracing of a run. `@fro.bot/opencode-plugin` (`packages/opencode-plugin/src/tracing/`) turns hook calls and session events into GenAI spans and exports them over OTLP/HTTP through the shared scrubber and exporter in `packages/runtime/src/tracing/`, which the plugin bundles inline (its built output imports only `effect`, `@opencode/plugin` and `node:` modules). In the Action, a relay child (`dist/trace-relay.js`, supervised by `src/harness/phases/trace-relay-process.ts`) forwards the plugin's spans. The Action sends its own run trace directly (`src/shared/lifecycle-tracer.ts`, `src/harness/post-trace.ts`), scrubbed of every secret the run masks (`src/shared/secret-registry.ts`).

- Only the operator turns tracing on or picks the destination: Action inputs, or a user-owned settings file for a local session. Plugin options, project config and repository content never do.
- The server gets only the relay's loopback address and the run identity (`packages/runtime/src/agent/tracing-launcher.ts`), never the credential or collector host.
- Fail-soft: tracing never joins the abort signal, the sandbox outcome or the persistence decision.
- Cancellation goes through the sandbox's own signal handler only: it marks the run cancelled (writes check the flag before submitting), ends the open spans and starts the trace export beside the teardown. Preparing the spans is bounded by construction (every string and every span's text has a cap, and text over a cap is replaced whole, never cut), yields to the event loop between spans, and stops after a fixed budget from the signal, dropping and counting the spans left, so it never holds up the teardown. A run without `isolate-agent` has no handler and ends on a signal as it always did.

> See also: [Setup and Configuration](docs/wiki/Setup%20and%20Configuration.md#tracing-a-run)

### Operator Ingress Trust Policy (Gateway)

`packages/gateway/src/web/ingress/` decides which address on an operator request is the client behind the TLS proxy. One explicit `OperatorIngressPolicy` (`policy.ts`) is `direct` or `trusted-proxy` with a non-empty tuple of **exact** peers from `GATEWAY_OPERATOR_TRUSTED_PROXIES` (`packages/gateway/src/config.ts`); invalid values fail at startup.

- `resolveClient` (`resolve-client.ts`) is the only intended producer of `ResolvedClientAddress`: an untrusted socket wins and `X-Forwarded-For` is ignored; for a trusted peer the strictly parsed chain is walked from the socket end to the first untrusted address, and malformed or all-trusted chains reject.
- Abuse accounting uses the derived `accountingKey` (IPv6 /64, IPv4 /32); the OAuth state keeps the exact `boundAddress`.

> See also: [Operator Web Control Surface](docs/wiki/Operator%20Web%20Control%20Surface.md#operator-ingress-trust-policy-gateway)

### Effect / Result Boundary (Gateway)

`packages/gateway/` is the only package in the monorepo that uses `effect`. The Action and `packages/runtime/` stay on hand-rolled `Result<T, E>` from `@bfra.me/es`. The boundary adapter is `packages/gateway/src/runtime-effect.ts`, which wraps every `@fro-bot/runtime` function the gateway uses. All gateway code outside that file works exclusively in `Effect.Effect<A, E, R>`.

### Systematic Plugin Install (Setup-Time, Not Server-Boot)

`installPluginsV2` (`src/services/setup/plugin-install-v2.ts`) installs `@fro.bot/systematic` and `@fro.bot/opencode-plugin` at exact versions during setup, before the server starts and before `saveToolsCache`, so a degraded npm registry never stalls server boot. Each install is bounded, and a failure fails startup with a named error.

> See also: [Setup and Configuration](docs/wiki/Setup%20and%20Configuration.md#systematic-plugin-install-setup-time-not-server-boot)

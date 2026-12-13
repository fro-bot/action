---
type: architecture
last-updated: "2026-12-07"
updated-by: "293b21ed"
sources:
  - src/harness/phases/sandbox-lifecycle.ts
  - src/harness/phases/delivery-check.ts
  - src/harness/config/outputs.ts
  - src/services/setup/sandbox-preflight.ts
  - packages/runtime/src/agent/key-proxy.ts
  - packages/runtime/src/session/generation.ts
  - packages/runtime/src/agent/server-v2.ts
  - packages/runtime/src/agent/directory-quiescence-v2.ts
  - src/harness/phases/execute-v2.ts
  - src/features/agent/execution-deadline.ts
  - packages/gateway/src/execute/run-core-shared.ts
  - src/harness/phases/release-v2.ts
  - packages/gateway/src/execute/run-core-v2.ts
  - packages/gateway/src/approvals/run-grants.ts
  - packages/opencode-plugin/src/index.ts
  - apps/workspace-agent/src/opencode-server-v2.ts
  - apps/workspace-agent/src/opencode-proxy-v2.ts
  - src/main.ts
  - packages/runtime/src/shared/opencode-v2-pin.json
  - src/post.ts
  - src/harness/run.ts
  - src/harness/phases/trace-relay-process.ts
  - packages/runtime/src/agent/response-delivery.ts
  - src/harness/outcome.ts
  - src/harness/post.ts
  - packages/runtime/src/agent/ownership-ledger.ts
  - packages/runtime/src/agent/ledger-reconcile.ts
  - packages/runtime/src/coordination/run-state.ts
  - packages/gateway/src/execute/settle-owned-sessions-v2.ts
  - packages/gateway/src/execute/recovery.ts
  - src/harness/config/state-keys.ts
  - src/services/cache/save.ts
  - src/shared/cache-save-result.ts
  - packages/runtime/src/index.ts
  - packages/runtime/src/coordination/types.ts
  - packages/harness/src/cli.ts
  - packages/harness/src/opencode.ts
  - packages/harness/src/run-passthrough.ts
  - packages/harness/src/resolve-binary.ts
  - packages/harness/src/exec-binary.ts
  - packages/harness/src/integrate.ts
  - packages/gateway/src/main.ts
  - packages/gateway/src/execute/run.ts
  - packages/gateway/src/execute/checkout-recovery.ts
  - packages/runtime/src/object-store/settings.ts
  - packages/runtime/src/repo/slug.ts
  - packages/gateway/src/http/server.ts
  - packages/gateway/src/discord/commands/dispatch.ts
  - packages/gateway/src/discord/commands/fro-bot.ts
  - packages/gateway/src/github/dispatch.ts
  - packages/gateway/src/github/app-client.ts
  - packages/gateway/src/web/server.ts
  - packages/gateway/src/web/ingress/resolve-client.ts
  - packages/gateway/src/approvals/coordinator.ts
  - packages/gateway/src/approvals/request-gate.ts
  - packages/gateway/src/approvals/question-registry.ts
  - packages/runtime/src/agent/remote-client-v2.ts
  - packages/runtime/src/agent/filter-env.ts
  - packages/runtime/src/agent/error-format/types.ts
  - src/features/triggers/skip-conditions-pr.ts
  - src/features/delegated/brokered-push.ts
  - packages/harness/harness.config.json
  - apps/workspace-agent/src/main.ts
  - apps/workspace-agent/src/server.ts
  - apps/workspace-agent/src/update.ts
  - apps/workspace-agent/src/recover.ts
  - apps/workspace-agent/src/journal.ts
  - apps/workspace-agent/src/handoff.ts
  - packages/gateway/src/workspace-api/client.ts
  - AGENTS.md
  - action.yaml
  - bunfig.toml
  - ARCHITECTURE.md
  - vitest.config.ts
  - scripts/vitest-home-isolation.ts
  - scripts/vitest-incomplete-run-reporter.ts
summary: "Monorepo structure, module map, and the boundary between gateway execution and workspace checkout management"
---

# Architecture Overview

Fro Bot Agent is a GitHub Action that runs OpenCode inside GitHub Actions workflows and preserves the agent's session state across CI runs via GitHub Actions cache when the trigger permits cache writes, and via an S3-compatible object store; `issue_comment` and `issues` runs cannot write the cache and depend on the object store for continuity. The codebase is TypeScript, ESM-only, targeting Node 24. Oh My OpenAgent and oMo Slim integrations have been removed.

## Monorepo Structure

The project is organized as a Bun workspace monorepo with two workspace areas:

| Package | Path | Purpose |
| --- | --- | --- |
| `@fro-bot/runtime` | `packages/runtime/` | Shared runtime library: agent prompt, session management, object store, coordination primitives, and shared utilities. Consumed by both the Action and the Gateway. |
| `@fro.bot/harness` | `packages/harness/` | Historical patched OpenCode V1 CLI and per-platform binary packages. Published builds remain available, but current Action setup does not install them. |
| `@fro-bot/gateway` | `packages/gateway/` | Discord gateway daemon. Listens for Discord mentions and slash commands, acquires the per-repo gateway lock (`repo.json`), and dispatches agent runs via the runtime. Built with Effect for typed error handling and structured concurrency. |
| Action root | `src/` + `apps/action/` | The GitHub Action itself. Contains the harness (orchestration phases), features (triggers, comments, reviews, observability), and service adapters (GitHub API, cache, setup). Imports `@fro-bot/runtime` for core logic. |
| `@fro.bot/opencode-plugin` | `packages/opencode-plugin/` | OpenCode V2 plugin providing workspace session-history tools and a pre-dispatch guard that admits a subagent resume only for a child the same run dispatched, on the Action host. |
| workspace-agent | `apps/workspace-agent/` | Sandboxed Hono HTTP service alongside the gateway. It clones, inspects, updates, and recovers checkouts in the workspace container; hosts an unprivileged OpenCode process behind a bearer-token proxy; and exposes health/readiness probes. |

The `apps/action/` directory holds thin entry points for the main step, post hook, provider-key proxy, and read-only filesystem-view builder. The first two delegate to `src/main.ts` and `src/post.ts`; the latter two run separately so privileged setup and provider credentials stay outside the model-driven process. The surfaces share the runtime package without sharing their orchestrators.

## Layered Architecture (Action)

Within the action (`src/`), the source tree follows a strict four-layer dependency hierarchy. Each layer may import only from layers below it — never sideways or upward.

| Layer | Directory | Responsibility |
| --- | --- | --- |
| 0 — Shared | `src/shared/` | Pure types, constants, utilities. Zero external dependencies beyond Node built-ins and `@actions/core`. |
| 1 — Services | `src/services/` | External adapters: GitHub API client, cache operations, environment setup. |
| 2 — Features | `src/features/` | Business logic: agent execution, event routing, comment/review posting, observability. |
| 3 — Harness | `src/harness/` | Workflow composition: the two entry points (`main.ts`, `post.ts`) and their orchestration phases. |

All layers may also import from `@fro-bot/runtime`, which is treated as a peer dependency at the same level as `src/shared/`. This layering prevents circular dependencies and keeps testability high — lower layers can be unit-tested without mocking upper ones.

## Dual Entry Points

### OpenCode generation boundary

The Action, the gateway and the workspace image run OpenCode V2 only. The Action's input parser rejects a V1 `opencode-version` before setup (`parseOpenCodeVersion`), and the execution backend is the `ExecutionBackend` contract in `src/harness/phases/execute-v2.ts`. The Action's only version is the digest-verified stock V2 pin. The gateway admits a run only when the workspace reports a major-2-or-higher `opencodeVersion`, and the workspace image refuses to build or start on anything else. To keep running V1, pin the Action to its last pre-cut release (`fro-bot/agent@v0.137.0`) and redeploy the previous image pair from GHCR.

V2 uses authenticated `/api/` routes, its event envelope, active sessions, forms, shell jobs, and queued session inboxes. The shared V2 primitives normalize these into the harness's activity and ownership vocabulary. In particular, V2 release requires a stable, quiet directory, rather than an empty ownership ledger alone; see [[Background Subagents and Ownership]].

### Action entry points

Shared execution policy no longer lives inside V1 implementation modules. The Action's deadline is in `src/features/agent/execution-deadline.ts`, and classified attempt results are in `attempt-outcome.ts`; the gateway's common sink, error, and ledger-hook contracts are in `packages/gateway/src/execute/run-core-shared.ts`. The Action and the gateway consume these boundaries.

The action defines two Node 24 entry points in `action.yaml`:

- **`dist/main.js`** — The primary execution path. Bootstraps the environment, routes the incoming GitHub event, acquires the per-repo Action lock (`action.json`; fail-closed when S3 is configured), acknowledges the request, runs the AI agent, finalizes results, and attempts a first cache save.
- **`dist/post.js`** — A post-action hook (RFC-017) that retries eligible Actions-cache saves, recovers a lock still owned by this invocation, and removes leftover run-scoped `gh` configuration when safe. It withholds the shared S3 session upload because it no longer holds the publication lease.

Both entry points are thin wrappers. `main.ts` delegates to `harness/run.ts`; `post.ts` delegates to `harness/post.ts`.

## Module Map

### Harness Package (`packages/harness/`)

`@fro.bot/harness` contains the historical patched OpenCode V1 CLI. Its LLM-merge integration method (`cortexkit/orw`) merged selected upstream refs onto a pinned release, then froze the reviewed integration SHA into per-platform binaries. Current execution uses digest-pinned stock V2 instead; the Action no longer accepts harness versions.

The retained CLI passes ordinary arguments through to its native binary, while `info`, `patches`, and `doctor` report provenance and health. The release and integration workflows and the broker-credential mint were removed with the V1 cut. Published artifacts remain available for consumers pinned to the pre-cut Action, not as a selectable backend in the current release.

The package ships as `@fro.bot/harness` (the main resolver) plus four per-platform packages (`@fro.bot/harness-linux-x64`, `-linux-arm64`, `-darwin-x64`, `-darwin-arm64`), each containing only its native binary. Its two commands have different roles: `harness` reserves provenance and maintenance subcommands, while `opencode` passes every argument directly to the native binary. Both passthrough paths share `run-passthrough.ts`, which resolves without a version-probe subprocess, forwards signals, and propagates the child's exit. Resolution selects an explicit native `OPENCODE_PATH`, then the platform package, and searches `PATH` only with `HARNESS_ALLOW_PATH_FALLBACK=1`; realpath and inode checks reject the shims themselves to prevent recursion. The advisory `postinstall` check is not required for command execution. Per-platform `optionalDependencies` are injected at publish time and are not listed in the workspace `package.json`. [[Setup and Configuration]] explains how Action setup separately verifies the requested version.

### Gateway Package (`packages/gateway/`)

The Discord gateway (`@fro-bot/gateway`) is a long-running daemon that bridges Discord mentions to Fro Bot agent runs and executes those runs end-to-end against a remote OpenCode server. Key modules:

**Discord** (`discord/`) — Client lifecycle wrapper (`client.ts`), slash command registry (`commands/`), mention handler (`mentions.ts`), channel helpers (`channels.ts`), presence updates (`presence.ts`), and streaming (`streaming.ts`). The streaming module relays OpenCode event output back into the Discord thread as the run progresses. The `/fro-bot` parent command hosts subcommands built through a shared guild-command factory (`guild-command.ts`) that owns the defer → guild-guard → authorize → work → failure-reply pipeline: `ping`, `add-project` (bind a repo to a channel), `clear-queue`, `cancel` (request cancellation of the executing run for the channel or run thread; see [[Operator Web Control Surface#Cancelling a Run]]), and `force-release-lock`. A `dispatch` subcommand (`commands/dispatch.ts`) is deliberately different from the mention path — instead of entering the gateway's per-channel queue or acquiring a local execution slot, it only asks GitHub Actions to accept a `workflow_dispatch` for the channel's bound repository and reports back the accepted run link. That request is issued through the gateway's GitHub App client and dispatch helper (`github/app-client.ts`, `github/dispatch.ts`), so a Discord operator can kick off an autonomous Action run without the gateway itself executing it.

**Execute** (`execute/`) — The agent-execution pipeline triggered by an `@fro-bot` mention or a web launch. `run.ts` orchestrates the full run: acquires the coordination lock, creates a run-state record with heartbeat, and delegates to `run-core-v2.ts` for session creation, prompt send, and event-stream routing. `opencode-attach-v2.ts` connects to the remote OpenCode server, `prompt.ts` builds the Discord prompt, `concurrency.ts` enforces per-channel run limits via a serial queue (`queue.ts`), and `recovery.ts` handles interrupted runs. An in-memory abort registry (`abort-registry.ts`) plus `cancel.ts` back operator-initiated cancellation: a run registered under its `runId` can be aborted mid-flight and settles as `CANCELLED` rather than `FAILED` (see [[Operator Web Control Surface]]). `run-core-v2.ts` also counts inbound events so a stalled run can be distinguished from a lost-event timeout. Permission events emitted by OpenCode during a run are forwarded to Discord approval buttons via the approvals subsystem.

The gateway has no separate drain stage: `run-core-v2.ts` owns completion before returning, and requires a stable, quiet directory before it releases the run. The termination barrier confirms stopped work rather than trusting an abort receipt. Unconfirmed teardown quarantines the run, holding its channel slot for a bounded window. Startup recovery checks workspace activity rather than trusting persisted ownership, and never deletes coordination locks. See [[Background Subagents and Ownership]].

**Approvals** (`approvals/`) — Discord approval UI for OpenCode permission gate events. When OpenCode asks for a file-system or shell permission during a gateway run, the coordinator (`coordinator.ts`) registers the pending request and the registry (`registry.ts`) manages the entry lifecycle across all in-flight runs. A Discord button click claims the entry (preventing duplicate replies), calls back to OpenCode's reply endpoint, and the authoritative `permission.replied` event from the SDK confirms settlement. The registry is the single source of truth; the coordinator is a thin forwarder bridging the SDK event stream to the registry.

**Agent questions** (`approvals/question-registry.ts`, `question-coordinator.ts`) — the same gate, second family. When an agent calls OpenCode's `question` tool, the run's question coordinator registers the request with a mandatory deadline and announces it to the web surface (SSE `question` frame) and, for Discord-launched runs, the run thread. `request-gate.ts` is the shared lifecycle core for approvals and questions: one claim machine, scope check, deadline owner, echo settlement, teardown, and terminal notification. A skip or an expired deadline replies with an empty answer so the agent continues; reject is used only on cancel and teardown. Web operators with write access can answer any run's question; Discord answers only its own thread's. See [[Operator Web Control Surface]] for the routes and frames.

**HTTP** (`http/`) — The signed announce webhook server. Handles control-plane presence messages with HMAC signature verification (`hmac.ts`), replay protection (`replay-cache.ts`), rate limiting (`rate-limit.ts`), and schema validation (`announce-schema.ts`).

**Web** (`web/`, `operator-contract/`) — The authenticated operator web control surface: a browser-facing Hono server that lets a signed-in human launch, observe, and approve tool use within agent runs over HTTP and Server-Sent Events. It owns GitHub OAuth, server-side sessions, a numeric-user-ID allowlist, per-repo authorization, CSRF protection, the SSE observation pipeline, and a web tool-approval flow that drives the same approval registry as Discord — all speaking a frozen operator contract. Routes are mounted through a dependency-gated registration seam whose inventory is verified by an offline smoke check, so a missing dependency surfaces as a build failure rather than a silently absent endpoint. This is a second entry point into the same execution engine the Discord mention handler uses. See [[Operator Web Control Surface]].

**Workspace API** (`workspace-api/`) — Typed client for the workspace-agent's clone, inspect, update, recovery, backup, and readiness endpoints (`client.ts`, `types.ts`). Before a gateway run begins, checkout preparation calls update under the repository lock and only falls back to clone when no checkout exists. The workspace service owns the mutation, journal, and per-repository mutex; the gateway owns admission and the resulting run-state record (see [[Operator Web Control Surface]]).

A dirty checkout can now take one automatic preserve-and-replace recovery path before execution (`execute/checkout-recovery.ts`). The gateway requires a quiet OpenCode workspace and enough remaining budget for every recovery call, then preserves the old checkout as a backup and re-runs update. An uncertain recovery result triggers a fresh observation rather than reusing the original dirty refusal. Other checkout refusals still stop preparation. [[Operator Web Control Surface]] explains the outcomes and cancellation boundary.

**Bindings** (`bindings/`) — Channel-to-repository binding store. Maps Discord channel IDs to the GitHub repository they operate on. Backed by S3 so bindings survive restarts.

**GitHub** (`github/`) — GitHub App authentication client (`app-client.ts`). Generates short-lived installation tokens for the bound repository so the agent can make authenticated GitHub API calls on behalf of the App.

Ordinary repository authentication shares one 30-second deadline across installation discovery and token minting. The client aborts its transport and releases each caller at its own deadline, even when Octokit's token-request coalescing joins another in-flight request. Workflow-dispatch authentication retains separate five-second discovery and mint bounds. Keeping these bounds in the App client protects checkout preparation, maintenance, binding, and backfill callers alike.

**Config / Readiness / Program / Shutdown** — Configuration loading and validation (`config.ts`), readiness lifecycle (`readiness.ts`), the top-level Effect program (`program.ts`), and graceful SIGINT/SIGTERM handling (`shutdown.ts`).

The gateway runs as a Docker container alongside sidecars: the workspace-agent, a mitmproxy allowlist proxy (egress control to Discord and GitHub hosts only), and a reverse proxy. See `deploy/` for the Compose stack definition.

### Workspace-Agent (`apps/workspace-agent/`)

The control API (`server.ts`) clones repositories (`POST /clone`), inspects checkouts (`POST /inspect`), brings eligible default-branch checkouts forward (`POST /update`), previews and performs preserve-and-replace recovery, and lists or deletes retained backups. Control routes require the gateway's bearer; health and readiness do not. A per-repo mutex serializes mutations, and root-owned journals outside the checkout record update/recovery progress so interrupted work is reconciled before another mutation. Recovery moves the old tree into quarantine before publishing a fresh checkout rather than discarding it. These boundaries let the gateway coordinate runs without manipulating the checkout itself.

The service retains root authority for protected staging, journal, and network fetch operations, but the OpenCode server and its tools run under a separate unprivileged identity. Fresh clones are staged in a root-owned directory and handed off through a symlink-safe filesystem walk; git operations against an existing agent-owned checkout run as that agent identity. See [[Setup and Configuration]] for the deployment boundary.

The OpenCode server binds to loopback only. The workspace runs it through `opencode-server-v2.ts` and `opencode-proxy-v2.ts`, with a fresh database and Basic credential per spawn. The proxy exchanges the gateway's bearer for that credential and forwards only the gateway client's route allowlist, excluding credential enumeration. The gateway does not own the remote server's lifetime; the workspace supervisor does.

The proxy ties connection lifetimes together: an upstream error or incomplete close destroys the downstream response, while a departed SSE consumer destroys its upstream event request. SSE remains exempt from the ordinary inactivity timeout; connection teardown prevents that exemption from leaving abandoned subscriptions alive.

### Action isolation

The Action has a separate, opt-in boundary for hosted Linux runners. `sandbox-preflight.ts` validates the published install and runner prerequisites; `sandbox-lifecycle.ts` manages an unprivileged account, a private mount namespace, path handoff, and confirmed teardown. Shared filesystem paths are read-only inside that view, while the checkout and run-owned state remain writable. A runner-owned key-proxy process holds provider keys and forwards only supported model routes. This is distinct from the workspace container's identity split: provisioned GitHub credentials and the OpenCode server password remain accessible to the Action's agent. [[Setup and Configuration]] describes the limits and toolchain access.

GitHub credential provisioning is separate from the isolation switch: only scheduled and manually dispatched runs, and runs on events the operator lists in `credential-events`, receive the Action's credential in the agent. Optional run tracing is separate again. The Fro Bot OpenCode plugin exports spans to a runner-owned loopback relay (`src/harness/phases/trace-relay-process.ts`); the relay, not the plugin, receives the collector URL and headers. The separate user protects the relay credential on isolated runs. See [[Setup and Configuration#Tracing a run]].

Cancellation normally goes straight to process take-back. When tracing is active, the isolated Action briefly lets the server exit through stdin first so it can hand off the open turn's spans before namespace teardown. This is separate from the directory release required for a successful invocation; see [[Execution Lifecycle#Isolated process take-back]].

### Runtime Package (`packages/runtime/`)

The runtime package exports five module groups:

**Agent** (`agent/`) — Prompt construction, output-mode and response-delivery resolution, server bootstrapping, and reference file management (see [[Prompt Architecture]]). The runtime supplies the _primitives_ an execution needs; it no longer owns an execution orchestrator. A `refactor(agent)` pass (commit `f5b8d69`) collapsed a previously duplicated execution stack — the runtime once exported its own `executeOpenCode`, retry, and prompt-sender modules that ran in parallel with the action layer's — down to a single owning implementation in `src/features/agent/`. That layer drives the V2 session and its pre-send retry policy itself, calling the runtime for the lower-level pieces below; a turn that fails after the prompt is sent ends the run, so there is no continuation prompt. The retry backoff constants live beside the retry logic that consumes them rather than being declared in two places. Spawns of the OpenCode child are wrapped in a deny-by-default environment filter (`filter-env.ts`, applied when `server-v2.ts` builds the child's environment) so credential-shaped variables never reach the agent process (see [[Setup and Configuration]]). Error classification lives in a dedicated `error-format/` submodule that canonically owns the `ErrorType` union and `ErrorInfo` shape (re-exported from `types.ts` for callers), so the action and gateway share failure formatting (see [[Execution Lifecycle]]). Quota exhaustion, provider authentication failures, and unresolvable models stop Action retries; classifiers project structured markers or validated identifiers into trusted diagnostics rather than echoing raw provider text. Also provides `remote-client-v2.ts`, which wraps a remote OpenCode V2 server so the gateway can execute runs without owning the server process.

**Ownership** (`agent/ownership-ledger.ts`, `agent/ledger-reconcile.ts`) — A per-invocation, three-state ledger tracking background subagent executions the run owns, plus the reconciler that settles entries whose completion event the SSE stream never delivered. Both surfaces share it: the Action drains against it before publishing or persisting, and the gateway holds its concurrency slot against it. It is keyed on the child session id rather than the dispatch job id, because upstream reuses job ids and a job-keyed entry could be settled by a notification for a different execution. See [[Background Subagents and Ownership]].

**Session** (`session/`) — V2 session reads, search, and mappers over a structural `SessionClientV2`, plus logical-key and database-version helpers (see [[Session Persistence]]). Pruning and logical-key resolution run in the Action's `prune-v2.ts` and `session-v2.ts`; V2 writes no run summary.

**Object Store** (`object-store/`) — S3-compatible persistence: adapter, key builder, content sync, and endpoint/key validation (see [[Session Persistence]]).

Configuration parsing also lives here: `settings.ts` accepts source-labelled values from the Action, gateway, and backfill without performing I/O. Likewise, `repo/slug.ts` separates repository-string shape from GitHub name validation. These small shared primitives centralize interpretation while leaving credential reads, source precedence, and delivery policy with each surface.

**Coordination** (`coordination/`) — S3-backed distributed lock, the shared lease-renewal loop (`lease-loop.ts`), the gateway heartbeat controller (a RunState layer over that loop), and run-state primitives for per-surface mutual exclusion — gateway runs on `repo.json`, Action runs on `action.json` (see [[Execution Lifecycle]]). Run state gained a details-patch primitive alongside the phase-transition helper, because the transition helper refuses a same-phase write and background ownership changes occur mid-execution, with no phase change to hang them on. It re-reads the record on every call rather than threading a caller-held etag — a caller's etag goes stale the moment the heartbeat's own read-modify-write commits — and treats a lost race as non-fatal, since the next ownership change retries with fresher data.

**Shared** (`shared/`) — Logger with credential redaction, Result types, constants, environment helpers, async utilities, and formatting.

### Action Modules (`src/`)

**Shared** — `logger.ts` provides JSON-structured logging with automatic credential redaction. `types.ts` defines core interfaces (`ActionInputs`, `CacheResult`, `RunContext`). `constants.ts` pins default versions for OpenCode and Systematic. `cache-save-result.ts` defines the persistence-outcome contract that cleanup hands to the post-action hook and that the `cache-save-result` action output reports (see [[Session Persistence]]).

**Services** — `github/` wraps Octokit and the `NormalizedEvent` system (see [[Execution Lifecycle]]). `cache/` manages GitHub Actions cache with corruption detection and S3 fallback. `setup/` orchestrates tool installation (OpenCode and the Systematic plugin) and CI configuration (see [[Setup and Configuration]]).

**Features** — `agent/` bridges the runtime prompt builder with GitHub-specific context and the output-mode resolver (see [[Prompt Architecture]]). `triggers/` implements event routing and skip-condition logic, including the PR review opt-out label handled in `skip-conditions-pr.ts` (see [[Execution Lifecycle]]). `comments/` and `reviews/` handle GitHub comment and PR review posting. `context/` hydrates issue/PR data via GraphQL. `observability/` collects metrics and generates run summaries. `attachments/` processes file attachments. `delegated/` (RFC-010) manages branch, commit, and PR operations via the GitHub Git Data API, and hosts the **brokered push** state machine that commits an agent's fix directly to a same-repo PR head branch on a trusted comment trigger, without ever handing the agent a credential (see [[Execution Lifecycle]] and [[Setup and Configuration]]).

**Harness** — `run.ts` orchestrates the full execution lifecycle through discrete phases, including the lock acquisition phase and the drain step that holds teardown open until owned background work settles. `post.ts` handles the post-action cache save, gated on the persistence outcome and metadata flags that cleanup wrote to action state. `outcome.ts` reduces delivery success plus four verification facts into the run's final `invocation-outcome`, which is where the `incomplete` state — a useful result may exist, but this invocation cannot certify completion — is decided. Two later readings feed the final outputs. On a `model-gh` run that declared `expect-delivery`, `phases/delivery-check.ts` reads GitHub back after the run and fails the job unless the declared deliverable is a write by the run's own identity (see [[Prompt Architecture]]). The V2 release phase (`phases/release-v2.ts`) reads the run's token usage and cost only once the directory is confirmed quiet, because a turn still running has not finished adding to them; `run.ts` publishes those figures (including delegated subagents) and the model as step outputs, and a figure that is not known is left empty rather than reported as zero. `config/` parses action inputs, publishes outputs, and manages the state keys that cross the main-step/post-hook process boundary (see [[Execution Lifecycle]]).

## Codemap Reference

The full, unabridged symbol rows for entries that [ARCHITECTURE.md](../../ARCHITECTURE.md) shortens or folds into a sibling row in its Codemap.

### Action / Root `src/`

| Symbol | Type | Location | Role |
| --- | --- | --- | --- |
| `installPluginsV2` | Function | `src/services/setup/plugin-install-v2.ts` | Setup-time plugin install at exact versions (keeps npm install off the server's boot path) |
| `saveCache` | Function | `src/services/cache/save.ts` | Persist state to cache; returns a `CacheSaveResult` (two independent persistence axes + a named outcome), not a boolean |
| `toCacheSaveStateValue` | Function | `src/shared/cache-save-result.ts` | Exhaustiveness-pinned mapper from `CacheSaveResult` to the `CACHE_SAVED` state handoff value |
| `checkpointDatabase` | Function | `src/services/cache/checkpoint.ts` | Merge SQLite WAL into main DB before save/restore hand-off |
| `verifyDatabaseUsable` | Function | `src/services/cache/integrity.ts` | Restore-side probe for structurally corrupt SQLite files |
| `isStructuralCorruptionError` | Function | `src/services/cache/sqlite-errors.ts` | Positive-allowlist classifier for SQLite corruption vs. transient errors |
| `runDrain` | Function | `src/harness/phases/execute.ts` | Drain phase: blocks publish/persist/release until this run's owned background work settles or the run's deadline expires |
| `normalizeEvent` | Function | `src/services/github/context.ts` | Raw payload → typed NormalizedEvent |
| `parseGitHubContext` | Function | `src/services/github/context.ts` | Global context → typed GitHubContext |
| `routeEvent` | Function | `src/features/triggers/router.ts` | Event routing orchestration |
| `NormalizedEvent` | Union | `src/services/github/types.ts` | 8-variant discriminated event union |

### `packages/runtime/` (canonical prompt + agent primitives)

| Symbol | Type | Location | Role |
| --- | --- | --- | --- |
| `buildAgentPrompt` | Function | `packages/runtime/src/agent/prompt.ts` | XML-tagged prompt with authority hierarchy |
| `buildAgentContextSection` | Function | `packages/runtime/src/agent/prompt.ts` | Consolidated agent operations block |
| `buildHarnessRulesSection` | Function | `packages/runtime/src/agent/prompt-thread.ts` | Non-negotiable rules with precedence declaration |
| `runPromptAttemptV2` | Function | `src/features/agent/retry-v2.ts` | Execute prompt with retry logic |
| `pollForSessionCompletionObservationV2` | Function | `src/features/agent/session-poll-v2.ts` | Poll for completion status |
| `startActionOpenCodeV2` | Function | `src/harness/phases/v2-server.ts` | Start and verify the Action's V2 server |
| `createOwnershipLedger` | Function | `packages/runtime/src/agent/ownership-ledger.ts` | In-memory 3-state (outstanding/settled/unknown) ledger for background subagent executions, keyed by child session id |
| `reconcileLedgerOnce` / `createLedgerReconciler` | Function | `packages/runtime/src/agent/ledger-reconcile.ts` | Settles tracked ledger entries whose settlement event the SSE stream never delivered, against `children()`/`liveSessionIds()` (both scoped to the run's directory); never adopts an untracked session |
| `createRemoteQuestionClientV2` | Function | `packages/runtime/src/agent/remote-question-client-v2.ts` | Narrow client over OpenCode V2's `question` form reply and cancel routes |
| `DEFAULT_OPENCODE_VERSION` | Constant | `packages/runtime/src/shared/constants.ts` | Stock OpenCode V2 pin, derived from `opencode-v2-pin.json` (Action default) |

### `packages/gateway/`

| Symbol | Type | Location | Role |
| --- | --- | --- | --- |
| `runMention` | Function | `packages/gateway/src/execute/run.ts` | Full mention execution lifecycle |
| `launchWork` | Function | `packages/gateway/src/execute/run.ts` | Fire-and-return web launch path |
| `buildDiscordPrompt` | Function | `packages/gateway/src/execute/prompt.ts` | Discord-specific prompt builder |
| `createWorkflowDispatcher` | Function | `packages/gateway/src/github/dispatch.ts` | `/fro-bot dispatch` GitHub Actions workflow-dispatch adapter (fire-and-forget; no queue, concurrency, or local run-state) |
| `createDiscordApprovalOnPending` | Function | `packages/gateway/src/approvals/discord-transport.ts` | Discord approval transport; auto-denies on a terminal (channel/thread-gone) delivery failure |
| `createRequestGate` | Function | `packages/gateway/src/approvals/request-gate.ts` | Shared lifecycle core for human-wait requests: the `open → claimed → confirmed` state machine, scope check, registry-owned deadline, echo settlement, run teardown, and one terminal notification per request. Backs both the approval and question registries |
| `createQuestionRegistry` | Function | `packages/gateway/src/approvals/question-registry.ts` | Question family of the gate: `answer` / `skip` decisions, answer validation, empty-reply skip at the deadline, reject on teardown, pending queries by scope and by run |
| `createQuestionCoordinator` | Function | `packages/gateway/src/approvals/question-coordinator.ts` | Per-run seam for `question.*` events: computes the deadline (or skips immediately), registers, announces through `onRegistered`, rejects malformed asks, and rejects still-pending questions at run end |
| `createDiscordQuestionOnRegistered` | Function | `packages/gateway/src/approvals/discord-question-transport.ts` | Discord question transport: posts the single-question prompt (or the web-fallback notice) into the run thread and attaches the settled render; a delivery failure never settles the question |
| `handleQuestionInteraction` | Function | `packages/gateway/src/discord/question-interactions.ts` | Option/Skip/text buttons, select menu, and answer modal: authorizes, maps option indices to raw labels, and decides through the gate with a Discord actor scoped to the thread |
| `buildPendingQuestionsRoute` / `buildQuestionDecisionRoute` | Function | `packages/gateway/src/web/operator/{pending-questions-route,question-decision-route}.ts` | `GET /operator/runs/:runId/questions` (reconciliation listing) and `POST /operator/runs/:runId/questions/:requestId/decision` (answer or skip; a refused body is `400 {error: 'bad request', reason, questionIndex}`, the standard operator error envelope) |
| `createWebQuestionOnRegistered` | Function | `packages/gateway/src/web/operator/web-question.ts` | Web question transport: emits the SSE open frame after registration and attaches the settle-frame render; fail-soft |
| `createQuestionEffectsV2` | Function | `packages/gateway/src/execute/question-client-v2.ts` | Per-run `replyQuestion` / `rejectQuestion` effects over the v2 SDK client; failures collapse to reason codes, never SDK error text |
| `recoverStaleRuns` | Function | `packages/gateway/src/execute/recovery.ts` | Startup sweep: terminalizes stale active runs only when the repo's OpenCode workspace is confirmed clear (busy/unknown leaves run and lock untouched); never deletes coordination locks. Also the periodic stranded-run sweep's worker (`EXECUTING` only, unowned only, no workspace gate) |
| `classifyInspectResult` | Function | `packages/gateway/src/execute/provenance.ts` | Classifies a workspace `inspect()` result into a run-blocking `checkout-substituted` failure or a `CheckoutProvenance` the run carries forward |
| `parseOperatorCheckoutProvenance` | Function | `packages/gateway/src/operator-contract/provenance.ts` | Field-by-field validator projecting persisted `runState.details.checkoutProvenance` into the wire-decoupled operator DTO |
| `inspectCheckout` | Function | `apps/workspace-agent/src/inspect.ts` | `POST /inspect` handler: read-only report of an existing checkout (HEAD, worktree state, in-progress operation) |
| `executeClone` | Function | `apps/workspace-agent/src/clone.ts` | `POST /clone` handler: clones into root-owned staging, validates HEAD, hands ownership to the agent uid, then publishes by `rename` |
| `handOffToAgent` | Function | `apps/workspace-agent/src/handoff.ts` | Filesystem-only (`lstat`/`lchown`) ownership walk of a staged clone to `AGENT_UID`/`AGENT_GID`; bounded by deadline and entry cap |
| `buildOpencodeV2Env` | Function | `apps/workspace-agent/src/opencode-server-v2.ts` | Allowlist-constructed child environment for every OpenCode spawn: agent home, fixed `PATH`, proxy and CA settings; no `WORKSPACE_*` secret reaches it |
| `gitInvocation` | Function | `apps/workspace-agent/src/git-safety.ts` | Shared neutralized, credential-free git invocation (sealed config, exact `safe.directory`) for any git run against an agent-owned checkout |
| `createApp` | Function | `apps/workspace-agent/src/server.ts` | Workspace control-API Hono app; required `auth` union (`bearer` \| `disabled-for-tests`) gates every route except `/healthz`/`/readyz` |
| `withRepoLock` | Function | `apps/workspace-agent/src/repo-mutex.ts` | Single per-repo operation mutex (keyed by `repoMutexKey`) shared by clone, update, recovery, and backup deletion; `markRepoHeld` sets a sticky maintenance hold on any unconfirmed subprocess termination, cleared only by a workspace restart |
| `readJournal` / `writeJournal` | Function | `apps/workspace-agent/src/journal.ts` | Root-owned update/recovery journal store (temp-then-rename; parsed reads where `malformed` is never `absent`) |
| `executeUpdate` | Function | `apps/workspace-agent/src/update.ts` | `POST /update` handler: network-free admission, then the root-owned bare fetch store, then a pack-stream import, then a journaled fast-forward |
| `previewRecovery` / `executeRecovery` | Function | `apps/workspace-agent/src/recover.ts` | `POST /recover/preview` (stateless fingerprint) and `POST /recover` (quarantine-and-replace) handlers |
| `listBackups` / `deleteBackup` | Function | `apps/workspace-agent/src/backups.ts` | `GET`/`DELETE /backups/:owner/:repo[/:id]` handlers over quarantine generations |
| `runAgentWalk` / `measureSealedTree` | Function | `apps/workspace-agent/src/agent-walk.ts` | Agent-uid checkout size/entry-count walker; `measureSealedTree` measures a sealed tree through a root-opened fd when a plain agent-uid walk can't traverse it |
| `readUpdateNetworkConfig` | Function | `apps/workspace-agent/src/config.ts` | Reads the egress-proxy and CA-bundle settings `/update`'s network half needs, once at startup |
| `createCancelCommand` / `resolveCancelTarget` | Function | `packages/gateway/src/discord/commands/{cancel,cancel-target}.ts` | `/fro-bot cancel`: resolves the executing run server-side (thread's run, or the bound channel's single executing run), then calls the shared `cancelRun` engine |
| `createRecoverCheckoutCommand` / `createCheckoutBackupCommand` | Function | `packages/gateway/src/discord/commands/{recover-checkout,checkout-backup}.ts` | `/fro-bot recover-checkout` and `/fro-bot checkout-backup list\|delete`; the Recover button on a refusal reply shares the same flow via `discord/recover-checkout-button.ts` |
| `OPERATOR_CONTRACT_VERSION` | Constant | `packages/gateway/src/operator-contract/version.ts` | Build-time-pinned operator contract version (`1.16.0`) |
| `resolveClient` | Function | `packages/gateway/src/web/ingress/resolve-client.ts` | Trusted-proxy-aware client-address resolution returning an exact canonical address for OAuth binding and a separate IPv4 /32 or IPv6 /64 abuse-accounting key for rate limits and the OAuth attempt cap; returns a branded `ResolvedClientAddress` or a closed `IngressRejection` — never a fallback key |
| `parseCanonicalAddress` | Function | `packages/gateway/src/web/ingress/canonical-address.ts` | Single strict IPv4/IPv6 parser shared by socket, X-Forwarded-For, and configured-peer parsing |
| `createPushHealthTracker` / `observePushAdapterHealth` | Function | `packages/gateway/src/web/operator-push/{push-health,push-health-adapter}.ts` | Passive in-memory operator push health (`disabled \| ready \| degraded \| unknown`, 1-hour staleness on a monotonic clock). Backend outcomes are observed at the object-store adapter the subscription store is built over (reads vs writes; a completed call is `ok`: `NoSuchKey`/`NotFound`, 412, 409 by code, 404/412/409 by status only without a code; a 404 `NoSuchBucket` is `failed`; the store reports CAS-retry exhaustion as a write failure ordered by when the record finished; a throwing `markDead` cleanup never feeds relay health), relay outcomes once per broadcast; each component keeps its latest-by-start observation. Surfaced only as the optional `push: {status}` on the authenticated `GET /operator/session`. `ready` is observed readiness, not guaranteed delivery |

## Annotated Data Flow

The fully annotated gateway mention-loop and harness release trees that [ARCHITECTURE.md](../../ARCHITECTURE.md) condenses in its Data Flow section. The annotated Action phase pipeline is in [[Execution Lifecycle]].

### Gateway Mention-Loop

`run-core-v2.ts` normalizes native subagent, shell, and form events and waits for directory stability before the terminal run-state and lock-release steps.

```text
Discord messageCreate event
  └─→ packages/gateway/src/discord/mentions.ts
        │
        ├─→ thread guard (skip if already in a thread)
        ├─→ authorization gate
        │     guild.members.fetch() [REST, never cache]
        │     → role check (GATEWAY_TRIGGER_ROLE_ID) or ManageChannels
        │     → fail-closed on any resolution error
        │
        ├─→ binding lookup
        │     S3 object-store index → RepoBinding
        │
        └─→ runMention (packages/gateway/src/execute/run.ts)
              │
              ├─→ concurrency cap + per-channel FIFO queue
              ├─→ thread creation on source message
              ├─→ S3 conditional-write lock acquisition
              │     (coordination/lock.ts; heartbeat renews lease; expired takeover needs a clear workspace check)
              │
              ├─→ checkout preparation (under the repo lock, before EXECUTING)
              │     POST /update — network-free admission, then the bare fetch store,
              │     then a pack-stream import, then a journaled fast-forward
              │     → `no-checkout` retries once through ensureClone (fresh clone), then
              │       retries /update; `checkout-substituted` fails the run before any
              │       agent session starts; `dirty` may attempt one quiet-workspace,
              │       budget-gated recovery and another /update; remaining refusals end
              │       the run before EXECUTING with a CheckoutPreparation record and a reply
              │       (Discord replies carry a one-click Recover button)
              │     → CheckoutProvenance (checked remote evidence) persisted with the
              │       EXECUTING transition on a `ready` outcome
              │
              ├─→ run-state lifecycle
              │     PENDING → ACKNOWLEDGED → EXECUTING
              │
              ├─→ execute/run-core-v2.ts
              │     buildDiscordPrompt (+ provenance block appended) → OpenCode (workspace:9200, bearer auth)
              │     → SSE event stream → discord/streaming.ts → thread reply
              │
              ├─→ background dispatch observation (ownership ledger)
              │     native V2 subagent dispatch metadata identifies the child session
              │     → ledger adoption + coordinator ownership registration
              │     → descendant's deltas/tools/approvals now route like the root's
              │
              ├─→ tool approval (if any tool set to `ask`; root or adopted descendant)
              │     permission.asked → Discord embed (Approve/Deny buttons)
              │     → approval registry → workspace resume/reject
              │     (a terminal Discord delivery failure — channel/thread gone —
              │      auto-denies on the server instead of hanging out the run budget)
              │
              ├─→ agent question (`question` tool; root or adopted descendant)
              │     question.asked → question registry, deadline computed from the budget left
              │     (too little budget → skipped at once with an empty reply)
              │     → web: SSE `question` frame; Discord: prompt in the thread (single-question
              │       shapes) or a notice pointing at the operator web surface
              │     → answer/skip from either surface, or the deadline skip (empty reply)
              │     (pauses the inactivity watchdog while any approval or question is pending)
              │
              └─→ completion
                    root execution succeeded with a background dispatch adopted → drain
                      (periodic reconciliation until settled or the run deadline expires)
                      (completion needs a drained ledger, every notice delivered, current root idle
                      evidence AND a quiet directory; human waits are independent: a pending question
                      never holds or ends it, and the inactivity watchdog stays paused for the whole drain)
                    code-written "started from" provenance line appended to the final reply
                    run → COMPLETED; heartbeat stop; lock release
                    on failure → FAILED; coarse error reply to thread
```

The harness release workflows (`harness-release.yaml`, `harness-integrate.yaml`) were removed with the Action's V1 cut. Published harness releases and npm packages stay available.

## Design Decisions

**Functions only, no classes.** The entire codebase uses plain functions and closures. This was a deliberate choice to keep the code simple and avoid the overhead of class hierarchies in a project that doesn't need polymorphism.

**Dependency injection via parameters.** Every function that needs a logger, API client, or adapter receives it as a parameter rather than importing a singleton. This makes testing straightforward — tests pass mock implementations directly.

**Adapter pattern for I/O.** External operations (cache, exec, tool-cache) are wrapped in adapter interfaces (`CacheAdapter`, `ExecAdapter`, `ToolCacheAdapter`). Production code uses real implementations; tests substitute fakes.

**Result types for recoverable errors.** Functions that can fail return `Result<T, E>` from `@bfra.me/es` rather than throwing. Exceptions are reserved for truly unexpected failures.

**ESM with `.js` extensions.** All relative imports use `.js` extensions, matching the Node 24 ESM resolution algorithm. This is enforced by the build and is a common source of errors for contributors unfamiliar with the convention. See [[Conventions and Patterns]] for the full set of coding conventions and anti-patterns.

## Build and Bundle

The project uses `tsdown` (a Rolldown-based bundler) to produce `dist/main.js`, `dist/post.js`, `dist/key-proxy.js`, `dist/trace-relay.js`, and `dist/sandbox-view.js`. The `dist/` directory is committed to the repository — GitHub Actions requires it. CI validates that `dist/` stays in sync with source by running `bun run build` and checking for diffs.

The runtime package (`packages/runtime/`) is consumed as a workspace dependency via its TypeScript source — no separate build step is required for development, though it has its own `tsdown` config for publishing.

Testing uses Vitest with colocated `.test.ts` files. The project follows test-driven development: failing test first, minimal implementation, then refactor. Shared test configuration isolates HOME and XDG paths and detects worker crashes that leave tests without results; [[Conventions and Patterns]] describes those boundaries.

## RFCs

Architecture decisions are documented in RFC documents under `RFCs/`. They cover the foundation types (RFC-001), cache infrastructure (RFC-002), GitHub client (RFC-003), session management (RFC-004), trigger routing (RFC-005), security gating (RFC-006), observability (RFC-007), S3 storage (RFC-019), and more. When a module's behavior seems surprising, the corresponding RFC usually explains the reasoning.

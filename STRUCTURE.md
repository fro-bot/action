# Structure

This document maps the repository's directory layout and explains where code lives. For system design, invariants, and data flows see [`ARCHITECTURE.md`](ARCHITECTURE.md). For agent-operational knowledge — commands, conventions, and the full code map — see [`AGENTS.md`](AGENTS.md).

## Directory Layout

```text
fro-bot/agent/
├── src/                        # GitHub Action logic — 4-layer architecture (~82.8k lines, 82,772 including tests)
│   ├── shared/                 # Layer 0: pure types, utils, constants (only @bfra.me/es Result; no heavy deps)
│   ├── services/               # Layer 1: external adapters (GitHub, cache, setup, object-store, artifact)
│   │   ├── github/             # Octokit client, context parsing, NormalizedEvent
│   │   ├── cache/              # Restore/save with WAL checkpoint repair and corruption detection
│   │   ├── setup/              # OpenCode + Systematic install/config
│   │   └── artifact/           # Artifact upload
│   ├── features/               # Layer 2: business logic
│   │   ├── agent/              # SDK execution, prompts, streaming, retry
│   │   ├── triggers/           # Event routing, skip conditions, context builders
│   │   ├── comments/           # GitHub comment read/write, error formatting
│   │   ├── context/            # GraphQL hydration for issues/PRs
│   │   ├── reviews/            # PR diff parsing, review comments
│   │   ├── attachments/        # File attachment processing
│   │   ├── delegated/          # Branch/commit/PR operations
│   │   └── observability/      # Metrics collection, run summaries
│   └── harness/                # Layer 3: workflow composition (entry points, phases)
│       ├── config/             # Input parsing, outputs, state keys
│       └── phases/             # Bootstrap, routing, dedup, execute, finalize, cleanup, …
│
├── apps/
│   ├── action/                 # @fro-bot/action — thin wrapper; main.ts = import '../../../src/main.js'
│   └── workspace-agent/        # @fro-bot/workspace-agent — Hono HTTP service in workspace container
│
├── packages/
│   ├── gateway/                # @fro-bot/gateway — Discord daemon + operator web surface
│   │   └── src/
│   │       ├── discord/        # Discord client, mentions, commands, streaming
│   │       ├── github/         # GitHub App client, Actions workflow-dispatch adapter
│   │       ├── execute/        # run-core-v2, queue, concurrency, recovery, checkout provenance
│   │       ├── web/            # Operator HTTP routes, auth, ingress trust, SSE, audit
│   │       ├── workspace-api/  # Workspace API surface
│   │       ├── approvals/      # Approval and question gate
│   │       ├── operator-contract/ # Operator contract types
│   │       └── redaction/      # PII/secret redaction gate
│   ├── opencode-plugin/        # @fro.bot/opencode-plugin — OpenCode V2 plugin (session tools + same-run subagent resume guard)
│   └── runtime/                # @fro-bot/runtime — shared runtime primitives + version-pin constants
│       └── src/
│           ├── shared/         # Logger, types, constants (owns real version pins)
│           ├── session/        # Session storage, search, prune, writeback
│           ├── object-store/   # S3-compatible canonical persistence
│           ├── agent/          # Shared agent execution primitives
│           └── coordination/   # Lease loop, heartbeat, lock, run-state
│
├── deploy/                     # Docker Compose stack, Dockerfiles, mitmproxy egress topology
│   ├── scripts/                # Plain Node ESM (.mjs) deploy helpers; node --test runner
│   └── tests/                  # Real-container acceptance harness (uid isolation)
│
├── scripts/                    # Repo-level build scripts (build-action-dist, unicode checks, release); `vitest-home-isolation.setup.ts` gives every Vitest run a temp HOME/XDG
│   └── release/                # Release dispatch scripts
│
├── .github/
│   └── workflows/              # 12 CI/CD workflow files
│
├── RFCs/                       # 19 RFC documents (architecture specs)
├── docs/
│   ├── wiki/                   # 9 Obsidian deep-dive pages + index.md
│   ├── plans/                  # Architecture plans and design docs
│   ├── solutions/              # Documented solutions to past problems
│   ├── product/                # Product requirements and feature docs
│   ├── brainstorms/            # Requirements documents from design sessions
│   ├── decisions/              # Architecture decision records, design docs, and spike findings
│   └── …                       # audits/, examples/, ideation/, privacy/, reference/
│
├── assets/                     # Repository images and branding
│
├── action.yaml                 # GitHub Action definition (node24 runtime)
├── dist/                       # Committed bundled output — must stay in sync with src/
├── tsdown.config.ts            # tsdown/rolldown bundler config (dual entry points)
├── vitest.config.ts            # Vitest workspace config
└── package.json                # Bun workspace root
```

## Directory Purposes

- **`src/`** — The GitHub Action's real logic; all four layers live here and are bundled into root `dist/`.
- **`src/shared/`** — Pure utilities and types with no external dependencies; every other layer imports from here.
- **`src/services/`** — Adapters that talk to external systems (GitHub API, Actions cache, S3, tool installers); no business logic.
- **`src/features/`** — Business logic organized by capability; imports from `shared/` and `services/` only.
- **`src/harness/`** — Entry points and phase orchestration; the only layer allowed to compose across all others.
- **`apps/action/`** — Thin workspace package that re-exports `src/main.ts` and `src/post.ts`, plus the `key-proxy.ts` entry (the `isolate-agent` key proxy child); its build produces the committed root `dist/`.
- **`apps/workspace-agent/`** — Hono HTTP service that runs inside the workspace container (clone setup with staged root→agent ownership handoff, read-only `POST /inspect` checkout observation, `POST /update` checkout fast-forward, `POST /recover/preview`+`/recover` quarantine-and-replace, `GET`/`DELETE /backups` generations, bearer-gated control API, per-repo mutex and journal store, checkout-update git primitives, one unprivileged OpenCode server per run); touch when adding workspace-side API endpoints. Serialize every mutating repo operation through `src/repo-mutex.ts` (also the sticky, restart-only maintenance hold) and record in-flight update/recovery state in `src/journal.ts`; real-git adversarial fixtures live in `src/update-fixtures/`. Import uid/gid/path constants from `src/identity.ts` (mirrored in `deploy/workspace.Dockerfile`) and run any git against an existing checkout through `src/git-safety.ts` as the agent uid — never as the root service. Checkout size/entry counts go through `src/agent-walk.ts`'s agent-uid or sealed-fd walker, never a root-owned path lookup. Checkout types in `src/types.ts` are mirrored in `packages/gateway/src/workspace-api/types.ts` and pinned by `scripts/checkout-types-drift-guard.test.ts` — change both sides together.
- **`packages/gateway/`** — Discord-first daemon and operator web surface; the largest package, containing the mention loop, command handlers, approval gate, redaction pipeline, and the `web/ingress/` trusted-proxy client-address resolver that keys the unauthenticated operator-surface rate limits and OAuth bindings.
- **`packages/opencode-plugin/`** — Fro Bot's OpenCode V2 plugin, published to npm: the `session_*` tools and the same-run `subagent` resume guard, bundled with the V2 session code from `@fro-bot/runtime/session-v2`; touch when changing what the plugin gives the agent. The V2 workspace image installs it from npm at build time and loads it at each OpenCode spawn.
- **`packages/runtime/`** — Shared runtime primitives consumed by both `src/` and `packages/gateway/`; owns the authoritative version-pin constants.
- **`deploy/`** — Docker Compose stack, Dockerfiles, mitmproxy egress topology, and deploy validation scripts.
- **`deploy/managed-config/`** — the root-owned managed OpenCode config (`opencode-v2.json`, copied to `/etc/opencode/opencode.json` in the workspace image); JSON, pinned by `deploy/scripts/managed-config.test.mjs`.
- **`deploy/scripts/`** — Plain Node ESM (`.mjs`) helpers for deploy-time operations (auth validation, config merge, protected-dir creation, legacy checkout ownership migration, agent-side config provisioning, V2 plugin install and image smoke); uses `node --test`, not Vitest.
- **`deploy/tests/`** — `isolation-harness.sh`, the CI acceptance harness that proves the service/agent uid boundary in a real container started with production's security posture.
- **`scripts/`** — Repo-level build tooling: action dist builder, hidden-Unicode scrubber, third-party notices, release dispatch, `sync-opencode-v2-pin.ts` (regenerates the OpenCode V2 pin's digests), and `sync-opencode-plugin-effect.ts` (sets the plugin package's `effect` devDependency to the exact version `@opencode/plugin` pins); Renovate runs both as `bun run postupgrade`.
- **`.github/workflows/`** — All CI/CD automation; 12 workflow files covering tests, releases, security scanning, and bot triggers.
- **`RFCs/`** — 19 architecture specification documents; read before making cross-cutting changes.
- **`docs/wiki/`** — 9 Obsidian deep-dive pages (plus `index.md`) covering architecture, execution lifecycle, prompt design, background subagents, setup, troubleshooting, and the operator surface.
- **`docs/solutions/`** — Documented solutions to past problems, organized by category with YAML frontmatter (`module`, `tags`, `problem_type`); relevant when implementing or debugging in a documented area.
- **`assets/`** — Repository images and branding referenced by `README.md`.
- **`dist/`** — Committed bundle output; CI fails if a fresh build produces a diff here.

## Key File Locations

### Packages and Apps

| Package | Path | Role |
| --- | --- | --- |
| `@fro-bot/action` | `apps/action/` | Thin wrapper re-exporting root `src/` and the key proxy entry; build produces committed `dist/` |
| `@fro-bot/workspace-agent` | `apps/workspace-agent/` | Hono HTTP service in the workspace container |
| `@fro-bot/gateway` | `packages/gateway/` | Discord daemon, operator web surface, mention loop, redaction |
| `@fro.bot/opencode-plugin` | `packages/opencode-plugin/` | OpenCode V2 plugin: session tools and the same-run subagent resume guard; the `fro-bot.opencode-plugin` id |
| `@fro-bot/runtime` | `packages/runtime/` | Shared runtime primitives; owns authoritative version-pin constants |

### CI Workflows

| Workflow | Trigger | Role |
| --- | --- | --- |
| `auto-release.yaml` | `pull_request` | Automated release preparation on PR merge |
| `ci.yaml` | `merge_group`, `pull_request`, `push`, `workflow_dispatch` | Main CI: test, lint, type-check, build, dist diff |
| `codeql-analysis.yaml` | `push`, `pull_request`, `schedule`, `workflow_dispatch` | CodeQL security scanning |
| `copilot-setup-steps.yaml` | `push`, `pull_request`, `workflow_dispatch` | Copilot environment setup steps |
| `fro-bot.yaml` | `issue_comment`, `issues`, `schedule`, `workflow_dispatch` | Fro Bot agent invocation (the Action under development) |
| `opencode-plugin-release.yaml` | `workflow_dispatch` | Verify, pack and publish `@fro.bot/opencode-plugin` (npm trusted publishing), then tag `opencode-plugin-v<version>` and create its GitHub release with narrated notes |
| `osv-scanner.yaml` | `merge_group`, `pull_request`, `push`, `schedule` | PR-differential vulnerability enforcement plus report-only full scans for merge queue/main/scheduled runs |
| `prepare-release-pr.yaml` | `schedule`, `workflow_dispatch` | Opens release PR via semantic-release |
| `renovate.yaml` | `issues`, `pull_request`, `push`, `workflow_dispatch`, `workflow_run` | Renovate dependency update automation |
| `scorecard.yaml` | `branch_protection_rule`, `schedule`, `push` | OpenSSF Scorecard security posture |
| `update-repo-settings.yaml` | `push`, `schedule`, `workflow_dispatch` | Sync repository settings from config |

### Deploy

| File                                   | Builds                                                |
| -------------------------------------- | ----------------------------------------------------- |
| `deploy/gateway.Dockerfile`            | `@fro-bot/gateway` daemon container                   |
| `deploy/workspace.Dockerfile`          | Workspace container (runs `@fro-bot/workspace-agent`) |
| `deploy/compose.yaml`                  | Full stack: gateway + workspace + mitmproxy egress    |
| `deploy/compose.override.example.yaml` | Local override template for `compose.yaml`            |

## Naming Conventions

- **ESM `.js` extensions** — all relative imports in TypeScript source use `.js` extensions (e.g. `import './utils.js'`), even though the source files are `.ts`.
- **Colocated tests** — test files live next to the code they test as `<name>.test.ts`; no separate `__tests__/` directories.
- **Per-directory `AGENTS.md`** — every significant directory carries its own `AGENTS.md` with local conventions, symbols, and notes for that layer.
- **Kebab-case filenames** — all source files use kebab-case (e.g. `cache-key.ts`, `build-action-dist.ts`).
- **`deploy/scripts/` carve-out** — files under `deploy/scripts/` are plain Node ESM (`.mjs`) and use `node --test`, not Vitest; they are not workspace packages and have no build step.

## Where to Add New Code

Use this decision tree to find the right home for new code:

- **New Action phase, trigger handler, comment handler, or reviewer** → `src/features/<capability>/` (e.g. `src/features/triggers/`, `src/features/comments/`); wire it into `src/harness/phases/` or `src/features/triggers/router.ts`.
- **New Discord command** → `packages/gateway/src/discord/commands/`; register it in the commands index.
- **New operator web route** → `packages/gateway/src/web/`; register through `registerOperatorRoute`/`registerPublicRoute` (`packages/gateway/src/web/operator-route.ts`) and derive any unauthenticated client key from `resolveClient` (`packages/gateway/src/web/ingress/resolve-client.ts`) — never read an address header directly and never fall back to a shared key.
- **New bundled CLI tool or version-pinned binary** (OpenCode, Systematic) → add a versioned-tool entry in `src/services/setup/` following the existing adapter pattern; pin the version constant in `packages/runtime/src/shared/constants.ts`.
- **New workspace API endpoint** → `apps/workspace-agent/src/`; add the route to the Hono server (`createApp` in `apps/workspace-agent/src/server.ts` — it inherits the bearer check unless it is a probe) and call it from `packages/gateway/src/workspace-api/client.ts` with the bearer header. A route that mutates a repository's checkout, bare mirror, or quarantine tree must run inside `withRepoLock` (`src/repo-mutex.ts`) and journal its in-flight phase (`src/journal.ts`) before mutating — see `apps/workspace-agent/AGENTS.md`.
- **Shared primitive used by both Action and gateway** → `packages/runtime/src/`; export from its `index.ts`.
- **New GitHub API helper** → `src/services/github/api.ts` or a new file under `src/services/github/`.
- **New deploy service or container** → `deploy/` (Dockerfile + compose service entry).
- **New workspace-container security property** → assert it in `deploy/tests/isolation-harness.sh` (paired agent-denied / root-allowed check) and, if it is a compose setting, in `deploy/validate-stack.sh`.

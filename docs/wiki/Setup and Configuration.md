---
type: subsystem
last-updated: "2026-12-21"
updated-by: "ses_d6a512d51ffezEWOB6iswf9Lcs"
sources:
  - src/harness/phases/sandbox-lifecycle.ts
  - src/services/setup/sandbox-preflight.ts
  - src/services/setup/sandbox-handoff.ts
  - src/services/setup/sandbox-tool-roots.ts
  - src/services/setup/sandbox-toolchain-path.ts
  - src/services/setup/sandbox-view-probe.ts
  - src/services/setup/key-proxy-providers.ts
  - packages/runtime/src/agent/key-proxy.ts
  - packages/runtime/src/agent/sandbox-view.ts
  - packages/runtime/src/agent/workspace-config-v2.ts
  - deploy/gateway.Dockerfile
  - tsdown.config.ts
  - src/services/setup/ci-config-v2.ts
  - src/services/setup/mcp-servers-v2.ts
  - src/services/setup/credential-files-v2.ts
  - src/services/setup/plugin-install-v2.ts
  - src/harness/phases/v2-server.ts
  - src/harness/phases/trace-relay-process.ts
  - packages/runtime/src/agent/trace-relay.ts
  - packages/runtime/src/agent/tracing-launcher.ts
  - packages/runtime/src/tracing/exporter.ts
  - src/shared/lifecycle-tracer.ts
  - src/harness/phases/delivery-check.ts
  - src/features/agent/delivery-receipt.ts
  - src/harness/phases/default-model.ts
  - src/harness/phases/repo-skills.ts
  - src/services/setup/repo-skills.ts
  - src/features/agent/repo-skills-trust.ts
  - packages/runtime/src/agent/server-v2.ts
  - packages/runtime/src/agent/permission-rules-v2.ts
  - packages/runtime/src/agent/permission-gate-v2.ts
  - packages/runtime/src/agent/bundled-skills-dir.ts
  - packages/runtime/src/shared/opencode-v2-pin.json
  - apps/workspace-agent/src/opencode-server-v2.ts
  - apps/workspace-agent/src/opencode-credentials-v2.ts
  - apps/workspace-agent/src/opencode-proxy-v2.ts
  - packages/opencode-plugin/src/index.ts
  - src/harness/config/outputs.ts
  - packages/runtime/src/agent/attachment-dir.ts
  - deploy/scripts/merge-config.mjs
  - deploy/workspace.Dockerfile
  - deploy/workspace-entrypoint.sh
  - deploy/compose.yaml
  - src/services/setup/setup.ts
  - src/services/setup/systematic-config.ts
  - src/services/setup/adapters.ts
  - src/services/setup/opencode.ts
  - src/services/setup/types.ts
  - src/services/setup/gh-auth.ts
  - src/services/setup/git-credential-check.ts
  - src/services/setup/auth-json.ts
  - src/services/setup/tools-cache.ts
  - packages/runtime/src/agent/filter-env.ts
  - packages/runtime/src/agent/response-delivery.ts
  - packages/runtime/src/shared/constants.ts
  - packages/runtime/src/object-store/settings.ts
  - packages/runtime/src/object-store/encryption.ts
  - packages/gateway/src/object-store-config.ts
  - packages/gateway/src/secrets.ts
  - src/shared/constants.ts
  - src/harness/config/inputs.ts
  - src/features/delegated/brokered-push-validation.ts
  - action.yaml
  - RFCs/RFC-011-Setup-Action-Environment-Bootstrap.md
  - RFCs/RFC-007-Observability-Run-Summary.md
  - RFCs/RFC-019-S3-Storage-Backend.md
  - ARCHITECTURE.md
  - src/harness/phases/agent-tmp-dir.ts
  - packages/runtime/src/agent/sandbox-identity.ts
  - packages/opencode-plugin/src/tracing/turn-model.ts
  - packages/opencode-plugin/src/tracing/genai-attributes.ts
  - src/shared/cache-save-span.ts
  - src/harness/run.ts
  - packages/runtime/src/agent/sandbox-namespace.ts
  - packages/opencode-plugin/src/tracing/record-observations.ts
  - packages/opencode-plugin/src/tracing/transport.ts
  - packages/opencode-plugin/src/plugin-order.ts
summary: "Pinned V2 installation, credential and permission boundaries, hosted-runner isolation, and optional run tracing"
---

# Setup and Configuration

The setup module (`src/services/setup/`) bootstraps the CI environment before agent execution can begin. It installs runtime dependencies, configures authentication, assembles the OpenCode configuration, and manages a tools cache to speed up subsequent runs.

Setup runs on every invocation. `ensureOpenCodeAvailable()` in `packages/runtime/src/agent/ensure-opencode.ts` has no shortcut for a binary that is already on the runner, even one that reports the pinned version (a self-hosted runner, or an earlier fro-bot step in the same job, whose `addPath` persists): setup also carries the per-invocation work no existing binary can supply — gh CLI auth, git identity, the Systematic config and the provider keys. A warm runner stays cheap because setup restores the binary from the tools cache with its digest checked. The Action then runs the binary setup provides and exports it as `OPENCODE_PATH`; an operator-set `OPENCODE_PATH` that names something else is replaced, with a warning.

## Installation Sequence

Setup installs OpenCode V2 only: the Action runs the pinned stock release and rejects a V1 `opencode-version` at input parsing. V2's config, plugin installation, and provider-auth steps are described under [OpenCode V2 setup](#opencode-v2-setup). Oh My OpenAgent and oMo Slim inputs and installers have been removed.

The `runSetup()` orchestrator installs OpenCode and the Systematic plugin, assembles the CI configuration, and configures authentication. It installs no other agent framework and no JavaScript runtime.

1. **Parse credentials** — Validates `auth-json` input early to fail fast on bad credentials. The input is a JSON object mapping LLM provider names to their auth configs (e.g., `{"anthropic": {"type": "api", "key": "..."}}`). OpenCode V2, the default, accepts only `type: "api"` entries with a non-empty `key`; anything else fails setup.

2. **Resolve versions** — Determines target versions for OpenCode and Systematic. The `latest` keyword for OpenCode resolves to the recorded stock V2 pin (`resolveRequestedVersion()`) with no network lookup, so it never follows upstream's `releases/latest`.

3. **Restore tools cache** — Checks for a cached bundle of previously installed tools, keyed by OS and the OpenCode and Systematic versions. A cache hit skips download steps entirely. The cache holds only the OpenCode tool-cache and cache directories, never `~/.config/opencode`, so a stale config is never restored.

4. **Install OpenCode CLI** — Downloads the platform-appropriate stock V2 release binary, extracts it, verifies its digest and version, and registers it in the GitHub Actions tool cache. The supported matrix is Linux and macOS on x64 or arm64; anything else is rejected by name before a URL is built (see [Platform Support](#platform-support)).

5. **Build CI config** — Builds the V2 config when the server spawns (`buildCIConfigV2`) and exports no `OPENCODE_CONFIG_CONTENT`; it strips `permission`, `tools`, `autoupdate` and `subagent_depth` from `opencode-config`.

6. **Merge user config** — The operator's `opencode-config` is merged into the V2 config at spawn time, so nothing is written to the checkout or the global config. V2 retains its native plural `plugins` key.

7. **Install plugins** — Checks for both exact-version plugins and prepares missing ones before caching (see [When the Plugin Install Runs](#when-the-plugin-install-runs)). Systematic and the Fro Bot plugin are required; failure stops setup.

8. **Save tools cache** — If the plugin install ran and succeeded, saves the installed binaries for future runs.

9. **Configure authentication** — Sets up `gh` CLI auth according to the trigger's credential disposition and configures Git identity as `{bot}[bot]` for audit trails. At server startup provider keys use external files on ordinary runs, or a runner-owned proxy on isolated runs; `auth.json` is never written.

## Pinned Versions

Default versions are defined in `packages/runtime/src/shared/constants.ts` (shared across surfaces) and `src/shared/constants.ts` (action-specific overrides):

| Tool         | Constant                     | Purpose                                  |
| ------------ | ---------------------------- | ---------------------------------------- |
| OpenCode CLI | `DEFAULT_OPENCODE_VERSION`   | The AI coding agent platform             |
| Systematic   | `DEFAULT_SYSTEMATIC_VERSION` | OpenCode plugin for structured workflows |

`systematic-version` can be overridden per run. `opencode-version` accepts only the recorded V2 pin (unset, `latest`, or the exact pin with or without a `v`): any other value fails input parsing, so a binary of another version already on the runner is never used. Stock tool pins are updated via Renovate-managed PRs. The OpenCode default is the stock V2 pin in `opencode-v2-pin.json`: Renovate bumps its `version` and a post-upgrade task regenerates the per-asset digests. A harness release does not change the Action default.

The bundled Systematic pin participates in the tools-cache key, so advancing it triggers a fresh plugin installation even when the OpenCode binary itself is already cached.

Bun is the package manager for this project's own workspace, not a tool the Action installs. Every workflow in this repository gets its Bun from the root `package.json` `packageManager` field through `.github/actions/setup`, which fails the job if the installed Bun differs from it.

`DEFAULT_OPENCODE_VERSION` is the **stock OpenCode V2 pin**, read from `packages/runtime/src/shared/opencode-v2-pin.json`, which records the version and each release asset's SHA-256. Installation requires both the recorded digest and the release's `SHA256SUMS` line to match. The build checks that the version and digests survive bundling (`tsdown.config.ts`). `latest` selects this same recorded pin without an upstream lookup.

The Action no longer runs V1. A V1 `opencode-version` (a stock 1.x version or a `+harness.`/`-harness.` build) fails input parsing with an error that names the input and the value, and so does any V2 version other than the pin. To keep running V1, pin the Action to its last pre-cut release, `fro-bot/agent@v0.137.0`, and set `opencode-version` to the final V1 harness build `1.19.5+harness.bf7f7dfe`. A V1 run cannot see sessions created on V2, and a later V2 run keeps its own copy; nothing reconciles the two. The gateway and the workspace image are V2-only too; to roll back past the cut, redeploy the previous image pair from GHCR.

## OpenCode V2 setup

### Binary and plugin preparation

`src/services/setup/opencode.ts` verifies stock V2 archives against the asset digests recorded in `packages/runtime/src/shared/opencode-v2-pin.json`. An unrecorded V2 version or missing digest fails closed, as does a mismatched download; V2 does not silently fall back to a V1 binary. Linux uses tar archives and macOS uses zip archives; the workspace image selects the matching Linux musl asset.

V2 installs both Systematic and `@fro.bot/opencode-plugin`, pinned by `DEFAULT_SYSTEMATIC_VERSION` and `FRO_BOT_PLUGIN_VERSION` in `packages/runtime/src/shared/constants.ts`. The latter supplies the four session-history tools, the same-run subagent resume guard and, when `trace-endpoint` is set, the run's [trace](#tracing-a-run). `plugin-install-v2.ts` performs bounded preparation outside the real session database. `src/harness/phases/v2-server.ts` checks both exact plugin specs before every spawn. A warm plugin cache makes this a cheap check; a missing plugin uses the bounded installer before the shorter server-readiness deadline begins. Failed preparation or an inactive required plugin prevents execution.

Plugin activation has its own readiness gate in `packages/runtime/src/agent/server-v2.ts`. Since upstream 2.2.7, `/api/agent` can answer successfully while `/api/plugin` is still empty. The harness polls the plugin list for up to 60 seconds until every expected plugin is active; a listed failure stops the gate immediately. An HTTP-ready server is therefore not yet a runnable agent.

### Provider credentials and restored state

On non-isolated runs, the Action narrows `auth-json` to supported API-key entries and writes each key to its own owner-only file outside cached paths (`credential-files-v2.ts`). Configuration refers to those files through `{file:...}` rather than embedding key bytes. The provided file reference wins over an inline operator key for the same provider while preserving its other settings. Isolated runs instead use [the key proxy](#isolate-agent-the-key-proxy), without key files. Stale `auth.json` is removed before spawn so V2's legacy migration cannot import provider secrets into the database that will later be cached.

Held execution claims from a killed invocation are cleared in the restored database before the server starts. After spawn, the credential gate checks the provider selected by the `model` input, even if no corresponding key was supplied, or checks the supplied providers if there is no `model` input. It accepts configured authentication references or a reported connection without reading secret values. In isolation, the separate provider proxy probe checks the selected model's route only when it is proxied; an MCP-only proxy has no model route to probe. Startup then waits for V1 history import to complete before any prompt; [[Session Persistence]] explains that migration barrier.

### Choosing a model and restricting providers

With no `model` input, every session is created on `opencode/big-pickle` (`DEFAULT_MODEL` in `packages/runtime/src/shared/constants.ts`). It is a free model served by OpenCode's built-in `opencode` provider, which needs no credentials, so a run works with `auth-json: '{}'`. The model runs on OpenCode's hosted service, not on the runner, so the agent's requests leave the runner.

Supplying credentials does not change the model. A key in `auth-json`, or a provider declared in `opencode-config`, is used only by a model on that provider, so set `model` (`provider/model`) to use it. A top-level `model` in `opencode-config` does not select the session's model either. When `model` is unset, the Action logs which model will run before it starts the server: a warning naming the providers whose credentials it does not use if any are supplied, or an info line if none are.

The Action leaves every built-in provider enabled, including `opencode`, unless the caller restricts them. `opencode-config` is merged into the server's config, so the OpenCode keys `enabled_providers` and `disabled_providers` work in it. The server removes a restricted provider and all its models from its registry, so nothing can run on it: not the session's model, and not a model the agent names for a subagent (such a call fails with a "not available" error and starts no session).

```yaml
- uses: fro-bot/agent@v0
  with:
    github-token: ${{ secrets.GITHUB_TOKEN }}
    auth-json: ${{ secrets.OPENCODE_AUTH_JSON }}
    model: anthropic/<model>
    opencode-config: |
      {"enabled_providers": ["anthropic"]}
```

This run can use only `anthropic` models. `disabled_providers: ["opencode"]` removes just the built-in provider and leaves every other provider enabled. Removing `opencode` without setting `model` fails at start, naming the default model and the cause, because the default model's provider is no longer there.

### Effective configuration and permissions

The Action also denies the native `websearch` action on V2; the workspace policy does not add that CI-specific deny. These tool rules steer the model's available actions, not the filesystem or network security boundary: an allowed shell can exercise the permissions and egress the process actually has.

V2 uses `plugins`, an ordered top-level `permissions` list, `update: disable`, and `experimental.subagent_depth: 1` (`permission-rules-v2.ts`). These are generation-specific spellings, not the V1 config shape. It also sets `experimental.codemode_agents: true`, which gives the scripts inside `execute` `agent()` and `llm()`; unlike the depth, an operator's `false` turns it off. The Action strips operator permission/tool overrides from top-level and agent maps before assembling the harness rules, and disables project-config loading at spawn.

Outside-checkout access defaults to deny in CI. Exceptions name the run-attempt response and attachment directories, an eligible integration work directory, the installed Systematic skills directory, the agent's own temp directory, and the two directories where OpenCode spills the agent's own output. Secret-shaped reads and edits are denied while `.env.example` remains accessible.

The last two exist because the deny otherwise blocked the agent from its own work (#2440). Without them the model could not `cd` into a `mktemp` directory, and it could not read back the long shell output and truncated tool output that OpenCode writes to a file and points the model at. A run without isolation used to share the runner's `/tmp`, which no rule allows, so the Action now gives it a fresh owner-only `TMPDIR` under `RUNNER_TEMP` (`fro-bot-agent-tmp-*`, created with `mkdtemp` in `src/harness/phases/agent-tmp-dir.ts`), and both OpenCode's own temp files and the model's scratch files land inside that one allowed directory. The runner clears `RUNNER_TEMP` at each job's start and end, so the Action does not remove it. If `RUNNER_TEMP` is unset or the directory cannot be made, the agent keeps the ambient `TMPDIR` and no rule is added. An `isolate-agent` run uses the sandbox home's fixed `tmp` directory instead. The spill exceptions name only the `shell` and `tool-output` subdirectories of OpenCode's data directory, never the data directory itself, which holds the session database. On an isolated run these are fixed paths under the sandbox home, and the launch fails closed if the account's home would put them anywhere else. Without isolation they are resolved from the server's own `XDG_DATA_HOME` (or `~/.local/share`), and a data home that is not a plain absolute path gets a warning and no exception rather than a failed start (`resolveSpillDirectories` in `src/harness/phases/v2-server.ts`). Because the data directory is reused across invocations, the exceptions also cover spill files from earlier runs, which are the same agent's output. `question`, session moves, and worktree creation are denied. The post-spawn permission gate inspects effective per-agent rules, so writing an intended config alone cannot establish readiness.

The bundled-skills exception fixes a precedence problem shared with V1: a catch-all outside-directory deny could shadow OpenCode's own skill grant, leaving a loaded skill unable to read its references or execute its scripts. The resolver admits only the exact installed version's `@fro.bot/systematic/skills` directory, including the newest installed V2 generation directory. It grants neither the entire package cache nor arbitrary symlink destinations. Edit tools are denied there, but this is not filesystem read-only protection: shell commands can still write within an allowed external directory. A missing resolution warns and adds no grant.

### Caller MCP servers

On credential-withheld triggers, `buildCIConfigV2` rejects `{env:...}` references anywhere in the operator configuration before MCP filtering. Upstream substitutes environment values into config text before parsing, so even an allowlisted but attacker-influenced environment value could otherwise add JSON structure after the harness checked it. This whole-config rejection is distinct from the non-fatal per-server filtering below.

`opencode-config` `mcp` reaches V2 through `mcp-servers-v2.ts`, which `buildCIConfigV2` calls before it builds the permission rules. V2 2.2.5 reads two spellings, the legacy `mcp.<name>` map and the native `mcp.servers.<name>` map; both parse into one typed list (`local` with `command`/`cwd`/`environment`, `remote` with `url`/`headers`/`oauth`), and a bad shape fails setup with an error that names the server and field but never a value. The config is not rewritten into one spelling, because the native server schema (`disabled`, a `timeout` object, snake_case `oauth`) is not something the harness can read from the pinned source; entries pass through as authored. A server literally named `servers` or `timeout` is a server only when its value has `type`, the same rule upstream applies.

The Action adds no permission rule for a configured server. On stock 2.2.5 the `build`, `general`, `plan` and `compaction` agents already allow `*`, so a server's tools run without an ask for them; `explore`, `title` and `summary` deny `*` and stay without those tools, which keeps `explore` read-only. Configured `permissions` apply to every agent, so an allow rule could not have been scoped to one agent. Upstream names each tool `<server>_<tool>` with every character outside `[a-zA-Z0-9_-]` replaced by `_` (`tool/mcp.ts`); `mcpToolNamespace` mirrors that, a test pins it, and the parse rejects two servers that sanitize to one name. With Code Mode on (the default), the tools reach the model through the `execute` tool as `tools.<server>.<tool>(...)`.

On a credential-withheld run (`resolveResponseDelivery`: every trigger except `schedule`, `workflow_dispatch` and the events listed in `credential-events`) untrusted text drives the model, so only static local MCP servers run. `applyOperatorMcpV2` filters `mcp` server by server, in both spellings, and keeps a server only when its `type` is the literal `local` and no `{file:` or `{env:` opening appears anywhere in its original definition: the server name, every known field and every nested or unknown key or string. Everything else is dropped: all `remote` servers, any server with a reference, any malformed entry, a non-literal `type`, and servers whose names sanitize to one tool prefix. A kept server is passed through as authored, in the spelling it was written in, and a literal `environment` is allowed. A literal `mcp.timeout` block stays when a server is kept. When no server is kept, the `mcp` key is removed. The helper logs the kept servers (info) and the dropped servers (warning) by sanitized, bounded name and never a value. A block whose layout cannot be read is removed whole, and the withheld path never fails setup. The filter exists because OpenCode substitutes `{file:...}` and `{env:...}` in `OPENCODE_CONFIG_CONTENT` as text before it parses it (`core/src/config/variable.ts`), so a header value, a query string, a `mcp.timeout` block with a substituted `type` or a name can resolve to something the harness never inspected, and the default agent allows every MCP tool. For the same reason a top-level operator key whose own name carries a `{file:}` reference is removed on those runs, since it could resolve to `mcp`; that check is on the top-level key names only, not recursive. A kept server is trusted operator code, not a sandbox: its command comes from the workflow config and its definition reaches a process the checkout controls, so operators must not put secrets in the command, its arguments or a literal `environment`. The child environment is unchanged (`filterAgentEnv(process.env)` plus the server keys), and fork pull requests remain the caller's restriction. The substituted file content is JSON-escaped (`variable.ts`, `JSON.stringify(...).slice(1, -1)`), so a `{file:}` reference inside a string cannot add structure. The `{env:}` pass is different: it splices the raw value first and escapes only when that fails to parse (`variable.ts:27-37`), so an attacker-influenced allowlisted value (a branch name in `GITHUB_HEAD_REF`, say) could inject JSON after the Action's strips. So on a withheld run `buildCIConfigV2` fails setup, before anything else, if the operator's `opencode-config` contains `{env:` in a key, a value or a nested string (checked on the serialized object, case-sensitively, as upstream matches it); the error names the rule and the trigger and echoes no value. This check runs first, so a server with `{env:` fails setup instead of being dropped; the server-by-server drop of `{env:` applies to the helper only. The check reads only the operator's input; the Action's own generated config uses `{file:}` references alone. Provisioned runs are unchanged.

On a provisioned run `mcp` passes through after validation. The parser checks the legacy server schema, positive-integer timeout settings, and the fields shared with native entries. Native-only fields pass through for OpenCode to validate. String fields containing `{env:}` or `{file:}` references are checked after substitution by the server rather than format-checked by the harness; structural checks still apply. The credential disposition reaches `buildCIConfigV2` as a required input through cache restore and server startup. No V1 pass-through execution path remains.

### Server and workspace boundary

V2 workspace provisioning does not create `auth.json` and removes a stale one. Credentials are supplied as per-spawn key files instead, avoiding an unused secret-bearing file in the agent's home. `workspace-config-v2.ts` sets the per-location idle timeout to ten minutes rather than upstream's sixty, releasing idle location memory without changing the gateway's completion gate.

The runtime images separate tool needs as well. `deploy/gateway.Dockerfile` removes npm, Yarn, and Corepack because the daemon needs no package manager. `deploy/workspace.Dockerfile` supplies verified Bun and pins npm/npx through its `NPM_VERSION` build argument for agent tasks, replacing the base image's npm tree and removing Yarn and Corepack. This image provisioning is separate from Action setup, which installs no JavaScript runtime.

`packages/runtime/src/agent/server-v2.ts` runs `serve --stdio` with held stdin, an explicit loopback port, a per-spawn Basic credential, and a scrubbed child environment. Readiness includes the agent endpoint and an active-plugin check, followed by the surface's permission and credential gates. Shutdown interrupts remaining sessions, closes stdin, and confirms process exit; [[Background Subagents and Ownership]] explains the directory-release check that precedes it.

A V2 workspace runs one OpenCode server per run and gives it a fresh database rather than restoring Action memory. For each start the workspace agent writes each API key to a private file, which the config references as `{file:...}`, then verifies the required provider before answering that the server is ready (`apps/workspace-agent/src/opencode-credentials-v2.ts`). The files are removed with their server. A fresh database skips the legacy auth import, so merely writing `auth.json` would leave it unauthenticated. No key is stored in the session database or put in argv, environment, or config content on this path.

The workspace proxy takes the run from `x-fro-bot-run-id`, translates the gateway bearer to that run's server credential and forwards only `V2_GATEWAY_ROUTES`, for that run's repository directory only; credential enumeration never reaches the gateway-facing surface. A request for a run with no ready server is refused. The image's baked `WORKSPACE_IMAGE_OPENCODE_VERSION` is reported on readiness and must pass the gateway's V2 admission check. Plugins are baked at image-build time, and the workspace agent preserves the unprivileged process identity described below.

## Platform Support

The action runs on Linux and macOS, on x64 or arm64 — four combinations, and no others. `getPlatformInfo()` in `src/services/setup/opencode.ts` now asserts that matrix up front and throws a message naming the offending `platform/arch` pair, rather than mapping unknown values onto plausible-looking defaults.

There are no lookup-table fallbacks: an unsupported platform or architecture fails before a URL is built, and the error names the offending pair. Archive-extension selection does not special-case `.zip`, and download validation always runs the `file(1)` check, because no Windows path is reachable.

## The Install Directory and the Executable

Two different strings describe an OpenCode install, and conflating them caused a cluster of `EACCES` failures worth understanding as one story.

`installOpenCode()` returns a **directory** — that is what `@actions/tool-cache`'s `cacheDir`/`find` return, and it is what `core.addPath()` expects to receive. But several consumers need an **executable path** to hand to a child process: the Systematic plugin install spawns OpenCode directly, and every child that inherits the environment sees `OPENCODE_PATH` too (the deny-by-default env filter lets the `OPENCODE_` prefix through). Passing the directory to any of those spawns it, which fails with `EACCES` because a directory is not executable.

The fix is a single helper, `opencodeBinaryPath()`, that owns the on-disk layout and is the only place allowed to turn an install directory into an executable path. `SetupResult` now carries both values as separately documented fields — `opencodePath` (the directory, consumed by `addPath` and reported as the `opencode-path` output) and `opencodeBinaryPath` (the executable, used by anything that spawns). `ensureOpenCodeAvailable()` in `packages/runtime/src/agent/ensure-opencode.ts` deliberately takes different halves for different purposes and logs both, on the reasoning that the entire failure mode was "which of these two strings got exported", so a recurrence should be diagnosable from the run log alone.

## When the Plugin Install Runs

The plugin install (`installPluginsV2`) runs unless `arePluginsCachedV2` finds both exact-version plugins already in the cache home. The tools cache is saved after the install, and also on a tools-cache miss. A tools-cache hit whose binary has gone missing falls through to a fresh OpenCode install, so the plugins are checked again. A failed or timed-out plugin install fails startup with a named error: the server would otherwise install the plugins at boot with no bound, or skip one that failed to load.

## Configuration Assembly

`buildCIConfigV2` (`src/services/setup/ci-config-v2.ts`) builds the server config when the server spawns. It is passed to the server at start and never written to disk, but the server receives it in its environment (`OPENCODE_CONFIG_CONTENT`) and the agent's shell inherits it, with or without `isolate-agent`, so the agent can read every value in `opencode-config`, including MCP `headers`, local-server `environment` and `{file:...}` references. Keep credentials out of it; provider keys belong in `auth-json`. The ordered permissions, effective-rule verification, `update: disable` and `experimental.subagent_depth: 1` are described under [OpenCode V2 setup](#opencode-v2-setup). The operator's `opencode-config` is merged in, with `permission`, `tools`, `autoupdate` and `subagent_depth` stripped with a warning. Existing local `opencode.json` files are ignored.

### Workspace identity and control API

The deployed workspace splits authority between the service and the model-driven process. The workspace-agent retains the privileges needed for protected clone staging, journals, and network fetches; the OpenCode process and its tools run as an unprivileged account. On startup the entrypoint migrates existing root-owned checkouts through a symlink-aware filesystem handoff, while protected secrets and state remain under root-owned paths (`deploy/workspace-entrypoint.sh`, `deploy/compose.yaml`). Fresh clones are handed off before agent execution. This keeps the checkout writable by the agent without giving it ownership of the credential and maintenance directories.

The same bearer used by the gateway to attach to the OpenCode proxy on port 9200 also protects the workspace control API on port 9100. Clone, inspect, update, recovery, and backup routes check it before parsing request bodies; only health and readiness are unauthenticated (`apps/workspace-agent/src/server.ts`). Without that boundary, an agent tool running inside the container could call the loopback control API to mutate its own checkout outside the gateway's admission path. [[Architecture Overview]] describes how the gateway and workspace divide checkout preparation.

### Server-start task-reuse guard

The `@fro.bot/opencode-plugin` guard admits a `subagent` resume only for a child this run dispatched from the calling session, and only on the Action host; the workspace (loaded from the config content the workspace agent passes at spawn) refuses every resume. See [[Background Subagents and Ownership]].

## Tools Cache

The setup module maintains its own cache (separate from the session cache) for installed binaries. It restricts cached paths to OpenCode tooling (the tool-cache directory and the OpenCode cache directory), so no stale configuration is restored.

The key:

```text
opencode-tools-v2-{os}-oc-{opencodeVersion}-sys-{systematicVersion}
```

Advancing either version produces a new key and a fresh install. V2 also qualifies the tools key with the recorded binary digest identity and Fro Bot plugin version, preventing reuse of an older verified asset or guard/session-tools bundle.

On a cache hit, the module verifies the binary is actually present in the tool cache before trusting it — cache hits where the binary is missing fall through to a fresh install. This cache typically saves 10-20 seconds per run.

A denied tools-cache write is now surfaced as a failure rather than swallowed. When the cache backend rejects a save — for example because the run holds a read-only cache token — the module reports it instead of pretending the save succeeded, so a silently non-persisting tools cache cannot masquerade as a healthy one. The same read-only-token discipline applies to the session cache; see [[Session Persistence]].

## Security

Credentials are handled with care:

- **Provider authentication** uses owner-only key files referenced by config on the Action, and loopback credential provisioning on the workspace. Credentials are regenerated from secrets, outside the session transport.
- **Git identity** is forced to `{bot}[bot]` so commits made by the agent have a clear audit trail.

### GitHub credential disposition

The GitHub token the agent might use to post is provisioned **conditionally**, driven by the response-delivery decision computed in [[Execution Lifecycle|bootstrap]]. On every flow except `schedule`, `workflow_dispatch` and the events listed in [`credential-events`](#giving-mention-events-the-credential) the credential is **withheld** — `configureGhAuth()` skips setting `GH_TOKEN`, skips writing the `gh` `hosts.yml`, and clears any ambient `GH_CONFIG_DIR` from earlier workflow steps. The rationale is that on those flows the action posts the agent's answer itself (the file-convention delivery path), so the model has no legitimate need to call `gh`, and the credential is kept out of the agent's environment, `gh` config and prompt. A preflight check (`git-credential-check.ts`) additionally asserts that no persisted git credential is present in the _effective_ git config for the workspace — local, global, system, worktree-scoped, or anything pulled in via `include`/`includeIf` — plus the `origin` remote URL, on these flows, which is why consumers are asked to check out with `persist-credentials: false`. Because the check reads global and system scope too, a credential planted anywhere on the runner (not just this checkout) is caught — but on a reused, non-ephemeral runner that also means a global/system config planted by an earlier job stays visible to every later job until the runner is recycled. The check has two narrow fail-open exceptions — no git binary, and a workspace that is not a git repository at all — and both are compatibility exemptions, not proof a credential is absent: they mean part of the check could not run, not that it ran and found nothing. Autonomous flows (`schedule`, `workflow_dispatch`) keep the credential provisioned, because they legitimately create branches, commits, and PRs on their own; an event the operator lists in `credential-events` is provisioned the same way. Even when provisioned, the credential stays inside the Action: `GH_TOKEN` and `GH_CONFIG_DIR` are set only in the Action's own process (and the `gh` config reaches the server it spawns), never written to `$GITHUB_ENV`, so later steps in the caller's job don't receive the Action's token. The `gh` config directory (`<RUNNER_TEMP>/gh-config-*`, whose `hosts.yml` holds the token) is recorded in the action state the moment setup creates it, and removed at the end of the run, on success, failure and cancellation (the post step removes it if the main step was killed before its own cleanup). A `gh auth login` that fails or times out removes its directory at once, since nothing publishes it. Under `isolate-agent` it is removed only after the sandbox take-back restored it; if the take-back was not confirmed it is left in place, like every other sandbox-writable path. A step that needs a credential after `fro-bot/agent` must supply its own.

When a same-repo PR comment produces workspace edits, the action still needs a way to land them despite withholding the token — this is what the [[Execution Lifecycle|brokered push]] step provides. It commits on the model's behalf through the action's own Octokit client, so the write is gated by trusted event facts and a path allowlist (`brokered-push-validation.ts`) rather than by handing the agent a credential. Keeping `persist-credentials: false` remains essential: it ensures the withheld token has no residual copy in `.git/config` that a same-user shell inside the agent could read.

### Giving mention events the credential

`credential-events` gives the model the credential on mention-driven events, so it can do work a mention asks for, while the Action keeps posting the reply. `schedule` and `workflow_dispatch` always get the credential. The input is a comma-separated list, empty by default. It accepts only the exact names `issue_comment`, `issues`, `pull_request_review_comment` and `discussion_comment`. Whitespace around a name and empty entries are ignored, and a repeated name counts once. An unknown name, a wildcard such as `*` or `issue_*`, or a name in a different case fails input parsing with the list of valid names (`parseCredentialEvents` in `src/harness/config/inputs.ts`). `pull_request` and every other event cannot be listed. The list only adds events; `schedule` and `workflow_dispatch` provision whatever it holds, and an empty list leaves every run as it was.

Bootstrap passes the list to `resolveResponseDelivery`, so a listed event resolves to the credential **provisioned** with `file-convention` delivery (delivery `none` with `response-mode: none`). The credential is also withheld, for every operator, when a listed event is about a pull request whose head repository is not this repository (a fork) or cannot be resolved (an API error, a timeout, a deleted fork): an `issue_comment` on a PR (`issue.pull_request` present) and a `pull_request_review_comment` get one pull request lookup, the same bounded head-repository read repo skills use (`decideMentionCredential` in `src/harness/phases/mention-credential.ts`). The run then takes the normal withheld path (no `gh` login, no helper, withheld MCP and `{env:}` rules) and logs one info line with the reason; it still runs and the Action still replies. A comment on a plain issue, a `discussion_comment` and an `issues` event need no lookup. Delivery is separate from the credential: the model never posts the reply, comment or review. It writes the reply to the response file, and the Action posts it with the same guards as any mention (the fork-approval guard, the reviewed-head pin, one reply per run), discussion replies included. The model uses `gh` and `git` only for the work a mention explicitly asks for: branch, commit, `git push`, `gh pr create`. The request comes from the issue body on an `issues` event, opened or edited, and from the triggering comment on the other three. The PR is a separate work product and is linked in the reply. The selector carries `credential: provisioned` on these runs, which is what lifts the no-`gh` statements for that work. The brokered push is off, because the model pushes for itself. If the `gh auth login` that provisions the token fails, the run stops with `github-auth-unavailable` before the model starts, in any response mode, so `gh` and the git helper never fall back to a login the runner already holds. `schedule` and `workflow_dispatch` stop the same way unless `response-mode` is `none`, where they warn and continue. Only `model-gh` runs (`schedule` and `workflow_dispatch`) post for themselves, and `expect-delivery` applies only to those.

Without `isolate-agent`, the checkout holds no credential, so a plain `git push` would fail even with `gh` authenticated. A provisioned run therefore gives the OpenCode server child a host-scoped credential helper through its environment: `GIT_CONFIG_COUNT=2`, with `credential.<server origin>.helper` set first to the empty value (which drops any helper an outer config names) and then to `!gh auth git-credential` (`provisionedGitConfig` in `src/harness/phases/v2-server.ts`). The origin comes from `GITHUB_SERVER_URL`. Setup runs `gh auth login` without `--hostname`, so the helper works only for the host `gh` is logged in to: github.com, or whichever host `gh` was logged in for. The runtime writes `GIT_CONFIG_COUNT`, `GIT_CONFIG_KEY_n` and `GIT_CONFIG_VALUE_n` after the environment filter, which drops any `GIT_CONFIG_*` the job set, so only these entries reach git. The helper answers from the run-scoped `GH_CONFIG_DIR` that the model's `gh` already uses. It writes nothing to disk, leaves the checkout's `.git/config` alone and exports nothing to later steps. A withheld run gets no helper, and an isolated run gets the sandbox user's gitconfig helper described under `isolate-agent` below. This applies to every provisioned run without isolation, `schedule` and `workflow_dispatch` included.

What listing an event accepts:

- Listing `issues` provisions the credential on ordinary issue opens, even when the body has no mention. Edits still need a mention.
- The model holds the token on that event. It reads issue bodies, other comments, review threads and repository files that the author gate does not authenticate: the gate decides who can start a run, not who wrote what the model reads. A prompt injection in that content acts with the token, so use a narrowly scoped one.
- A checkout that persisted a credential fails a listed mention event before the model starts, because git sends a persisted `extraheader` before it asks the helper. Set `persist-credentials: false` on `actions/checkout`. `schedule` and `workflow_dispatch` runs are not checked.
- Without `isolate-agent` the agent can also read the token from the Action's environment, as described next.
- `mcp` in `opencode-config` is used as written on those runs. Remote MCP servers, their `headers` and `{env:}` references reach a model that reads untrusted text; the filter that cuts a withheld run to static local servers does not apply (see [Caller MCP servers](#caller-mcp-servers)). With `isolate-agent`, the key proxy holds the `headers`.

### Withholding is not an OS boundary

Withholding stops accidental exposure and casual authenticated use. On its own it does not stop deliberate extraction. The action's own process receives `github-token` as `INPUT_GITHUB-TOKEN`, and the agent runs as the same user on the same machine. On GitHub-hosted Linux runners, a process the agent starts can read that token from the action process's `/proc/<pid>/environ`. Deleting the variable in Node does not remove it from the process's initial environment, and the runner's `ptrace_scope` does not block the read ([#2135](https://github.com/fro-bot/agent/issues/2135)). The same applies on every trigger, and very likely to `ACTIONS_RUNTIME_TOKEN`.

#### `isolate-agent`: run the agent as its own user

> Supported setup: a published `fro-bot/agent@<ref>` on a GitHub-hosted Linux runner, nothing else. A run from a real published install has been checked end to end; the integration job covers the boundary itself on every PR.

Set `isolate-agent: true` (default `false`) and the Action runs the OpenCode server, and everything it starts, as a throwaway local user on the runner. The Action creates the account (its home starts empty), hands it only the paths it needs (the checkout, the response directory, the session storage and the `gh` config directory when the trigger provisions one; no provider key files), launches the server through `sudo` into the read-only view (below), then `setpriv` with no supplementary groups, no capabilities and `no_new_privs`, and removes the account at the end.

Read-only view: the server starts inside its own mount namespace, in which the whole filesystem is a read-only copy of the runner's. Before the agent's user takes over, the Action binds the root recursively onto a new root, remounts every mount under it read-only (deepest first, then re-reads the mount table and refuses to start unless every mount outside the places listed here is read-only), and switches into it with `pivot_root`. Before any of that, the launch waits at a gate: its first step records the id of its own mount namespace in a directory only the Action and root can write, and the Action lets it go on only after it has read and checked that id. A launch whose id was never recorded does not run, and the teardown never takes the launcher's exit as proof that the launch is gone. The agent can write only to: the checkout, the response directory, the session storage directories (`XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_CACHE_HOME`, `XDG_STATE_HOME` for `opencode`), the `gh` config directory when the trigger provisions one, its own home, and a private `/tmp`, `/var/tmp` and `/dev/shm` that disappear with the namespace. The attachment and skill inputs are mounted read-only. So `/usr/local/bin`, `/opt`, the hosted tool cache and every other shared directory cannot be changed by the agent, and a program the runner starts by name afterwards is not one the agent supplied. The agent has no capabilities and cannot remount the read-only mounts, from a user namespace or otherwise.

The mount-table check (`packages/runtime/src/agent/sandbox-view.ts`) judges every mount stacked on a path, and allows only the topmost mount at a declared writable path to be writable. Since #2612, "topmost" means the last mount for that path in mountinfo order, not the one with the highest mount id: the kernel hands out the lowest free id, so a fresh mount can carry a lower id than the mount it covers. `proc_pid_mountinfo(5)` documents parent relationships, not creation order, so parent ids serve as a cross-check. A table in which the mount judged topmost is the parent of another mount on the same path is refused, and the view fails closed. When verification fails, the failure report lists the mounts involved as short `id<parent path options fstype` lines. The mounts at the failing path come first, then those on declared or stacked paths, then the rest. `server-v2.ts` appends them, bounded to 3,500 printable characters, to the start error, so an unexpected ordering can be seen in the log. The lines carry only mount paths and per-mount options, never file contents.

The agent's `PATH`: the runner's `PATH` as the Action saw it at the start of the run, so the tools earlier steps added (`actions/setup-node`, `setup-python`, `astral-sh/setup-uv` and the like, which install under the hosted tool cache) run for the agent as they do for the job. Entries that are not existing absolute directories are dropped, duplicates keep their first place, and the system directories (`/usr/local/bin`, `/usr/bin`, `/bin`) follow unless the runner's `PATH` already holds them. The directory of the OpenCode binary the Action itself resolved comes last of all (setup puts it on the live `PATH` only after the runner's was captured), so the agent's shell has `opencode` when nothing else provides it and never loses an earlier step's tool to it; like any entry it is left out if the agent can't enter it, and it is skipped, with a debug log, if the path is unknown. Nothing is filtered by whether the agent could write to a directory, because the view makes every shared directory read-only. `bun` and `pnpm` run for the agent too, although their setup actions install under the runner home. Three install roots are granted read and execute, never write: `~/.bun/bin` (`oven-sh/setup-bun`), `~/.bun/install/global` (packages installed with `bun add -g`, which link their bins into `~/.bun/bin` as symlinks the grant does not follow, so the targets need their own grant) and `~/setup-pnpm` (`pnpm/action-setup`). A root is granted only when it exists, is a real directory (not a symlink) owned by the runner, and is reached through no symlink. Besides that, a directory of the agent's `PATH` must lie inside `~/.bun/bin` and `~/setup-pnpm`, and `~/.bun/install/global` is granted only when `~/.bun/bin` is. Bun's download cache (`~/.bun/install/cache`) is not granted: the agent's cache is in its own home, and walking the runner's cache on every grant and take-back only cost time. It is refused if it overlaps the runner's temp directory, the actions directory, the checkout or any directory the agent can write. The home itself becomes traversable only: its other entries stay unreadable, so a canary file or directory beside the roots is still refused, and so is the rest of `~/.bun`, which becomes traversable only. Everything inside a granted root is readable by the agent; neither tool keeps configuration or credentials there. The grant never follows a symbolic link: a link inside a root that points outside it receives nothing, and the agent can use it only as far as the target's own permissions allow, which for the rest of the home is not at all. The roots stay read-only in the view, take-back removes every grant, and a tool installed anywhere else under the home (`~/.local/bin`, `~/.cargo`) is still not reachable. Once the grants are in place, the Action checks each `PATH` entry as the agent and leaves out any it can't enter (the hosted image puts `~/.cargo/bin` and `~/.dotnet/tools` on the runner's `PATH`), so a missing command is reported as not found, not permission denied. The dropped entries are logged. The agent gets its own XDG directories in its home (`~/.local/share`, `~/.config`, `~/.cache`, `~/.local/state`), so any tool that follows XDG keeps its cache and state there: `pnpm`'s store under `~/.local/share/pnpm/store`, `uv`'s cache under `~/.cache/uv`. The `opencode` entry in each is a link to the runner directory the Action hands over, where the server's database, logs and config live. `bun` doesn't follow XDG, so when its bin directory is granted `BUN_INSTALL_CACHE_DIR` points at `~/.bun/install/cache` in the agent's home. An install therefore leaves no cache in the checkout; a project's own `.venv` or `node_modules` stays where the project puts it. Everything in the agent's home is removed with the account at the end of the run. The agent also gets its own `XDG_RUNTIME_DIR` (`~/.run`), so tools that keep sockets there, such as `agent-browser`, work. The Action passes the agent only a fixed set of environment variables, so a tool location set in the workflow doesn't normally reach it. Three are passed through when they name a directory the agent can enter: `PLAYWRIGHT_BROWSERS_PATH`, `UV_PYTHON_INSTALL_DIR` and `MISE_DATA_DIR`. To share browsers, Pythons or mise tools installed by earlier steps, install them under the hosted tool cache (for example `PLAYWRIGHT_BROWSERS_PATH: ${{ runner.tool_cache }}/ms-playwright`), which the agent can read but not change. Each is passed as its resolved path. A location under the runner's home or temp directory, or one that resolves into `/tmp`, `/var/tmp` or `/dev/shm` (private and empty in the agent's view) outside a directory the view binds back, isn't passed, and the tool falls back to its default in the agent's home.

Git treats the runner-owned checkout as safe for the agent through `safe.directory`, set both in the agent's `~/.gitconfig` and in its environment (`GIT_CONFIG_COUNT`), so a test that turns off git's global and system config files still sees a trusted checkout as long as it keeps the inherited `GIT_CONFIG_*` variables. A git call that also drops those (for example `env -i` with `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM` set to `/dev/null`) gets `detected dubious ownership`, because no config source is left to trust the checkout. Such a call must trust it itself: `git -c safe.directory="$GITHUB_WORKSPACE" ...`.

The agent's general-purpose XDG roots live inside its own home. Only each root's `opencode` entry links to the handed-over runner directory used by cache restore and save (`createAgentXdg` in `sandbox-lifecycle.ts`). Other tools, including uv and pip, can create their own configuration, data, state, and caches without trying to write into the read-only runner home. Bun has a separate install-cache override into the sandbox home; the runner's caches are not granted wholesale.

What the view does not cover: the checkout stays writable by the agent, so treat what it contains as untrusted in later steps. Read-only mounts do not stop use of sockets or devices the agent can already open, and the network is shared with the runner. Earlier steps and the runner's own files are trusted: the view protects what the job runs afterwards from the agent, not the agent from what was already there.

Isolation blocks extraction of the Action process's token through `/proc` and prevents writes to shared executables. It does not hide a GitHub token deliberately provisioned to the agent on autonomous triggers and on events listed in `credential-events`, and it does not make the writable checkout safe for later steps to execute. The input stays off by default because its published-install and runner prerequisites are narrower than the Action's ordinary platform support.

The checkout must not carry persisted credentials: `actions/checkout` must run with `persist-credentials: false`, because the agent user can read `.git/config`. The Action checks this on every trigger when the input is on and fails the run before setup if it finds one.

Pushing from the agent: in provision mode (`schedule`, `workflow_dispatch` and the events listed in `credential-events`), the agent's `git push` authenticates through the same `gh` token the sandbox already holds for `gh pr create`. The sandbox user's global gitconfig names `gh auth git-credential` as the credential helper for the GitHub server (`GITHUB_SERVER_URL`), so no token reaches the checkout's `.git/config` and `persist-credentials: false` stays required. Without `isolate-agent` the same helper is set through the server's environment (see [Giving mention events the credential](#giving-mention-events-the-credential)). When the credential is withheld there is no helper and the agent cannot push; a PR comment run can use [brokered push](Execution%20Lifecycle.md#brokered-push) instead.

Only a published install is supported: `fro-bot/agent@<ref>`, which GitHub downloads to `<work>/_actions/<owner>/<repo>/<ref>/` (a ref may contain `/`). The runner reloads `action.yaml` and opens `dist/post.js` by path at post time, as itself, so the whole install must be immutable to the agent. The preflight therefore requires, before anything is set up, that the script path (`process.argv[1]`, the bundle the runner started) is `<root>/dist/<file>` and `<root>` lies under `_actions/<owner>/<repo>/<ref>` of the runner's work directory (taken from `RUNNER_TEMP`, not assumed), that every component from the work directory down to `dist/` is a real directory with no symlink (checked with `lstat`, one component at a time), that the manifest and `dist/main.js`, `dist/post.js`, `dist/key-proxy.js` and `dist/sandbox-view.js` are regular files (`dist/trace-relay.js` must be one too, but only for a run that sets `trace-endpoint`: it is checked just before the relay would start, and a missing or unsafe file turns tracing off with one warning instead of blocking the run), and that the running bundle is the one the runner started. The repository the runner reports (`GITHUB_ACTION_REPOSITORY`, compared case-insensitively) must also equal the `<owner>/<repo>` of that path, and `GITHUB_ACTION_REF` must equal its `<ref>`, as provenance only. `GITHUB_ACTION_PATH` is not read: a composite action that wraps a published install (`uses: fro-bot/agent@<ref>` inside your own composite action) is supported, because the install is found from the running bundle, not from the composite's directory. A local `uses: ./`, an alias to an install, a directory named `..action`, or a symlink anywhere on the way all fail the run with `use a published fro-bot/agent@<ref>`. If it cannot tell how the Action was started, it fails closed. `_actions` is also a reserved subtree: handoff refuses any grant (checkout, XDG directories, temp, response and key directories, skills) that equals it, contains it or lies under it.

Writable checkout content stays untrusted for later steps of the same workflow job: anything the agent wrote there (scripts, a `.github` directory, hooks) can still be run by a step that trusts it. Take-back makes the files the runner's own; it does not make them safe to execute. Provisioned credentials (the `gh` config in provision mode) stay readable by the model; the provider key does not (see [the key proxy](#isolate-agent-the-key-proxy)).

State and repositories inside the checkout: the agent's `XDG_STATE_HOME` is in its private home and deleted with it. Set `agent-state-home` to an absolute directory inside the checkout (created if missing; a relative path, a path outside the checkout or any symlink on the way fails the run) and the agent uses it instead, handed over for the run and taken back like the other handed-over directories; its `opencode` entry still links to the runner's session storage (an `opencode` file, directory or foreign link already there fails the run before anything is changed, unless it is the runner's own real directory because its `XDG_STATE_HOME` is the `agent-state-home`). Git also trusts every repository under the checkout (`safe.directory` `<checkout>/*`, which needs git 2.45.3 or later; older git ignores it, and the run says so once at info), so a repository the runner cloned there works for the agent.

Setup time: account setup takes under a second on a hosted runner (370 ms was measured). The account-creation step is allowed 180 s, logs at info when it takes more than 10 s, and, if it does time out, leaves the account in place and ends the run `unsafe` instead of removing it.

Requirements: a GitHub-hosted Linux runner, not running as root or in a container job, passwordless `sudo`, `setpriv`/`setfacl`/`useradd`/`userdel`/`pkill`/`pgrep`/`find`/`gh` and the view's tools (`unshare`, `mount`, `umount`, `pivot_root`, `sh`, `lsns`, `readlink`, `sleep`) present, `fs.protected_hardlinks`/`fs.protected_symlinks` on, and a read-only view that builds and refuses a write on a throwaway directory (the preflight runs the real builder once). Any miss fails the run before setup with the failed check named. Self-hosted runners are unsupported even if they report a hosted environment, and so are two isolated steps in one job at the same time.

Blocked from the agent's shell: the Action's `/proc/<pid>/environ` and its ancestors' (which hold `INPUT_GITHUB-TOKEN`), `$GITHUB_ENV` and `$GITHUB_OUTPUT`, private directories under `RUNNER_TEMP`, the runner's home (default-deny, with only the granted paths opened), `sudo` and the Docker socket.

Still visible to the agent, by design: `OPENCODE_PASSWORD` (the server and its tools share one user), the checkout and prompt data, credentials the trigger provisions on purpose (the `gh` config in provision mode, and any token a checkout step left in `.git/config` with `persist-credentials`), world-readable system files, and unrestricted network egress. A separate tool user that hides the server password is a later phase.

After the agent stops, the Action kills every process in the launch's mount namespace as root (by the recorded id, whether or not the launcher is still alive) and confirms the namespace is empty, kills every process of the sandbox user and verifies none remain, then takes ownership of everything the sandbox wrote and restores the checkout's `.git/config`, `config.worktree`, `hooks/` and `info/` from a pre-agent copy. Runner-side git then runs with `core.fsmonitor` and hooks disabled and a replaced environment. Reads of the response file, session data and logs refuse symlinks and non-regular files. A `.git` that is not a plain directory, or any `.git/commondir` (which would redirect git's config and objects somewhere the restore does not reach), is refused at handoff and at take-back; at take-back it makes the release unsafe, and no runner-side git runs. The pre-run metadata the restore trusts (`config`, `config.worktree`, `hooks/`, `info/`) must contain no symlink or special file, and its config may hold only the keys `actions/checkout` writes: `core.{repositoryformatversion,filemode,bare,logallrefupdates,ignorecase,precomposeunicode,symlinks}`, `extensions.worktreeConfig`, `remote.<n>.{url,fetch,promisor,partialclonefilter}` (a `url` naming a transport helper such as `ext::` is refused), `branch.<n>.{remote,merge}`, `gc.auto`, `safe.directory`, `lfs.repositoryformatversion` (written once git-lfs is installed system-wide, as on the hosted images) and the sparse-checkout booleans `core.sparsecheckout`, `core.sparsecheckoutcone` and `index.sparse` (left in `config.worktree` by `git sparse-checkout disable`). Git itself parses the copy (`git config --file <copy> --list --null --no-includes`); any other key, including `include`, `includeIf`, filters, diff and merge drivers, aliases, `core.hooksPath`, `core.attributesFile`, `core.excludesFile`, `core.fsmonitor`, credential and `http.*` settings and submodules, fails the handoff and is named. A checkout that needs other keys is outside the supported baseline; that includes `actions/checkout` with `lfs: true`, which installs the LFS filter and hooks into the local config. If the stop cannot be confirmed or the take-back is unsafe, the run fails, publishes nothing and saves no session state, and the post hook never retries the save. Every privileged command runs under a deadline (take-back gets 120 seconds in total) and is killed when it overruns, which also ends as unsafe. On `SIGINT` or `SIGTERM` the Action stops the sandbox and attempts the take-back, within about ten seconds, before exiting. After an unsafe release, or when the main step died before it finished the teardown, nothing in the sandbox-writable log directory is read or uploaded: the Action records the teardown state (`pending` before the account exists, `restored` only after a confirmed stop and take-back, `unsafe` otherwise) and the post hook uploads logs, artifacts included, only for `restored`. Even then an isolated run never reads the shared log directory, because a later isolated step's sandbox can write to it before this step's post hook runs. At its own confirmed take-back the run copies the logs into a private directory under `RUNNER_TEMP` (regular files owned by the runner only; symlinks and anything else are skipped; capped at 100 MiB and 10,000 entries, and over either cap no logs are published), and cleanup and the post hook read only that copy. A run whose sandbox never started has no copy and uploads no logs. A signal that arrives during account creation or handoff waits for that step, then tears down what was really built.

##### `isolate-agent`: the key proxy

The provider API keys do not go to the agent's user. Before the account exists, the Action starts a small proxy as a separate process (`dist/key-proxy.js`, run by the runner user, not the sandbox user). The runner sends it the keys on stdin as one length-prefixed JSON frame; the process gets an empty environment and no key on its command line. It listens on `127.0.0.1` on a random port. The OpenCode config points each provider's `baseURL` at `http://127.0.0.1:<port>/<provider>` and sets `apiKey` to a random per-run placeholder, and no key file is written.

What the proxy does:

- Only the exact routes OpenCode uses are served: `POST /messages`, `/responses`, `/responses/compact` and `/chat/completions`, and `GET /models`, per provider and protocol. Anything else gets a fixed local error.
- The proxy serves on an ephemeral loopback port for the run only. It does not authenticate local callers and ignores any credential the caller sends: it drops the client's `Authorization`, `x-api-key` and hop-by-hop headers, sets the real key, and forwards over HTTPS to the provider's upstream (the provider's default, or the operator's `baseURL`). Redirects and upstream protocol upgrades are not followed.
- A non-2xx upstream body is read in full, any copy of the key is replaced with `[redacted]`, and a body that is compressed or too large is replaced with a fixed error. Success bodies are streamed as they are.
- The placeholder is only a value for the OpenCode config. The proxy never sees it and does not check it, so reading it gives the agent nothing the proxy's port does not already give: model requests on the allowlisted routes, never the key.
- Before the model starts, the Action sends one `GET` to the selected model's provider models route through the proxy (10 s limit; other configured providers are not probed). A 401 fails the run as `auth-rejected`. A 403, a 429, a timeout or any other answer logs a warning with its class (`forbidden`, `rate-limited`, `unreachable`, `unverifiable`) and the run continues. A 2xx only shows the upstream did not reject the key: some gateways serve the model list without auth.

Providers: `anthropic`, `openai` and `opencode-go` have built-in upstreams. A custom provider needs `provider.<id>.npm` (`@ai-sdk/openai-compatible`, `@ai-sdk/openai` or `@ai-sdk/anthropic`) and an `https` `options.baseURL`; the URL may not carry credentials, a query or a fragment, and may not be a cloud metadata address. Private and loopback addresses are allowed, because a gateway can sit on an internal network. Setup refuses, with the provider and a fix in the message: Bedrock, Vertex and Google generateContent providers; an `endpoint`, `api` or `baseURL` override anywhere but the provider's own base URL (at the provider, model or variant level, whatever its value type); `queryParams`; a `baseURL` built from `{env:}` or `{file:}`; and an operator provider with no `auth-json` key. To use any of those, set `isolate-agent: false`.

Values written directly into `opencode-config` are not hidden by isolation. Only `auth-json` keys and remote MCP `headers` (next section) are kept out of the sandbox. Setup compares the final config text with every `auth-json` key, raw and JSON-escaped, and stops the run without printing the value if one appears in it.

##### `isolate-agent`: remote MCP headers

On `schedule`, `workflow_dispatch` and the events listed in `credential-events`, the only triggers that keep remote MCP servers, the same proxy also holds the `headers` of every remote MCP server. A server is brokered when it has a `headers` key, including `headers: {}`. The config the agent sees points such a server at `http://127.0.0.1:<port>/mcp/<id>`, with no `headers` and with `oauth: false`. The proxy sends each request to the server's own URL with the configured headers set last. Servers without `headers` connect directly, as before.

What the proxy does for an MCP route:

- It serves `POST`, `GET` and `DELETE` on that route's path and passes the query through. It forwards the request's headers except the client's `Authorization`, cookies, hop-by-hop and forwarding headers, so MCP protocol headers such as `Mcp-Session-Id` and `Mcp-Param-*` reach the server.
- Responses stream through, including SSE. A redirect or protocol upgrade from the server becomes a local 502, and the client never follows it. In an error body, every copy of a configured header value, or of the token after `Bearer`, `Basic` or `Token`, is replaced with `[redacted]` when the value or token is 8 characters or more, and `WWW-Authenticate` is dropped.
- MCP routes have no first-byte or idle timeout, so a long tool call is not cut. Streams end when the run ends.
- An upstream 401, 403, 5xx or timeout makes only that server unavailable to the agent. The run goes on.

What this does not protect:

- **What the token can do.** The agent's shell can call any tool through the loopback route, so give the server a token scoped to what the run needs.
- **An upstream that returns its own credential** in a response, for example a debug tool that echoes request headers. The server is trusted with its credential.
- **Header values and scheme tokens shorter than 8 characters.** The proxy still holds them, but setup doesn't look for copies of them in the config or in the environment the sandbox inherits, mask them in logs, or redact them from error bodies.
- **Local servers' `environment`**, and anything else in `opencode-config`.
- **Runs without `isolate-agent`.** There the agent can read every value, as described above.

Setup refuses a config the proxy can't protect. The run fails before the sandbox starts, with the server named and no value printed:

| Refused | Fix |
| --- | --- |
| A `{env:...}` or `{file:...}` reference anywhere in a server that has `headers` | Write the value literally in a secret-backed `opencode-config` |
| A top-level key, or any key under `mcp`, whose name holds a reference | Name the key literally |
| `oauth` set on a server that has `headers` | Remove `oauth` and use a static header, or drop `headers` and let OpenCode log in |
| A URL that isn't `https`, or has credentials, a query, a fragment, a cloud metadata host or a non-canonical path | Use a plain `https://host/path` URL and move any secret into a header |
| A header name that is invalid, framing or hop-by-hop (`Host`, `Connection`, `Transfer-Encoding`, ...), or that repeats another header's name in a different case | Remove it; the proxy sets framing itself |
| A header value over 4,096 characters, more than 32 headers on one server, or headers on more than 64 servers | Trim the config |
| `headers` on a local server, on a server whose `type` is a reference, or on an `enabled`-only entry | Remove `headers` or give the server a literal `type: remote` |
| `enabled` or `disabled` that isn't a literal `true` or `false`, or the two set against each other | Use one literal flag: `enabled: false` (`mcp.<name>`) or `disabled: true` (`mcp.servers.<name>`) |
| A provider named `mcp` | Rename the provider |
| A header value with spaces or tabs at either end | Trim the value |
| A header value or scheme token of 8 characters or more that also appears elsewhere in the config | Remove the copy |
| A header value or scheme token of 8 characters or more that also appears in the step's environment, in a variable the sandbox inherits (such as an `OPENCODE_*` variable) | Remove the copy from the step's `env` |

The lifecycle owns the proxy. It starts it under the same signal handling as the sandbox, stops it after the sandbox is stopped and taken back, and treats an exit it can't confirm as `unsafe`. A proxy that died before the teardown fails the run: nothing is published and no session state is saved.

Without `isolate-agent`, keep write credentials out of the job that runs the agent:

- Give the agent job a read-only token, minimal `permissions:`, and `persist-credentials: false` on checkout.
- Set `response-mode: none` so the agent job never tries to post with the read-only token. With the default `github`, comment, issue and PR runs still publish the response and fail when the token can't write.
- Have the agent write its output (a patch, a PR or issue request, a comment body) to files and upload them as an artifact. Use `output-mode: working-dir` for code changes.
- Publish from a separate job on a fresh runner. That job mints the write token, runs only trusted default-branch code, validates the handoff (paths, size, target repository and branch, no force updates) and never executes model output.

Treat everything the agent produces as untrusted, including restored session state.

### Environment scrubbing at agent spawn

Independently of whether a credential is provisioned, the OpenCode child process is spawned under a **deny-by-default environment filter** (`packages/runtime/src/agent/filter-env.ts`, applied when `server-v2.ts` builds the child's environment). Only an enumerated allowlist of keys survives — GitHub Actions context, a handful of standard shell and locale variables, proxy/CA-bundle settings (including `NODE_EXTRA_CA_CERTS`, admitted by exact name), and the `OPENCODE_*`, `RUNNER_*`, `XDG_*`, and `LC_*` prefixes. No other `NODE_*` key is admitted. Anything ending in a credential-shaped suffix (`_TOKEN`, `_API_KEY`, `_SECRET`, `_KEY`, and similar), the `AWS_*` and `INPUT_*` prefixes, and `GITHUB_TOKEN`, `GH_TOKEN`, `OPENCODE_PURE`, and `NODE_OPTIONS` by exact name are stripped even if they would otherwise match. The filter builds the child's environment as a copy; the harness's own `process.env` is never reduced, so it can still reach the S3 backend.

The agent's `PATH` also starts with a guard directory holding an `opencode` command (`packages/runtime/src/agent/cli-shim.ts`), because the OpenCode 2.4 CLI otherwise starts a second, detached server on the run's state when the agent's shell runs `opencode api …` (#2369). The guard runs the real binary only for `--version`, `-v`, `version`, `--help`, `-h` and `help` given alone (the `ce:connect` host check runs `opencode --version`) and refuses everything else with exit 2 and one line on stderr. It is a runner-owned `0755` directory, made at server start under `RUNNER_TEMP` (the workspace: beside the per-spawn database; an `isolate-agent` run: granted to the sandbox user read-only like the other read grants) and removed when the server stops. The Action runs it once, as the user that will run the server, and leaves it off the `PATH` with one warning if it cannot run (a `noexec` `RUNNER_TEMP`, say); the run goes on without it. It is not a security boundary: the real binary can still be run by its absolute path, and without `isolate-agent` the agent runs as the same user and could rewrite the guard.

## Tracing a run

The Action can send an OpenTelemetry trace of each run to a collector you operate (RFC-007). Tracing is off unless `trace-endpoint` is set. There is no default destination and no project-operated collector.

```yaml
- uses: fro-bot/agent@<ref>
  with:
    trace-endpoint: https://collector.example.com/v1/traces
    trace-headers: ${{ secrets.TRACE_HEADERS }}
```

- `trace-endpoint` is the full URL of the collector's OTLP/HTTP traces route. It must be `https`. Plain `http` is accepted only for a loopback IP address such as `127.0.0.1`, for a collector running in the same job.
- `trace-headers` holds the collector credential, one `Name: value` header per line, for example `Authorization: Bearer <token>`. Keep it in a secret. It is refused with an `http` endpoint, because a loopback collector cannot prove who it is. For the same reason, do not put a token in the path or query of an `http` endpoint. An `Authorization` header that is only a scheme word (`Bearer`, `Basic` or `Token`), as happens when the secret it reads is unset, turns tracing off for the run with a warning, so nothing is sent. An empty `trace-headers` is not that case: tracing stays on with a notice, and spans go out with no credential.
- A value that is not accepted turns tracing off with one warning. It never fails the run.
- Collector exports honour `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY`, whether the run's own trace, the plugin's spans in a local session or the relay's forward of the plugin's spans. Loopback endpoints never use a proxy. The relay child gets only these proxy settings and `NODE_EXTRA_CA_CERTS` from the Action's environment.

### What a trace contains

Each turn of the session is one trace. It has a span for the agent, one for each model request and one for each tool call. A subagent's spans sit under the tool call that started it. Span names and attributes follow the OpenTelemetry GenAI conventions. The agent's span carries the prompt.

For Langfuse, the agent's span also carries the turn's final answer as `langfuse.observation.output`, so the agent observation shows its answer and not only the model requests beneath it (`packages/opencode-plugin/src/tracing/turn-model.ts`). The answer is the text of the last primary model request that finished without asking for tools. It is left out when the turn did not end cleanly, when a later request in the same execution makes it stale, or when any primary step stopped at the output limit, because a continuation would otherwise be exported as the whole answer. Langfuse's OTLP ingestion reads input and output from one attribute family, so once that output key is set it no longer reads `gen_ai.input.messages`. A plugin change after the release the Action currently pins also copies the prompt to `langfuse.observation.input` (#2557). Until the Action pins a release that includes it, the agent observation in Langfuse can show the answer with no input. Both keys count as content, so the exporter may leave them out to fit a span under the request limit, as it does for other content.

The spans carry content:

- the system instructions, the messages and the tool definitions of each model request, as the Fro Bot plugin saw them before the request was sent;
- the model's reply, its token usage and its finish reason;
- each tool call's arguments and the result the model received.

The messages of a request include the session's earlier history. So the first traced request of a restored session exports turns from before tracing was turned on.

A trace can hold private repository content, text written by other people (issue and comment bodies, fetched web pages) and secrets. Treat the collector like a store of CI logs with secrets in them: limit who can read it and how long it keeps data.

Every span also carries the session id, the repository, the run id and attempt, the job, the trigger and the Action step's invocation id. For Langfuse, every span carries `langfuse.session.id` and the run identity as `langfuse.trace.metadata.*`. Other backends ignore these. In an Action run the session is the conversation: `<owner>/<repo>:<key>`, where the key is the issue, pull request or discussion, or the run itself for `schedule` and `workflow_dispatch`. The id is sent as is, skipping only the scrubber's name/value rule (a repository named `tokentoilet` would otherwise read as a credential assignment), and only when it matches the session id grammar; an id that does not match, or that holds a registered secret or a credential shape, is sent as no session, never hashed. The plugin release the Action pins carries this rule, so a repository whose name contains a word like `token` or `secret` keeps its turns and lifecycle spans in the same readable session; traces exported earlier under a `sha256:` id keep that id. A local session uses the OpenCode root session's id, prefixed with `<owner>/<repo>:` when the checkout's GitHub `origin` resolves (otherwise the bare id). The prefix is declared by the checkout, not verified. Turns exported before this release stay in Langfuse under the OpenCode root session id, while new Action turns use the qualified key, so a conversation that spans the upgrade shows as two sessions; every turn span carries `fro_bot.root_session.id`, the OpenCode root session id, to join them.

For Langfuse, the root span of each trace carries `langfuse.trace.name`, which Langfuse shows as the trace's name. The run's own trace (below) is named `fro-bot action`, and turn traces are named `fro-bot run` (a continuation trace has the same name). Both are fixed strings, and only the root span has one.

### The run's own trace

The Action also sends one trace per run of its own work, with service name `fro-bot-action`. Its root span `action.main` covers the main step. Under it are:

- A span for each phase: bootstrap, routing, dedup, coordination lock, acknowledge, repo skills, trace relay start, cache restore, session prep, execution, release, isolation take-back, review reconciliation, finalize, cleanup and report.
- Child spans for the slow work inside a phase: the OpenCode and plugin installs, each cache tier tried, the server start and isolation handoff, response posting and the cache save.
- A `post` span from the post step, when it runs.

Every span carries `fro_bot.outcome` (`succeeded`, `incomplete`, `failed`, `skipped` or `cancelled`) and `fro_bot.reason`. Errors set the span's error status and add an `exception` event. Decisions such as the dedup result, the lock result and each start gate are events.

A span is marked `failed` only when its work actually failed, not when it had nothing to do or another tier covered it (#2473). The `cache save` span (and the post step's `cache save retry`) of a save whose Actions cache write was rejected but whose object-store copy landed is `succeeded` with reason `store-only`, matching the `cache-save-result` output, because the session state is durable (`src/shared/cache-save-span.ts`). The isolation take-back phase of a run that stopped before the sandbox account was created, such as a dedup skip, is `skipped` with reason `never-started`, so it is not counted in `failed_phases` (`src/harness/run.ts`).

This trace carries what the run log shows for those phases: the repository, ref, run id, job, trigger and conversation key, outcomes, durations, and error messages. Error messages are scrubbed of every secret the Action holds and capped at 1,024 characters. If a known secret is too short or too long to match safely, the trace carries no free text at all. A secret the Action never received, such as a repository secret used by another step, is caught only if it has a recognisable shape. The trace carries no prompt, model output or tool content.

So that Langfuse's Sessions view shows something for the run, `action.main` also carries a summary written as Markdown, because Langfuse renders a string as Markdown and shows a JSON object as a collapsed key-value table. The input is one line, such as `` `pull_request.opened` on `owner/repo` @ `2091/merge`, isolated ``: the event (or the trigger, when the event is not known), the repository, the ref and whether `isolate-agent` is on, with any part that is not known left out. The output is a first line such as `**succeeded** in 1m 48s, 3 phases — completed`, then a table with the outcome and time of each phase in order. Each is capped at 4 KiB; a table that would pass the cap is cut at a whole row and ends with a row that counts the rest. Values are escaped (`|`, backticks and line breaks) so a ref or phase name cannot break the table. The level is `ERROR` for a failed run and `WARNING` for a cancelled, skipped or incomplete one, and the reason is the status message. The same facts, as typed fields for filtering, are on `action.main` alone as `langfuse.observation.metadata.*`: `trigger`, `event`, `repository`, `ref`, `isolate_agent`, `outcome`, `reason`, `duration_ms`, `phase_count` and `failed_phases` (the phases that failed; skipped, cancelled and unfinished phases are not counted). When the trace carries no free text, the repository and ref are left out of the input and the metadata. Each text field is scrubbed on its own before the Markdown is built, and an input or output that the scrubber would still change is left out rather than rewritten.

It shares the session with the run's turn traces, and each turn's root span links to `action.main`. In Langfuse, a session shows every run of a conversation in order, each run's lifecycle trace beside its turns. In Tempo, the link leads from a turn to its run.

For an isolated server launched with tracing, cancellation gives OpenCode up to three seconds to exit through stdin and flush the open turn to the relay before the namespace is killed. This is separate from the lifecycle span export and is best-effort; an abrupt runner kill can still lose either trace.

A run that ends early has spans for every phase it reached, then cleanup and report. A cancelled run with `isolate-agent` marks the phase it was in and the root `cancelled`, and sends the spans it reached within its sandbox teardown window; whatever is not delivered by then is lost. Spans for a cancelled isolated run are sent only while the sandbox's signal handler is installed; a cancel after take-back (for example during response delivery) sends none. The export prepares spans between turns of the event loop and, one second after the signal, drops the spans it has not prepared rather than delay the teardown. A cancelled run without `isolate-agent` sends no lifecycle trace and ends as it always did. A runner that is killed outright, including at a job timeout, sends nothing more. If a trace input is invalid, or `NODE_DEBUG` is set, the run is untraced.

### What a trace leaves out

- Title, compaction and other helper requests are retried by OpenCode where a plugin cannot see, so each is one span with its attempt count marked unknown.
- Calls made inside a code-execution tool are not separate spans.
- A subagent that reports back after the turn has been idle for 30 minutes starts a second trace that names the first. Both carry the same root session id.
- Content the plugin could not capture is absent. Content it redacted, shortened or left out is marked on the span.

### Scrubbing

Before a span is sent, the plugin removes values that look like credentials: known token formats, private keys, connection strings, the values of secret-named fields, and the values of its own secret-named environment variables. Large values are shortened after that.

This is best-effort. A secret with no recognisable shape, in a field with an ordinary name, is not found.

### Sizes, and what your collector and backend must allow

The messages of each model request include the whole history sent to the model. A trace therefore grows roughly with the square of the number of model requests in a turn, and a long turn can be tens of megabytes.

- The plugin sends one request at a time. Each holds at most 32 spans and at most 4,000,000 bytes of body, as JSON, uncompressed. Set any request-size limit in front of your collector above that.
- A single value is at most about 512,000 characters. A span too large for one request has its largest content left out and marked.
- A request the collector answers with `429`, `502`, `503` or `504`, or that cannot connect, is retried. A status that is not retried (`401`, `403`, `413` and the like) drops that batch for good. After three failed batches in a row the plugin pauses, then tries one batch, doubling the pause from 30 seconds up to 5 minutes until one is accepted. A batch that failed for a passing reason stays queued, and while the queue is full the oldest spans are dropped. When the run ends during a pause, the plugin tries once more.
- Check your backend's limits before you rely on it. Some backends shorten a large attribute or drop the end of a large trace and still answer `200`. Grafana Tempo's defaults do both: attributes are cut at 2,048 bytes and a trace is cut at 5 MB.

### How the credential is kept

The Action starts a small relay process before the agent (`src/harness/phases/trace-relay-process.ts`). The relay holds the collector URL and credential, listens on a loopback port, and forwards trace batches to that one URL. The agent's server gets the relay port and run identity through a launcher-owned setting (`packages/runtime/src/agent/tracing-launcher.ts`), not through inherited workflow configuration. If the relay disappears before spawn, the launcher falls back to a non-tracing start.

The Action itself also holds the credential, and sends its own trace directly from the main and post steps rather than through the relay.

- With `isolate-agent: true`, the agent cannot read the collector credential.
- Without it, the agent runs as the same user as the Action and can read the credential and every span. The run logs a warning saying so.

In both cases the agent, or anything else on the runner, can post to the relay. It can therefore write misleading spans, and it can use up the run's trace quota so that real spans are dropped. Read a trace as evidence of what the agent's process reported, not as an audit log.

Use a credential that can only write traces, scoped to one project, so a leaked one cannot read anything.

### What the run log shows

Tracing never fails or delays a run's result. The log has these lines, with counts only:

- `Trace relay started`.
- `Trace relay stopped`, with the batches the collector acknowledged, the batches to retry and the batches dropped, and the span totals the plugin reported with its last batch. `countIncomplete` means the server or the relay was killed before the counts were final.
- A warning when the relay could not start or exited early. The run continues untraced.
- `Lifecycle trace export finished`, with the run's span count and the spans in batches the collector did not acknowledge. It is a warning when that count is above zero, and the line adds `unprepared` when a cancelled run dropped spans it had no time to prepare. A string over its size cap is exported as `[omitted]` (or, for free text, as its category) with a reason in `fro_bot.content.omitted`, never cut. `Lifecycle trace export failed` means nothing could be sent.
- A warning when `NODE_DEBUG` is set or the endpoint and credential were refused, saying lifecycle tracing is off.

An acknowledged batch is the collector's HTTP answer. It is not proof that every span in it was stored. The span total the plugin reports is the count when its last batch started, so it leaves out the spans in that last batch.

### Other things to know

- With tracing on, the Fro Bot plugin is listed after your own `opencode-config` plugins, so it sees the prompt after they have changed it. With tracing off the order is unchanged. Because a plugin listed later could still change a request after the recorder snapshotted it, the plugin also checks the order itself whenever tracing is on (`packages/opencode-plugin/src/plugin-order.ts`, #2679). The host's plugin list is empty while plugins are still being set up, so the check runs from a `context` hook on every request instead: it asks the host for the list, fire-and-forget, and logs one `plugin order: …` warning naming the active user plugins (package or local, with a server part) listed after it. Built-in and SDK plugins, and GUI- or TUI-only packages, are not counted. It warns again only when that set changes, and it never reads a config file, touches the hook's event or fails the plugin. This matters mostly for local sessions, where the operator controls the plugin list.
- OpenCode has its own OpenTelemetry exporter, which carries no prompt or tool content. It is separate from this feature and stays off in the Action, which removes `OTEL_*` variables from the agent's environment.
- Whether a credential is available depends on the workflow's trigger and settings. A workflow that handles a fork pull request through `issue_comment` or `pull_request_target` runs in the base repository and can pass `trace-headers`. The Action does not look at fork status: it uses whatever `trace-headers` it is given, and without `isolate-agent` the agent can read any credential supplied. Decide per trigger whether to pass one. With `trace-endpoint` set and `trace-headers` empty, the Action logs a notice and sends spans with no credential, which a collector that needs one will refuse.
- A V2 server activates a global plugin once per location (a directory together with its workspace, if any), and two activations overlap during a reload. Every activation receives the server-wide event stream, so the plugin's recorder keeps only the sessions of its own location: those seen on its own hooks or on events the server stamps with its location (`packages/opencode-plugin/src/tracing/record-observations.ts`, #2590). Execution-lifecycle and usage events arrive unstamped and are attributed by the session they name; a moved session belongs to its destination. Without this filter each location would export a duplicate of every other location's sessions. The activations still build their own pipelines, scrubbers and consent decisions, but share one exporter per compatible collector configuration (endpoint, hashed credential, protocol, resource attributes, service name). The exporter is a reference-counted lease in `transport.ts` and the last release closes it (#2601). Spans are scrubbed before they reach the shared exporter, so redaction stays per activation.
- A span left open at shutdown or closed by the plugin's inactivity sweep is exported with outcome `unknown` rather than a guessed result (#2632). See [[Troubleshooting]] for how that shows on a cancelled isolated run.
- Tracing a local OpenCode session uses a settings file instead of these inputs. See the [plugin README](../../packages/opencode-plugin/README.md).

## Checking that a run delivered

A `schedule` or `workflow_dispatch` run with `response-mode: github` delivers through the agent's own `gh` (`model-gh` delivery). The Action only sees that the agent exited, so a run that delivered nothing can end green. `expect-delivery` opts in to a read-back: after the run, the Action reads each target with its own client and fails the job when a target doesn't verify. With the input empty (the default), nothing changes and the Action makes no extra API calls. With any other delivery (`file-convention`, brokered push or `none`) the input is ignored with one warning, because those deliveries already verify their own post or post nothing.

| Value | What a pass proves |
| --- | --- |
| `comment:<n>` | A comment on issue or PR `n`, written by the run's identity at or after the run's start |
| `update:<n>` | A body edit of issue `n` by the run's identity at or after the run's start (any of the issue's last 20 body edits counts; the creation entry GitHub lists in that history is not an edit), or a comment on `n` that meets the `comment:<n>` rule. A PR never satisfies it, and a title edit proves nothing: it leaves no record in the edit history, and the issue's update time also moves for comments and labels |
| `infer` | Every item in the agent's receipt is a real write by the run's identity at or after the run's start, in this repository |

Under `infer`, the agent is told to write a receipt as its last step: a JSON array of at most 10 URLs, in a run-scoped file under `RUNNER_TEMP` (`src/features/agent/delivery-receipt.ts`). The Action treats it as a claim. It parses each URL into an owner, repository, number and comment id, and queries only the run's own repository with those numbers. It never fetches a receipt URL as written. The agent is told to list each item's plain permalink, with no query string or tracking parameters (a URL with a query string is `wrong-target`), and an item listed twice is read once. Each item is read back by its form:

- A comment URL (`#issuecomment-<id>`, or `#discussion_r<id>` on a PR) verifies when the comment's author is the run's identity, it was created at or after the run's start, and its parent is the issue or PR named in the URL. The path kind counts: a `/pull/<n>` URL needs a comment on a PR, and an `/issues/<n>` URL a comment on an issue.
- A bare issue URL verifies a creation (the creator is the run's identity and it was created after the start) or a body edit. A comment on that issue does not count.
- A bare PR URL verifies a creation only. A PR edited during the run, but created earlier, fails. PR review URLs (`#pullrequestreview-…`) and any other fragment are not accepted in this release, so a PR review can't be proven under `infer`: the agent is told that what the run must prove has to be a comment, a created issue or PR, or an issue-body edit.

`infer` does not judge content. It catches a run that delivered nothing, left its report as assistant text, or stopped before its write. It does not catch a run that wrote the wrong thing and listed it.

A failed check ends the job with exit 1 and one message that names the reason and the kind of target, never a URL or content. The reason also lands on the trace root as `fro_bot.reason`, next to a `delivery.check` event that lists each checked target's kind and result:

- `not-delivered`: the read worked and found no matching write. A missing, empty or malformed receipt is also `not-delivered`, and so is a run that ended on a recoverable agent error (the Action's own error comment doesn't count).
- `wrong-target`: a receipt item isn't an item of this repository (another repository or host, a query string, an unsupported fragment, or text that isn't a URL). The Action makes no API call for a receipt that has one.
- `unverifiable`: the Action couldn't prove the answer either way: the run's identity couldn't be resolved, a read failed (including a `NOT_FOUND` on the repository or on a field under the issue, such as its edit history, or one with no location: only a `NOT_FOUND` located exactly at the issue proves the issue is missing), or the 15 second budget for the identity lookup and all reads ran out.

When more than one reason applies, `wrong-target` outranks `unverifiable`, which outranks `not-delivered`. A run that already failed keeps its own outcome and reason, and the check doesn't run.

When a run passes `comment:<n>`, the `delivery-kind` output reports `comment` even if the Action's own count of the run's posts missed the write. For every other form it is the Action's count of posted comments and reviews, so it can say `none` for a verified `update:<n>` body edit or an `infer` run: treat it as a heuristic and use the job result to judge delivery.

Two limits to know before you adopt it:

- **PAT credentials only.** The run's identity is the GraphQL `viewer` of `github-token`, which is the login that authored the comments and edits. That holds for a personal access token. With an App installation token or `GITHUB_TOKEN`, `viewer` can fail or name a different login, so the check can report `unverifiable` even after a successful write.
- **The time boundary is the run's start, give or take clock skew.** GitHub timestamps have one-second precision, so a write counts when its timestamp is at or after the start second, and a write from the start second counts even if it came just before the run started. A runner clock that is behind GitHub's can admit a write made just before the start, and one that is ahead can reject a write made just after it. Another run using the same login can also satisfy `comment:<n>` or `update:<n>` on the same item while this run is going; use a concurrency group.

## Action Inputs

The action accepts over 20 inputs defined in `action.yaml`, grouped into core, agent, S3, and configuration categories. The most important ones:

- `github-token` and `auth-json` are required — they provide GitHub API access and LLM provider credentials respectively. A run on the free default model needs no provider credentials: pass `{}` for `auth-json`. See [Choosing a model and restricting providers](#choosing-a-model-and-restricting-providers).
- `trusted-head-sha` carries a same-repository pull-request head SHA captured before agent execution (empty when unavailable). It is the trust anchor for the [[Execution Lifecycle|brokered push]] step: the harness diffs the workspace against this SHA and re-checks the live PR head against it immediately before committing, so a moved head aborts the push. Consumers wire it from `github.event.pull_request.head.sha` (or the equivalent event field) in the workflow; it has no effect on flows that are not same-repo PR comments.
- `prompt` provides a custom instruction for the agent. Required for `schedule` and `workflow_dispatch` events.
- `system-prompt-append` adds trusted, static guidance (a persona, repository conventions) to the root agent's system prompt, after the Action's own policy. Subagents do not get it. It has system-prompt authority for the rest of the session, so use workflow text or trusted-ref content only, never event payloads or PR-head files, and no secrets: it is stored in the session and sent to the model provider. The limit is 256 KiB serialized. See [System Policy](Prompt%20Architecture.md#system-policy).
- `output-mode` controls the delivery contract for `schedule` and `workflow_dispatch` runs (`auto`, `working-dir`, `branch-pr`; default `auto`). The compatibility value `auto` deterministically resolves to `working-dir`; use `branch-pr` explicitly when branch/PR delivery is required. The `output-mode` input has no effect on non-manual event types (issue comments, PRs, etc.), which always return `null`. See [Delivery-mode contract for manual workflow triggers](../solutions/workflow-issues/delivery-mode-contract-for-manual-triggers-2026-04-17.md) for the historical design rationale.
- `agent` selects the OpenCode agent. When unset, the host's default agent runs (Systematic's `orchestrator`). Must be a primary agent, not a subagent.
- `review-skip-label` (default `skip-agent-review`) names a PR label that suppresses the automatic review on `pull_request` events when present (case-insensitive). Setting it empty disables the opt-out. The label is a passive suppressor, not a hard block: an authorized `@fro-bot` mention in the PR body still runs on opened/synchronize/reopened/edited actions, and an explicit review request naming the bot both admits the event and beats the label. The suppression is evaluated in the routing phase (see [[Execution Lifecycle]]).
- `isolate-agent` (default `false`) runs the OpenCode server and its tools as a separate local user on GitHub-hosted Linux runners with passwordless `sudo`, from a published `fro-bot/agent@<ref>`; any other runner or install fails the run before setup. See [Withholding is not an OS boundary](#withholding-is-not-an-os-boundary).
- `repo-skills` (default `false`, OpenCode V2 only) loads the repository's `.agents/skills` on trusted runs while project config stays disabled. Trust is an allow list, not the credential disposition: `schedule` and `workflow_dispatch`, or `pull_request`, `issue_comment` and `issues` from an `OWNER`, `MEMBER` or `COLLABORATOR`, with PR-scoped events also requiring the head repository to equal the run's repository (a maintainer commenting on a fork PR is denied, as is anything with missing facts). Every eligible run reads the default branch, fetched fresh from the base repository into a throwaway repository and written to disk as raw stored blobs with `git cat-file --batch` (never `git archive`, which would apply committed `.gitattributes` such as `export-subst` and expand a blob past the budget); the checkout, a dispatched branch and a PR head are never a source, and no ref or config in the checkout is read. The fetched tree is listed from raw `-z` bytes with a strict UTF-8 decode and refused if any path is invalid UTF-8, duplicated (case- and normalization-folded), or both a file and a directory; symlinks are never written to disk (a skill that contains one is rejected by id at admission). It is then checked against a size budget before anything is extracted, one skill (`.agents/skills/<id>/`) at a time: a skill with more than 1000 entries (files, symlinks and directories alike), more than 5 MiB of blobs, or a file more than 6 directories below its own directory is dropped, and so is any skill that would take the running total of the skills already admitted (taken in id order) past 1000 entries or 5 MiB. Each dropped skill gets one warning naming its id and the limit it broke (never a file path), and the other skills still load: one oversized generated skill no longer takes the rest down with it. A submodule or an unsafe path anywhere, a tree listing too large to read (4 MiB), or anything the blob read finds inconsistent still refuses the whole source. Only the blobs of admitted skills are read and written. An admission filter copies only real `<id>/SKILL.md` directories into a run-scoped directory under `RUNNER_TEMP`, publishing each skill by rename only once its copy is complete: symlinks reject the skill, size and file count are bounded, and a skill whose directory name collides with a bundled Systematic skill or an OpenCode built-in is skipped (OpenCode keys skills by directory name; the frontmatter `name` is display text). The copy is named in `skills.paths`, gets the bundled-skills `external_directory` allow and `edit` deny, and is removed when the run ends. See `src/services/setup/repo-skills.ts` and `src/features/agent/repo-skills-trust.ts`.
- `model` sets the LLM model in `provider/model` format. The default is `opencode/big-pickle`, a free model that needs no credentials; supplying `auth-json` does not change it, so set `model` to run on your own provider. See [Choosing a model and restricting providers](#choosing-a-model-and-restricting-providers).
- `credential-events` (default empty) lists the mention events (`issue_comment`, `issues`, `pull_request_review_comment`, `discussion_comment`) on which the model holds `github-token` for requested work (the Action still posts the reply). `schedule` and `workflow_dispatch` always hold it. See [Giving mention events the credential](#giving-mention-events-the-credential).
- `expect-delivery` (default empty, off) makes the Action check that a `model-gh` run delivered what it owed. See [Checking that a run delivered](#checking-that-a-run-delivered).
- `trace-endpoint` / `trace-headers` send an OpenTelemetry trace of the run, with prompt and tool content, to a collector you operate. Off unless `trace-endpoint` is set. See [Tracing a run](#tracing-a-run).
- `timeout` controls the execution timeout (default: 30 minutes, 0 for no limit).
- `s3-backup` / `s3-bucket` / `aws-region` / `s3-endpoint` / `s3-prefix` / `s3-expected-bucket-owner` / `s3-allow-insecure-endpoint` / `s3-sse-encryption` / `s3-sse-kms-key-id` enable and configure the durable S3-compatible object store (see [[Session Persistence]]). Input validation always rejects these metadata targets: `169.254.169.254`, `169.254.170.2`, `100.100.100.200`, `fd00:ec2::254`, their IPv4-mapped and translated forms, and `metadata.google.internal`. It also rejects loopback, private, link-local, unspecified, CGNAT, and documentation addresses unless `s3-allow-insecure-endpoint` is `true`. It enforces HTTPS unless that flag is set. Known limits: hostnames are not DNS-resolved, and NAT64, IPv4-compatible IPv6, the benchmarking range `198.18.0.0/15`, `.internal` and `.local` names, and the bare single-label name `metadata` are not classified.
- `session-retention` controls how many sessions to keep before pruning (default: 50).
- `dedup-window` configures the deduplication window in milliseconds (default: 10 minutes).

## Action Outputs

| Output | Description |
| --- | --- |
| `cache-status` | Cache restore status (`hit`, `miss`, `corrupted`) |
| `cache-save-result` | Cache save outcome (`durable`, `store-only`, `skipped`, `declined-for-safety`, `not-persisted`); set from the main step — the post-action retry reports only to the job summary |
| `invocation-outcome` | The run's final verified outcome (`succeeded`, `incomplete`, `failed`, `skipped`). `incomplete` means a useful result may exist but this invocation could not certify completion, so no dedup marker was written and no success reaction was posted (see [[Execution Lifecycle]]). Main step only |
| `model` | Root session's `provider/model` as of the run's end (the last model it ran); empty when unknown. Delegated subagents may run other models |
| `tokens-input` | Input tokens used by this invocation, including delegated subagents (which may run other models); empty when unknown |
| `tokens-output` | Output tokens used by this invocation, including delegated subagents; reasoning tokens are not counted. Empty when unknown |
| `tokens-cache-read` | Cache-read tokens used by this invocation, including delegated subagents; empty when unknown |
| `tokens-cache-write` | Cache-write tokens used by this invocation, including delegated subagents; empty when unknown |
| `cost-usd` | USD cost of this invocation as a plain decimal, including delegated subagents. Empty when any contributing cost is unknown, never `0` for a missing one; `0` is what OpenCode reported |

The usage outputs cover this invocation only, not the session's earlier runs, and are read after background work settles. A figure is published only when it is complete: tokens and cost are empty when a subagent's usage, the server's list of this invocation's subagent sessions, the continued session's starting point, or an overflow restart's first attempt cannot be read within a 5 s budget, and `cost-usd` is also empty when any cost is unknown (`model` is kept). A failed run publishes what it can read after its work stopped. The run also logs one plain line, `fro-bot usage: model=… tokens-input=… tokens-output=… tokens-cache-read=… tokens-cache-write=… cost-usd=… scope=invocation` (find it with `gh run view --log | grep 'fro-bot usage:'`). Usage that was not read logs no line.

See the full outputs table in the repository [README](../../README.md#outputs).

## Shared Object-Store Settings

The Action maps its `s3-*` inputs into `parseObjectStoreSettings` (`packages/runtime/src/object-store/settings.ts`), the same pure parser the gateway and binding backfill use. Values are trimmed, blank values count as unset, prefixes are normalized, and validation errors name the setting source rather than echoing its value. Enabled stores require a bucket; the Action leaves region optional for SDK resolution, while gateway configuration requires a region and accepts `AWS_REGION` as a fallback to `S3_REGION`.

Expected bucket owners must contain exactly 12 decimal digits. A KMS key is accepted only when effective encryption is `aws:kms`; AWS endpoints default to that mode, while custom endpoints default to `AES256`. An invalid explicit SSE mode is rejected even when the store is disabled. Endpoint and metadata-address restrictions remain those described under Action Inputs and [[Session Persistence]].

The gateway reads environment and `_FILE` settings before calling the parser (`packages/gateway/src/object-store-config.ts`, `secrets.ts`). A blank S3 setting file falls back to the corresponding environment variable; this is specific to S3 settings, not the general secret convention. Credentials are read separately and never enter the shared settings parser.

## Implementation Reference

Symbol-level reference for mechanisms that [ARCHITECTURE.md](../../ARCHITECTURE.md) summarizes under Cross-Cutting Concerns.

### OpenCode Question Tool Disabled (Action)

Nobody can answer an interactive `question` in a CI run, and a pending question has no server-side timeout, so a model that called the tool held the run until the execution deadline (#1756). The Action denies the native `question` action in its effective V2 permissions (`buildPermissionRulesV2`) and cancels any form request that still reaches the CI stream; the gateway retains its human-answerable form flow.

### Workspace UID Isolation (Service vs. Agent)

The workspace container runs two identities. The workspace-agent **service** (`apps/workspace-agent/src/main.ts`) stays root (uid 0) because it hands checkouts to the agent and manages its processes, but `deploy/compose.yaml` drops every capability except `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETUID`, `SETGID`, `KILL`, sets `no-new-privileges`, and disables core dumps. **OpenCode and everything it spawns** run as the unprivileged `opencode` account (`AGENT_UID`/`AGENT_GID` `10001`). `apps/workspace-agent/src/identity.ts` is the single source of truth for the uid/gid, the agent home and XDG tree (`/home/opencode`), the separate `SERVICE_HOME` (`/var/lib/workspace-agent/home`), the root-owned state/staging directory names, and the absolute `OPENCODE_EXECUTABLE_PATH`; `deploy/workspace.Dockerfile` creates the account and directories with the same values, so change both together.

- **OpenCode launch.** The spawn goes through `startOpenCodeV2Server` (`apps/workspace-agent/src/opencode-server-v2.ts`): absolute executable path (never resolved through `PATH`), agent uid/gid, and an environment _constructed_ from an allowlist by `buildOpencodeV2Env` — agent home/XDG/`TMPDIR`, a fixed `PATH`, proxy, CA bundle, locale, and `OPENCODE_*` flags only. `WORKSPACE_*` settings, secret-file paths, tokens, and `GIT_*`/loader overrides cannot reach the child by construction, not by filtering. The service binds its control ports before it accepts a start, so no OpenCode process exists while the agent could race it for them.
- **Clone and handoff.** `executeClone` (`apps/workspace-agent/src/clone.ts`) clones into root-owned staging (`/workspace/repos/.workspace-agent/staging/`, `0700`, on the same volume), resolves and validates HEAD while the tree is still root's, hands every entry to the agent via `handOffToAgent` (`apps/workspace-agent/src/handoff.ts` — `lstat`/`lchown` only, never follows a symlink, never crosses `st_dev`, fails the clone on a hardlink, bounded by deadline and entry cap), then publishes with a single `rename`. Staging is emptied on every failure path. Clone runs under the shared per-repo mutex (`apps/workspace-agent/src/repo-mutex.ts`) and refuses with `journal-in-progress` (409) before touching anything when `apps/workspace-agent/src/journal.ts` reports an outstanding journal for the repo — found or `malformed`, never treated as absent. The only git that runs as root with credentials is the clone itself, in staging; the `repo-exists` check and post-rename race-check run as the agent through `apps/workspace-agent/src/git-safety.ts`.
- **Control-API auth.** `/clone` and `/inspect` on `:9100` require `Authorization: Bearer <WORKSPACE_OPENCODE_TOKEN>` — the same root-only secret the `:9200` OpenCode proxy uses — so the agent uid cannot call the control API over loopback. `createApp` (`apps/workspace-agent/src/server.ts`) takes a required `auth` discriminated union with no default; the check runs before body parsing, compares constant-time (length-guarded `timingSafeEqual`), and returns a fixed 401. The gateway sends the bearer from `createWorkspaceClient` (`packages/gateway/src/workspace-api/client.ts`); roll the gateway and workspace images together, since a token mismatch rejects every clone.
- **Checkout-update primitives.** Credentialed fetches run only against a root-owned bare mirror under the state directory's `fetch/` store (`FETCH_STORE_DIR_NAME` in `apps/workspace-agent/src/identity.ts`); objects cross into the agent-owned checkout only as a `pack-objects --stdout | index-pack --stdin --strict` stream (`runPackStream`, `apps/workspace-agent/src/git-stream.ts`), never by local fetch or alternates. Admission checks against an existing checkout — config inventory, layout, temp-index cleanliness, path-obstruction preflight — live in `apps/workspace-agent/src/checkout-profile.ts` and run as the agent through the network/local-update git profiles in `apps/workspace-agent/src/git-safety.ts`. The egress proxy and CA bundle `/update`'s network half needs are read once at startup (`readUpdateNetworkConfig`, `apps/workspace-agent/src/config.ts`), never re-read per call. Adversarial real-git fixtures live in `apps/workspace-agent/src/update-fixtures/`.
- **Per-repo mutex and maintenance hold.** `apps/workspace-agent/src/repo-mutex.ts` serializes every mutating operation on a repository — clone, update, recovery, backup delete — through one in-process `withRepoLock`; different repositories never contend. When a subprocess's termination cannot be confirmed within its reap-grace window (SIGKILL sent, exit never observed), `markRepoHeld` sets a sticky, in-process maintenance hold on that repository: every later mutating call refuses with `maintenance-hold` rather than risk two operations touching the same on-disk state. The hold clears ONLY on a workspace restart — never a timer, never a later successful operation — because the workspace is always exactly one container (a documented precondition of the #1661 migration, enforced by `deploy/validate-stack.sh`'s `workspace.deploy.replicas` check) and a restart is the only event that can actually guarantee a leaked subprocess is gone.
- **Journals and startup reconciliation.** Every in-flight update or recovery mutation is journaled root-owned under the state directory's `journals/` store (`JOURNAL_DIR_NAME`, `apps/workspace-agent/src/journal.ts`), one file per repository, written temp-file-and-rename — never inside `.git/`, where the agent could forge one. A read that finds a file but cannot parse it reports `malformed`, never `absent`. `main.ts` reconciles every outstanding journal on service start (bounded by `JOURNAL_RECONCILE_TIMEOUT_MS`), and `/update`/`/recover` reconcile again at the top of each operation before anything else: an update journal stuck at `applying` marks the checkout needs-recovery; a recovery journal is resolved forward from wherever it stopped, never by deleting the quarantined original or cloning into the empty path.
- **Recovery and backups.** `POST /recover/preview` (`previewRecovery`) is stateless — no server-side operation id — and returns a `fingerprint` digesting HEAD SHA, dirty counts, and checkout size/entry count; `POST /recover` (`executeRecovery`) recomputes the fingerprint under the repo lock and refuses with `checkout-changed` if it differs. A confirmed recovery preserves the WHOLE existing checkout by `rename` into a root-owned quarantine envelope `<quarantine>/<owner>__<repo>/<id>/{checkout/, metadata.json}` (`QUARANTINE_DIR_NAME`, `apps/workspace-agent/src/backups.ts`) — never stash, commit, or discard — then installs a fresh checkout built entirely as root in root-owned staging (`git init`, pack import, `read-tree --reset -u`, `update-ref`, canonical origin config) before handoff and rename; `read-tree --reset` never runs against an agent-owned checkout. Retention is capped at 5 generations and 10 GiB per repository (`RETENTION_MAX_GENERATIONS`/`RETENTION_MAX_BYTES`, `apps/workspace-agent/src/recover.ts`) with no automatic eviction — at the cap, recovery refuses before moving anything. `GET`/`DELETE /backups/:owner/:repo[/:id]` (`listBackups`/`deleteBackup`, `apps/workspace-agent/src/backups.ts`) list and remove one generation at a time; there is no export and no bulk delete.
- **Agent-uid size walker.** `runAgentWalk` (`apps/workspace-agent/src/agent-walk.ts`) measures a checkout or quarantine generation's size and entry count as the agent uid via a spawned child; when that plain walk is incomplete or fails, `measureSealedTree`/`measureSealedTreeFromFd` fall back to measuring the same sealed tree through a root-opened file descriptor, so the service never has to traverse an agent-owned directory by path.
- **Private-repo auth.** The installation token reaches git only through a `GIT_ASKPASS` helper that exact-matches git's literal `https://github.com` prompts and exits non-zero otherwise, with global/system git config sealed and `GIT_ALLOW_PROTOCOL=https`.
- **Directory ownership.** `/workspace/repos` and each owner directory stay root-owned, so the agent can edit a checkout but cannot replace where it lives. Secrets and the raw mitmproxy CA mount under the root-only `/run/workspace-agent/` tmpfs; only the installed public trust bundle is readable by both identities.
- **Entrypoint.** `deploy/workspace-entrypoint.sh` creates protected state (`deploy/scripts/ensure-protected-dir.mjs`), migrates legacy root-owned checkouts through a bounded, symlink/hardlink-safe filesystem handoff (`deploy/scripts/migrate-repo-ownership.mjs`), and feeds merged configuration over stdin to a process already running as the agent (`deploy/scripts/provision-agent-config.mjs`). It writes no `auth.json` and removes a stale one; credentials arrive as per-spawn key files. Root never writes config into an agent-owned directory, where a planted symlink could redirect a privileged write.
- **Verification.** Kernel permission boundaries cannot be proven by unit tests: `deploy/tests/isolation-harness.sh` starts the image exactly as compose does and pairs each attempted violation as the agent (reading service home/secrets/env/memory, replacing a checkout parent, taking a control port) with the same operation succeeding as root. `deploy/validate-stack.sh` requires the service identity, the exact capability set, `no-new-privileges`, and the protected mount locations; `deploy/egress-smoke.sh` and the CI image smoke run with production's user, capabilities, and mount layout. CI also builds the `workspace-test` target of `deploy/workspace.Dockerfile` and runs the workspace-agent suite inside it, so the git fixtures exercise the image's own Alpine git.

### Systematic Plugin Install (Setup-Time, Not Server-Boot)

`installPluginsV2` (`src/services/setup/plugin-install-v2.ts`) installs `@fro.bot/systematic` and `@fro.bot/opencode-plugin` at exact versions during setup, before the server starts and before the tools cache is saved, each under its own time bound. This keeps the install out of the server's boot path and into the on-disk cache directory the server reads.

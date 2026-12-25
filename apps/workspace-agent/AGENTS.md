# Workspace Agent — Agent Notes

Small Hono HTTP service that runs **inside** the workspace container. The gateway daemon calls it from outside via the internal compose network (`sandbox-net`).

## Purpose

Exposes `POST /clone` (clones a GitHub repo into `/workspace/repos/{owner}/{repo}`), `POST /inspect` (read-only observation of an existing checkout), `POST /update` (network-free admission, then a bare-repo fetch, a pack-stream import, and a journaled fast-forward of an existing checkout), `POST /recover/preview` and `POST /recover` (preserve-and-replace recovery into a quarantine backup), and `GET`/`DELETE /backups/:owner/:repo[/:id]` (list/delete quarantine generations). The gateway sends `{owner, repo, token}` to `/clone` and `/update` — the agent derives the path internally and never accepts a caller-provided path.

## Security invariants

1. **Token never in argv.** Git is invoked via `execFile` with the IAT injected through a `GIT_ASKPASS` temp script. The token never appears in the process argument list.
2. **No shell interpolation.** `execFile` only — never `exec()` or `spawn(shell, ...)`.
3. **Git trace suppression.** `GIT_TRACE=0`, `GIT_CURL_VERBOSE=0`, `GIT_TRACE_PACKET=0`, `GIT_TRACE_PERFORMANCE=0` in every subprocess env.
4. **Stderr scrubbing.** `x-access-token:[^@]+@` is redacted before any error is returned or logged.
5. **Path confinement.** Owner and repo are validated against `[A-Za-z0-9._-]+`. After clone, `fs.realpath` confirms the path is within `/workspace/repos/`.
6. **Credential helper disabled.** `-c credential.helper=` prevents any operator-side git credential helper from caching the IAT.
7. **Token never logged.** No log line, error response, or test snapshot may contain the IAT.
8. **Askpass helper is executable, on purpose.** Mode `0700` is set with an explicit `chmod` after write (not just the `open()` mode, which the process umask can mask back down) — git executes this file to answer credential prompts.
9. **Askpass helper answers only `https://github.com`.** The script exact-matches git's literal prompt text (`Username for 'https://github.com': ` / `Password for 'https://x-access-token@github.com': `, no glob) and `exit 1`s for anything else, so a same-request HTTP redirect to another host cannot get the IAT.
10. **Global/system git config is sealed, HTTPS-only.** `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_ALLOW_PROTOCOL=https` on the clone (and post-clone local) subprocess env block a config-planted `url.<x>.insteadOf` redirect — a fresh clone has no repo-local config yet, so global/system are the only places one could come from.
11. **Fresh clones stage before they publish.** A clone is written under the root-owned staging directory (`/workspace/repos/.workspace-agent/staging/`, created by the entrypoint; `clone.ts` creates `staging/` itself if missing, `0700`) — never beside the destination, and never under the agent-traversable owner directory. HEAD is resolved and validated there, **before** handoff, so the service never runs git in an agent-owned tree for a fresh clone. Publishing is a single `rename` into `/workspace/repos/{owner}/{repo}` (see `identity.ts` for the exact path constants).
12. **Ownership handoff is filesystem calls only.** `handoff.ts` walks the staged tree with `lstat`/`lchown` — never `stat`, never `chown`, never git. It never follows a symlink (the link itself is `lchown`'d, its target never touched), never crosses a filesystem boundary (`st_dev` comparison), and fails the clone outright on a hardlinked file (`nlink > 1` has no legitimate reason to exist in a fresh HTTPS clone) rather than guessing. The walk is bounded by both a deadline and an entry cap.
13. **Existing-checkout git runs as the agent, not the service.** Once a checkout is agent-owned, any git invocation against it (`repo-exists` idempotency check, post-rename race-check) runs as `AGENT_UID`/`AGENT_GID` with the same neutralized, credential-free invocation shape `/inspect` uses (`git-safety.ts`: sealed config, exact `safe.directory`, no credentials) — never as the root-owned service. The only git that ever runs as root with credentials is the clone itself, in root-owned staging.
14. **Every control route requires the gateway's bearer, except `/healthz` and `/readyz`.** `/clone`, `/inspect`, `/update`, `/recover/preview`, `/recover`, and `/backups/*` require `Authorization: Bearer <WORKSPACE_OPENCODE_TOKEN>` — the same root-only secret already used for the 9200 OpenCode proxy (`opencode-proxy.ts`), read once at startup and threaded into `createApp()` via the required `ServerDeps.auth` field (`server.ts`). `auth` is a discriminated union with no default: production must always pass `{kind: 'bearer', token}`; the `{kind: 'disabled-for-tests'}` variant exists solely so tests can opt out explicitly, and can never be reached by omission. The check runs before any body parsing, JSON parsing, or route logic; a missing, wrong-scheme, or wrong token gets a fixed 401 before anything else happens. Comparison is constant-time (`timingSafeEqual`, length-guarded first). Without this, uid 10001 (the unprivileged OpenCode agent, reachable over loopback on `:9100`) could call any of these routes itself.
15. **One per-repo mutex, shared by every mutating route.** `repo-mutex.ts`'s `withRepoLock` serializes clone, update, recover, and backup delete against each other for the same `owner/repo`; different repositories never contend. Callers queue FIFO; a rejected operation still releases in `finally`.
16. **A sticky maintenance hold clears only on restart.** When a subprocess's termination cannot be confirmed within its reap-grace window (SIGKILL sent, exit never observed), `markRepoHeld` (`repo-mutex.ts`) puts that repository on hold: every later mutating call refuses with `maintenance-hold`. Nothing but a workspace process restart clears it — not a timer, not a later successful operation — because a leaked subprocess's continued existence can only be ruled out by the container actually restarting.
17. **Every update/recovery mutation is journaled before it mutates, root-owned, outside `.git/`.** `journal.ts` writes one file per repository under the state directory's `journals/` store, temp-file-and-rename. A read that finds a file it cannot parse reports `malformed`, never `absent` — callers must refuse to proceed rather than act as though nothing was in flight. `main.ts` reconciles every outstanding journal at service start; `/update` and `/recover` reconcile again at the top of each call, before anything else.
18. **Git against an EXISTING checkout never runs as the root service, only as the agent uid.** The only git that ever runs as root with credentials is a fresh clone (in root-owned staging) or a fetch into the protected bare mirror; every git invocation against an agent-owned checkout — admission, fast-forward, the `/inspect` status call — runs as `AGENT_UID`/`AGENT_GID` through the sealed profiles in `git-safety.ts`.
19. **A checkout or quarantine generation's size is measured without the service walking an agent-owned path directly.** `agent-walk.ts`'s `runAgentWalk` spawns the walk as the agent uid; when that is incomplete or fails, `measureSealedTree`/`measureSealedTreeFromFd` fall back to measuring the same tree through a root-opened file descriptor instead of a path lookup the agent could have manipulated between the open and the read.

## Port

**9100** — internal only. No `ports:` mapping in compose. Gateway reaches it as `http://workspace:9100`.

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | /healthz | none | Liveness probe — returns `{ok: true}` |
| GET | /readyz | none | Readiness probe — 200 when a start can be accepted and the proxy is listening; echoes `opencodeVersion` (the gateway admits a run only when it is a V2 version) |
| POST | /clone | bearer | Clone a GitHub repo into the workspace |
| POST | /inspect | bearer | Read-only observation of an existing checkout |
| POST | /update | bearer | Admission, bare-repo fetch, pack-stream import, journaled fast-forward of an existing checkout |
| POST | /recover/preview | bearer | Stateless preview of what `/recover` would see (fingerprint, no mutation) |
| POST | /recover | bearer | Quarantine the existing checkout (if any) and install a fresh one at the remote's default-branch tip |
| GET | /backups/:owner/:repo | bearer | List quarantine generations for a repository |
| DELETE | /backups/:owner/:repo/:id | bearer | Delete one quarantine generation |
| POST | /opencode/start | bearer | Start the OpenCode server of one run on one repository; answers when it is ready |
| POST | /opencode/stop | bearer | Stop a run's server; answers once its process has exited |

Every route except `/healthz` and `/readyz` requires `Authorization: Bearer <WORKSPACE_OPENCODE_TOKEN>` — see security invariant 14 above. A missing, wrong-scheme, or wrong token returns `401 {"ok": false, "error": "unauthorized"}` before the route's own validation runs.

### POST /opencode/start, POST /opencode/stop

No OpenCode process exists until a start, and none is left after its stop. `main.ts` starts nothing at boot.

- **Start** takes `{owner, repo, runId}` (`runId` matches `^[\w-]{1,128}$`). `{"ok": true}` (200) means the server passed the plugin, permission and credential gates and the proxy forwards the run. Failures are `{"ok": false, "error": …}`: `repository-busy` (409, with the holding `runId`), `run-mismatch` (409, the run id names another repository), `stopped` (409, a stop arrived, before this start or during it), `no-checkout` (404), `server-exited` (502), `not-ready` / `shutting-down` (503), and 500 for `server-start-failed` (with `reason`, the start error kind), `prepare-failed`, `permission-gate`, `credential-missing`, `model-config-invalid` and `exit-unconfirmed`. A caller that gives up does not cancel the start: it sends a stop. A stop is final for its run id, known or not: the service remembers the last 1,000 stopped ids (in memory) and answers a later start for one with `stopped`, so a delayed or repeated start never makes a server nobody owns. An `exit-unconfirmed` run still answers with that. While the service is closing, every stop answer carries `shuttingDown: true`, and a start it refuses or cuts short answers `shutting-down`: the container is ending, and the gateway treats that as no server left.
- **Stop** takes `{runId}`. It interrupts the active sessions, closes the server and answers only after the process has exited: `{"ok": true, "server": "stopped" | "exited" | "none"}`. `exit-unconfirmed` (500) means the process may still be alive and the repository stays held: until that process exits for a server that had started, until the container restarts for one that failed its start.
- Both are safe to repeat: a second start of the same run joins the first, and stopping an unknown run succeeds.
- A repository has one server at a time. A server that dies is not restarted: the proxy answers `server-exited` for its run, a repeated start of that run answers the same, and a start for a new run replaces it.

### POST /clone

Request body:
```json
{"owner": "fro-bot", "repo": "agent", "token": "ghs_..."}
```

Success (200):
```json
{"ok": true, "path": "/workspace/repos/fro-bot/agent", "commit": "<HEAD SHA>"}
```

Conflict (409) — repo already cloned:
```json
{"ok": false, "error": "repo-exists"}
```

Validation error (400):
```json
{"ok": false, "error": "invalid-owner" | "invalid-repo" | "invalid-token-shape" | "malformed-body"}
```

Server error (500):
```json
{"ok": false, "error": "clone-failed" | "git-not-available" | "enospc", "code": "ENOSPC"}
```

### POST /inspect

Read-only observation of an existing checkout (branch, SHA, dirty state, in-progress operation). Never clones, fetches, or mutates. Request body:
```json
{"owner": "fro-bot", "repo": "agent"}
```

Success (200):
```json
{"ok": true, "observation": {"head": {...}, "worktree": {...}, "operationInProgress": "none", "observedAt": "..."}}
```

Error (400/404/409/500/504):
```json
{"ok": false, "error": "invalid-owner" | "invalid-repo" | "malformed-body" | "body-too-large" | "no-checkout" | "checkout-substituted" | "inspection-failed" | "inspection-timeout"}
```

### POST /update

Brings an existing, eligible checkout up to date with its remote default branch, or refuses/fails with a precise reason. Request body mirrors `/clone` (`owner`, `repo`, `token` — the network half needs the same credential). Returns the bare `UpdateResult` discriminated union directly (kind `ready` ​/ `no-checkout` / `refused` / `failed`), never a `{response, statusCode}` wrapper. A `ready` result carries checked remote evidence (branch, SHA, time observed); a `refused` reason of `maintenance-hold` means a prior operation's subprocess termination could not be confirmed — see invariant 16. Never scrubs credential patterns from the response: no `UpdateResult` variant can carry one.

### POST /recover/preview

Read-only, stateless preview of what `/recover` would see. Request body mirrors `/inspect` (`owner`, `repo` — no token; never touches the network). Returns a `PreviewRecoveryResult` carrying a `fingerprint` (a digest of HEAD SHA, dirty counts, and checkout size/entry count) that the caller must echo back to `/recover`.

### POST /recover

Confirms a previously previewed recovery: quarantines the existing checkout (if any) by `rename`, then installs a fresh default-branch checkout built entirely as root before handoff. Request body mirrors `/update` plus `fingerprint` from the preview; `/recover` recomputes the fingerprint under the repo mutex and refuses with `checkout-changed` if it differs from what the caller saw. Returns the bare `ExecuteRecoveryResult` union.

- **`runId` (optional):** the gateway run that triggered the recovery. It must match `^[\w-]{1,128}$` (the format of the gateway's run ids); anything else gets a fixed 400 `invalid-run-id` and nothing moves. It is recorded in the backup's `metadata.json`, and `GET /backups` reports it. Metadata without it, from a manual recovery or an older backup, still parses and counts toward the quota.
- **Client abort:** the request signal is honoured until the `quarantining` journal is written. It is checked at entry, after the quota and disk preflight, through the fetch (it also kills the in-flight git), after the staging build, and after the ownership handoff. An abort at any of those points rolls back like a confirmed pre-quarantine failure: staging is removed, a superseded update journal is restored, the original checkout is untouched, no backup exists, and the result is `failed` / `build-failed`. If the rollback itself cannot be confirmed (the staging removal or the journal rewrite throws), the result is `failed` / `rollback-failed` instead: a `building` journal stays, the original checkout is still untouched, the next `/update` refuses `needs-recovery` and a preview refuses `journal-in-progress` until the workspace restarts and reconciles it. A confirmed `build-failed` leaves nothing behind. After that point the recovery runs to completion and ignores the abort.

### GET /backups/:owner/:repo, DELETE /backups/:owner/:repo/:id

List or delete quarantine generations for a repository. `owner`/`repo` are path params, validated with the same sanitizers every other route uses; `:id` is validated as a simple path segment (no `..`, no path separator, not empty) before `deleteBackup` runs its own internal check — neither layer alone is trusted. No export and no bulk delete.

## Logging

One process logger (built in `main.ts`, writing to container stderr) is shared by startup reconciliation, the OpenCode run holder, the 9200 proxy and, through `ServerDeps.logger`, the control routes. It is handed to `executeUpdate`, so `update.ts`'s own log lines emit instead of defaulting to a silent no-op.

- **`workspace-agent: update refused`** / **`workspace-agent: update failed`** (warning, `server.ts`): one line per refused or failed `/update`, with `owner`, `repo`, the closed `reason` and `durationMs`; `dirty` adds `changedPathCount`, `failed` adds `mutationStarted` and `permanent`. `ready` and `no-checkout` are silent.
- **`opencode-proxy-v2: request not forwarded`** (warning, `opencode-proxy-v2.ts`): a request with the right bearer that no server got. Fields: `method` and `reason`, the value of `x-fro-bot-proxy-error`.
- **`opencode-proxy-v2: session interrupt forwarded`** (info, `opencode-proxy-v2.ts`): a proxied `POST /api/session/:id/interrupt` is the workspace-side trace of an operator cancel. Fields: `sessionId`, the `status` the caller saw (including a 502/504 the proxy produced), `durationMs`. Logged after the bearer check, when the response closes.

Never log names or contents that come from the agent-writable checkout (changed paths, config keys, submodule or branch names), request bodies, headers, the query string (it carries the workspace directory), or any token. Counts and closed reasons only.

**OpenCode proxy teardown** (`opencode-proxy-v2.ts`): the proxy closes a proxied response in both directions. When the upstream response errors or closes without completing, the downstream response is destroyed, for SSE and non-SSE alike, so a caller never waits on a body that cannot finish; a response that completed is untouched. When an SSE client disconnects before its response finished, the upstream request is destroyed, so the `/event` connection to OpenCode does not outlive its reader. A non-SSE client disconnect does not destroy the upstream request: that response runs to its own end or to the inactivity timeout. Neither path logs anything of its own.

## Package layout

```
src/
├── main.ts             Entry point — starts server, installs SIGTERM handler, reconciles journals at startup
├── server.ts           Hono app factory (exported for tests)
├── server.test.ts      Server-level integration tests
├── clone.ts            Core clone logic (execFile, GIT_ASKPASS, path confinement)
├── clone.test.ts       Clone handler unit tests (mocked execFile)
├── update.ts           /update: admission, remote observation, bare-repo fetch, pack-stream import, journaled fast-forward
├── recover.ts          /recover/preview and /recover: fingerprint preview, quarantine-and-replace mutation
├── backups.ts          /backups list/delete; the quarantine-generation metadata schema (including the optional run id)
├── opencode-generation.ts  Reads WORKSPACE_IMAGE_OPENCODE_VERSION (exported by the entrypoint); unset, V1 or malformed is fatal
├── opencode-server-v2.ts   V2 servers, one per run: start/stop, allowlisted env, per-run database directory, plugin + permission + credential gates
├── opencode-credentials-v2.ts  V2 provider key files (one per provider per start, referenced as {file:}) and the credential-missing gate
├── opencode-proxy-v2.ts    V2 proxy: gateway bearer and run id in, that run's server and Basic credential out, repository directory only
├── checkout-profile.ts Config inventory, layout, and temp-index cleanliness admission checks shared by update/recover
├── git-safety.ts       Sealed, credential-free git invocation profiles for git against an EXISTING checkout
├── git-stream.ts       pack-objects | index-pack streaming primitive (runPackStream)
├── repo-mutex.ts       Per-repo operation mutex (withRepoLock) and the sticky maintenance hold (markRepoHeld)
├── journal.ts          Root-owned update/recovery journal store, temp-file-and-rename
├── agent-walk.ts       Agent-uid and sealed-fd checkout size/entry-count walkers
├── identity.ts         uid/gid, home/XDG, and state-directory-name constants
├── config.ts           Secret-file reads; egress-proxy and CA-bundle config for /update, read once at startup
├── sanitize.ts         Input validation (sanitizeOwner, sanitizeRepo, validateTokenShape)
├── sanitize.test.ts Sanitization unit tests
└── types.ts        Request/response types (shared contract with gateway workspace-api)
```

## OpenCode V2

`deploy/workspace.Dockerfile` records the OpenCode version that chose the binary (`/usr/local/share/fro-bot/opencode-version`) and refuses to build with anything but the V2 pin; `deploy/workspace-entrypoint.sh` exports it as `WORKSPACE_IMAGE_OPENCODE_VERSION`. `main.ts` reads it through `readImageOpencodeVersion`: an unset value, a V1 version or a value that is not a version exits 1 before any bind. The same value is reported as `opencodeVersion` on `/healthz` and `/readyz`, and the gateway admits a run only when it is a V2 version. The image pin is the only source; there is no operator setting.

- **Spawn** goes through `startOpenCodeV2Server` (`@fro-bot/runtime/workspace-v2`): `serve --stdio` with a held stdin, a free loopback port, a per-spawn Basic password, readiness on `/api/agent`, and the plugin gate (Systematic `systematic` and `fro-bot.opencode-plugin` must be `active`). The child runs as uid/gid 10001 with an environment built from an allowlist, in the run's checkout: a request that names no location lands there.
- **Plugins are installed at image build time** by `deploy/scripts/install-opencode-v2-plugins.sh` (bounded, as uid 10001) and listed in the config content passed at spawn. Nothing installs at boot.
- **Idle locations are released after 10 minutes:** the config content sets `experimental.location_idle_timeout: "10 minutes"` (`WORKSPACE_LOCATION_IDLE_TIMEOUT_V2`; upstream default is 60). The config content loads after the baked `opencode.json` (which holds the `WORKSPACE_OPENCODE_CONFIG` overlay), so the managed value wins over an overlay value; other `experimental` keys in the overlay survive.
- **Every run gets a fresh database** in its own directory (`prepareRunDatabase`, under the root-owned `/var/lib/workspace-agent/opencode-v2-db`), removed with its server; what a killed service left is removed at boot. The directory is agent-writable, so the root service removes it entry by entry and never walks it. Runs share uid 10001, so the directories keep runs' data apart in normal operation but are **not a security boundary between concurrent runs**: a shell in one run can read another run's server password and database path from `/proc/<pid>/environ` and call that server on loopback.
- **Boot** clears those leftovers, builds the config and parses the credential blob. `/readyz` is 200 once that is done; a broken config or blob leaves it `degraded` and every start refused `not-ready`.
- **The proxy** takes a request's run from `x-fro-bot-run-id` (stripped before forwarding) and asks the run holder for that server's address and credential on every request, so nothing is sent for a run that is not ready: `run-id-required` (400), `run-not-found` (410), `server-starting` (503), `server-exited` (502). The run may name only its own checkout, in `x-opencode-directory`, the `directory` and `location[directory]` queries and a session create body (`directory-not-allowed`, 400). An upstream 401 is reported as a 502 with `x-fro-bot-proxy-error: upstream-auth`.
- **Stop and shutdown** list the sessions still active, interrupt them (reason `user`), close stdin and confirm the exit. Container shutdown does that for every server at once, inside the 25s drain, before the proxy closes.
- **Permission gate:** after the plugin gate the service checks the effective rules from `/api/agent` (`ask` or `deny` outside the checkout, `session_move`, `worktree_create`, `session_create` and `session_prompt` denied). A server that fails is stopped and the start refused.
- **Bundled skills directory (#2009):** a skill reads its own `references/` and runs its `scripts/` from the Systematic package the image baked, outside the checkout, so every read would raise a Discord approval. `createOpencodeRunsV2` resolves the exact `skills/` directory at boot (`resolveSystematicSkillsDirsV2`, `@fro-bot/runtime/workspace-v2`: `$XDG_CACHE_HOME/opencode/npm/@fro.bot/systematic@<DEFAULT_SYSTEMATIC_VERSION>/<generation>/node_modules/@fro.bot/systematic/skills`; the generation is a timestamp read from disk, the version is the pinned constant and must equal the Dockerfile `SYSTEMATIC_VERSION` arg that chose what the build installed) and allows only that directory, an authorized exception of the permission gate. The `edit` tools are denied there; every other outside path still asks. Not found: warn, the ask stays. Writability: the cache is installed as uid 10001 and the container root filesystem is writable, so the agent **can** write it (a shell command can; the edit tools are denied) and the change lasts until the container is recreated.
- **Credential gate (#1992):** V2 imports `auth.json` only through a migration that a fresh database skips, so the service supplies the keys itself, never through the database. It reads the root-only blob (`WORKSPACE_OPENCODE_AUTH_FILE`, default `/run/workspace-agent/secrets/workspace_opencode_auth`), and for each start writes each `{type:"api",key}` entry to its own file under `/var/lib/workspace-agent/opencode-v2-keys` (0400, agent uid, root-owned directories), referenced as `provider.<id>.options.apiKey: "{file:…}"` in the config content; the files are removed when that server is gone. A blob key replaces a provider-level `apiKey` in the operator's overlay. After the permission gate it checks the provider of the effective model (the effective model is the `model` in the merged `opencode.json` the spawn loads, read fresh for every spawn, so it covers a model that came only from the `WORKSPACE_OPENCODE_CONFIG` overlay; read with `O_NOFOLLOW` and a size cap because the file is agent-writable). A provider whose merged config carries a non-empty inline `options.`/`settings.` `apiKey`, `authToken` or `accessToken`, literal or a `{file:...}`/`{env:...}` reference with a non-empty target (an empty string, `{file:}` and `{env:}` do not count), counts as authenticated, as does one with a key file; only presence is read, and root never resolves the referenced path or variable, because both are agent-controlled. Residual: a reference that resolves to nothing at load time (unreadable file, unset variable) passes the gate and fails at the first model call with a 401, as before the gate existed and requires a `credential` (or `env`) connection (`credential-missing` otherwise: the start is refused). With no model in that file it checks the providers in the blob, and with neither (clone-only) it checks nothing. The key never reaches argv, env, config content, logs, errors or `/readyz`; a non-`api` entry or an unparseable blob is a loud error naming the provider id only. The bearer proxy is an allowlist: it forwards only `V2_GATEWAY_ROUTES` (`packages/runtime/src/agent/gateway-routes-v2.ts`, pinned to `createRemoteOpenCodeV2Client` by `gateway-routes-v2.test.ts`, so a new client route fails CI until it is listed) for a canonical origin-form target (no absolute-form, `;`, `\`, `.`/`..`/empty segments, `%`-encoded `/ \ . ; %`, control bytes or `#`), and answers everything else 404 with no upstream call, because `credential.list` returns stored keys in the clear; provisioning goes straight to loopback and never through the proxy. `OPENCODE_DISABLE_MODELS_FETCH=1` is set in `buildOpencodeV2Env` (the egress allowlist blocks `models.opencode.ai`; the bundled snapshot is the floor).

## Build

```bash
bun run --filter @fro-bot/workspace-agent build
bun run --filter @fro-bot/workspace-agent test
bun run --filter @fro-bot/workspace-agent lint
bun run --filter @fro-bot/workspace-agent check-types
```

## Deployment

`deploy/workspace.Dockerfile` builds this package and bakes the OpenCode CLI (musl build) plus a base config. The image builds the version in `packages/runtime/src/shared/opencode-v2-pin.json`; the optional `OPENCODE_VERSION` build-arg defaults to it, and any other value fails in the first stage before anything downloads. It runs the stock binary verified against that pin, installs `@fro.bot/systematic` and `@fro.bot/opencode-plugin` at build time, and its base config is `{"update":"disable"}` with no plugin entry (the service passes the plugins as config content at each spawn; see [deploy/README.md](../../deploy/README.md#opencode-v2)). The entrypoint exports `WORKSPACE_IMAGE_OPENCODE_VERSION` from the version the gate recorded and hands it to `main.ts`. No model or provider is baked — those are deploy-time config. The container launches via `deploy/workspace-entrypoint.sh`, which (1) installs the mitmproxy CA into the **system** trust store (`update-ca-certificates`) — `git` and the `opencode` binary read the system CA bundle, so this is required for egress through the proxy; (2) validates the optional `workspace-opencode-auth` secret (API-key blob) and removes any stale `auth.json` under the agent home — nothing is written there; the service reads the root-only secret and writes each start's key files, so the key never reaches env or the clone subprocess; and (3) overlays `WORKSPACE_OPENCODE_MODEL` (the `provider/model` string) and `WORKSPACE_OPENCODE_CONFIG` (a JSON `provider` block, e.g. a cliproxyapi `baseURL`) onto the base `opencode.json`, mirroring the action's `model` + `opencode-config` inputs (the base lists no plugin entries). Auth and config are fail-soft when absent (clone-only boot) and fail fast when malformed. The service (`main.ts`) then runs the control API (9100) and the bearer proxy (9200); loopback OpenCode servers run only for active runs.

**Package managers for agent tasks:** Bun (`bun`, `bunx`) and npm 12 (`npm`, `npx`). The base's npm 11, yarn and corepack are removed (#2117). See [deploy/README.md](../../deploy/README.md#package-managers-in-the-images).

Steps (2) and (3) are implemented by two checked-in Node ESM helpers in `deploy/scripts/` — `validate-auth.mjs` (`validateAuth`) and `merge-config.mjs` (`mergeConfig`) — which the entrypoint invokes (`node "$SCRIPTS_DIR/<script>.mjs"`); the Dockerfile copies them to `/usr/local/lib/workspace-scripts/`. They are plain ESM (no build step) with `node --test` coverage colocated as `*.test.mjs`, run in CI before the image build. `merge-config.mjs` writes the merged config atomically (temp file + `renameSync`) and rejects a `WORKSPACE_OPENCODE_MODEL` that is not in `provider/model` form. The config merge is an **intentionally narrow provider overlay** (shallow-merge + force `autoupdate:false` + strings-only `plugin` union/dedup) — it deliberately does **not** replicate the action's `buildCIConfig` normalization (legacy `plugins` stripping, permission scoping), which the workspace never needs.

## Conventions

- ESM-only: `.js` extensions required in all relative imports
- Functions only: no ES6 classes
- All interface properties `readonly`
- Strict booleans: `=== true` / `=== false`, no implicit falsy checks
- No `as any`, no `@ts-ignore`, no `@ts-expect-error`
- Vitest for tests: colocated `.test.ts` files, BDD comments (`// #given`, `// #when`, `// #then`)
- No `console.log` in library code — `main.ts` is the only file that logs to stdout

## Idempotency

If `/workspace/repos/{owner}/{repo}` already exists, `POST /clone` returns **409 repo-exists**; the gateway orchestration layer decides whether to surface this as an error or treat it as a no-op. Automatic re-sync now exists as `POST /update` (admission-gated fast-forward, not an unconditional `git fetch + reset`) — the gateway calls it before every run, retrying through `ensureClone`/`POST /clone` only when `/update` reports `no-checkout`.

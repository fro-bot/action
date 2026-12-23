---
type: convention
last-updated: "2026-12-21"
updated-by: "ses_d6a512d51ffezEWOB6iswf9Lcs"
sources:
  - src/harness/phases/delivery-check.ts
  - src/features/agent/delivery-receipt.ts
  - src/harness/phases/sandbox-lifecycle.ts
  - src/harness/phases/log-snapshot.ts
  - src/harness/phases/key-proxy-probe.ts
  - src/services/setup/sandbox-view-probe.ts
  - packages/runtime/src/agent/server-v2.ts
  - packages/runtime/src/agent/sandbox-namespace.ts
  - src/features/delegated/reconstruct-changes.ts
  - packages/runtime/src/agent/drain-progress-v2.ts
  - src/features/reviews/reviewed-head.ts
  - src/services/setup/ci-config-v2.ts
  - src/features/agent/retry-v2.ts
  - src/harness/phases/v2-server.ts
  - src/harness/phases/trace-relay-process.ts
  - src/harness/phases/v1-import-wait.ts
  - src/features/agent/prompt-sender-v2.ts
  - src/features/agent/drain-v2.ts
  - src/features/agent/deadline-diagnostics-v2.ts
  - packages/runtime/src/agent/bundled-skills-dir.ts
  - packages/runtime/src/shared/opencode-v2-pin.json
  - packages/gateway/src/execute/run-core-v2.ts
  - packages/gateway/src/approvals/run-grants.ts
  - apps/workspace-agent/src/opencode-credentials-v2.ts
  - apps/workspace-agent/src/opencode-proxy-v2.ts
  - action.yaml
  - src/harness/phases/routing.ts
  - src/features/triggers/router.ts
  - src/features/triggers/skip-conditions-pr.ts
  - src/features/triggers/context-builders-pr-issues.ts
  - src/services/github/api.ts
  - src/features/reviews/review-guards.ts
  - src/features/agent/response-post.ts
  - src/harness/outcome.ts
  - src/features/observability/job-summary.ts
  - packages/runtime/src/agent/error-format/format.ts
  - src/features/agent/execution-v2.ts
  - docs/solutions/integration-issues/permission-ask-dropped-by-ownership-filter-2026-09-19.md
  - src/services/cache/save.ts
  - src/shared/cache-save-result.ts
  - src/services/cache/cache-key.ts
  - src/services/setup/opencode.ts
  - src/services/setup/plugin-install-v2.ts
  - src/shared/brokered-push-paths.ts
  - src/features/delegated/brokered-push.ts
  - src/features/delegated/brokered-push-validation.ts
  - packages/gateway/src/web/operator-route.ts
  - packages/gateway/src/execute/run.ts
  - packages/gateway/src/execute/stale-etag-transition.ts
  - packages/gateway/src/execute/stranded-run-sweep.ts
  - packages/gateway/src/execute/live-run-registry.ts
  - packages/gateway/src/execute/recovery.ts
  - packages/gateway/src/execute/checkout-recovery.ts
  - packages/gateway/src/execute/settle-owned-sessions-v2.ts
  - packages/gateway/src/execute/root-stop-v2.ts
  - apps/workspace-agent/src/server.ts
  - apps/workspace-agent/src/recover.ts
  - apps/workspace-agent/src/opencode-instance-v2.ts
  - packages/runtime/src/shared/errors.ts
  - packages/gateway/src/github/app-client.ts
  - docs/solutions/test-failures/gateway-operator-route-health-timeout-flake-2026-07-30.md
  - src/harness/post.ts
  - src/features/agent/reactions.ts
  - src/harness/phases/agent-tmp-dir.ts
  - src/shared/cache-save-span.ts
  - src/harness/run.ts
  - src/services/setup/gh-auth.ts
summary: "Common failure symptoms and their causes across action execution, persistence, setup, and gateway runs"
---

# Troubleshooting

Common failure modes when running the Fro Bot Agent GitHub Action, and how to diagnose them. For configuration inputs see [`action.yaml`](../../action.yaml); for the execution model see [[Execution Lifecycle]].

## Agent Not Responding

If the agent does not react to a mention or event:

- **Check permissions** — the workflow needs `contents`, `issues`, and `pull-requests` write permissions for the triggers it handles.
- **Verify credentials** — the `OPENCODE_AUTH_JSON` secret must be well-formed JSON mapping provider IDs to credentials.
- **Check the trigger condition** — for comment triggers, `@fro-bot` must appear in the comment body, and the workflow `if:` guard must match the event.
- **Confirm mention identity** — `@fro-bot` mentions require a token whose login matches the mention. `GITHUB_TOKEN` posts as `@github-actions`, so a PAT or GitHub App token is required to answer `@fro-bot`.
- **Review access control** — only `OWNER`, `MEMBER`, and `COLLABORATOR` authors are processed; bot accounts are skipped by design. The first-party and sample workflows skip `pull_request` events from forks through their job `if:` guard (`github.event.pull_request.head.repo.full_name == github.repository`), but a comment mentioning `@fro-bot` on a fork pull request still runs if the comment passes the normal trigger and access checks, and its credential is withheld if the event is listed in `credential-events`. A skipped run names its reason in a `Fro Bot skipped this event (<reason>)` notice and in the job summary's Invocation Outcome section. For a pull request from an unauthorized or bot author, see [Review Access and the Review-Request Path](#review-access-and-the-review-request-path).
- **Check for a failed `gh` login** — on a run for an event listed in `credential-events`, a failed `gh` login stops the run before the agent starts, with `github-auth-unavailable`; see [`github-auth-unavailable`](#github-auth-unavailable).

A missing acknowledgement is not, on its own, a sign that the agent ignored the event. The eyes reaction and working label are chosen by event type (`src/features/agent/reactions.ts`). A PR review comment gets its reactions through the review-comment endpoints, because review comments have their own ids, separate from issue comments. A `discussion_comment` run gets no reaction and no label at all: GitHub supports reactions and labels on discussions only through GraphQL node ids, which the normalized event does not carry. The run still proceeds and still replies, and the skip is logged at debug level. Before this routing existed, review-comment and discussion ids were sent to the issue-comment endpoints, which reacted to the wrong item or failed.

## Review Access and the Review-Request Path

A review blocked with `no-reviewed-head` or `head-moved-before-submit` is a delivery guard, not an authorization failure. The Action pins the review to the head captured before execution (`src/features/reviews/reviewed-head.ts`) and refuses to publish it against a newer live head. The guard also rechecks after a receipt reservation; [[Execution Lifecycle]] describes this distinction.

A skipped run reports its reason in two places besides the log: a `core.notice` annotation (`Fro Bot skipped this event (<reason>): <message>`) and the **Skip reason** line under Invocation Outcome in the job summary. The skip posts no comment and no reaction.

**Who is authorized.** `pull_request` events are processed only when the author association is `OWNER`, `MEMBER`, or `COLLABORATOR`. Anything else is skipped with `unauthorized_author`.

**Bot authors.** For `opened`, `synchronize`, and `reopened`, a bot sender (a login ending in `[bot]`) is skipped with `self_comment`. That covers PRs opened by bot accounts, including a repository's own first-party GitHub App. The check reads the webhook _sender_, not the PR author field, so a bot that pushes to a human's PR is skipped too.

**The review-request override.** `review_requested` and `ready_for_review` are the exception. For these two actions the action resolves the webhook sender's repository permission through the collaborator-permission API and maps it to an association: `admin` → `OWNER`, `maintain` → `MEMBER`, `write` or `triage` → `COLLABORATOR`. That value replaces the PR author's association before the authorization check, so an unauthorized PR author is admitted when the person who requested the review is authorized. The bot-sender skip does not apply to these two actions. A `read`/`none` permission or a failed lookup resolves to nothing, and the PR author's own association applies.

The review must also be requested from the bot, or the event is skipped with `bot_not_requested`. For `review_requested` the requested reviewer must match the bot's login; for `ready_for_review` the bot must already be among the PR's requested reviewers. Matching is case-insensitive and ignores a trailing `[bot]`, so `fro-bot` and `fro-bot[bot]` are equivalent.

**The bot's own PRs.** GitHub never lets a PR author be requested as its own reviewer, so for a PR the bot's account authored, `ready_for_review` is reviewed without a review request. This applies only when the PR author matches the bot's full login (case-insensitive, `[bot]` suffix kept) and the action resolved that login from the token's `GET /user` lookup. Your workflow must subscribe to `ready_for_review` and must not filter out PRs authored by the bot account before the action runs. This repository's own `ci.yaml` review job and `docs/examples/fro-bot.yaml` do filter bot-authored PRs, so those workflows never reach the action for them.

**Recipe.** To have the bot review a PR from an author the guard skips, such as a first-party App:

1. Add `review_requested` to `on.pull_request.types`.
2. Request the review from the identity behind the action's `github-token`. If that token authenticates as something other than `fro-bot`, request that identity.
3. Make the request with a human account's credentials that hold `write` or higher on the repository. The App's own token will not work: it is not a collaborator, so its permission resolves to nothing. `GITHUB_TOKEN` will not work either: events it creates do not start new workflow runs.

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review, review_requested]
```

In the workflow that opens the PR, request the review as the human account:

```yaml
- run: gh pr edit "$PR_NUMBER" --add-reviewer fro-bot
  env:
    GH_TOKEN: ${{ secrets.MAINTAINER_PAT }} # a human account with write or admin on this repository
    PR_NUMBER: ${{ steps.create-pr.outputs.pull-request-number }}
```

**Limits.**

- The review guard (`checkForkOrSelfGuard` in `src/features/reviews/review-guards.ts`) never posts `APPROVE` on a PR whose author matches the reviewing identity after lowercasing and stripping `[bot]`, and never on a fork PR. On a fork PR that is not self-authored, a `pull_request` approving verdict posts no review and the delivery fails as `review-guard-blocked`, so the override cannot produce an approval in that case. `REQUEST_CHANGES` is still posted on a fork PR.
- On a self-authored PR GitHub rejects both `APPROVE` and `REQUEST_CHANGES` from the PR's author (HTTP 422, "Can not approve / request changes on your own pull request"), so the harness posts the same body as a `COMMENT` review pinned to the reviewed head and the run succeeds. A `COMMENT` review neither approves nor blocks the PR, so it cannot satisfy a required-approval rule. This applies to an approve verdict on the `pull_request` surface and to a request-changes verdict on any review surface. If the reviewing identity cannot be determined, nothing is posted and delivery fails (`missing-target-context`). A mention on a self-authored PR still posts an approving verdict as a plain comment.
- A review request made by the App or by `GITHUB_TOKEN` does not admit the PR. The first resolves to no permission; the second starts no run.

## Cache Issues

If sessions are not persisting between runs:

1. Check which trigger the run used. On GitHub-hosted runners, `issue_comment` and `issues` runs cannot write the Actions cache at all — GitHub scopes the cache token by trigger class, so this applies regardless of who triggered the run, and no `permissions:` change affects it. If the bot forgets between mentions while `workflow_dispatch` runs remember fine, this is the cause; enable `s3-backup` for continuity on GitHub-hosted runners. See [[Session Persistence]].
2. Check the GitHub Actions cache size (Settings → Actions → Cache). The cache has a 10 GB per-repository limit and entries expire after 7 days of inactivity.
3. Enable S3 backup (`s3-backup: true`) for durable persistence that outlives cache eviction, and for continuity on the mention triggers above.
4. Verify `skip-cache` is not set to `true`.
5. Review run logs for cache-corruption warnings — a corrupted restore falls back to S3 when configured.

Before guessing, read what the run actually reported. The `cache-save-result` output and the job summary name the persistence outcome directly: `durable` (the Actions cache write landed), `store-only` (the object store landed but the cache write did not), `skipped` (`skip-cache` is `true`, or the legacy `SKIP_CACHE=true` environment variable is set), `declined-for-safety` (the save was refused before either backend was attempted; with `skip-cache` on, a main-step persistence-safety decline still reports this, because the safety gate runs before the save, which is where the skip is checked), or `not-persisted` (nothing durable happened). A `store-only` result on a mention trigger is the expected, healthy shape once `s3-backup` is enabled — not a failure. A `not-persisted` result is the one worth investigating, and the job summary distinguishes its causes: a rejected write, a declined SQLite checkpoint, or no cacheable content found. The post-action retry writes the Actions cache only. With `s3-backup` enabled, its job-summary row also reads `Object Store Publish: withheld (lease released)` and the log carries `Post-action withheld the object-store session publish`: the main step already released the coordination lease, so the retry does not upload the session to the object store. A run whose main step did not reach the object store therefore leaves the store at the previous run's session. The main step withholds the same publish, with the row reading `withheld (no lease acquired)`, when the run never took the coordination lock, as for a dedup-skipped or routing-skipped event. Two further rows come from a run that did hold the lease. `withheld (object store read failed)` means the restore could not list the store or download its session database, so the run may have continued from an older Actions-cache entry and did not publish over the store; look for `Object store session publish withheld: the object store could not be read at restore` and the earlier listing or download warning. `withheld (stored database changed)` means the conditional upload was refused because another run published after this one restored; the log carries `Skipped the object store session publish: the stored session database changed since this run restored it`. Neither is a store outage: the store keeps the newer session, and only this run's additions are absent from it. See [[Session Persistence#Conditional session publish]].

A `declined-for-safety` result is a different investigation than `not-persisted`, and re-running the job will not clear it on its own. It means cleanup could not confirm no other writer was still touching session state — unresolved background-subagent work, an OpenCode server shutdown that never confirmed the writer had stopped, or a failed coordination lease renewal — and the post-action hook deliberately does not retry it: it runs with less information than the step that declined, so it honors the refusal rather than guessing. A recurring `declined-for-safety` result points at one of those three causes, not at cache configuration.

Note what `not-persisted` cannot tell you. A rejected write surfaces as a single `-1` from `@actions/cache` with no detail, so the action cannot distinguish a policy denial from a reservation collision, a server error, or an upload failure. Do not infer the cause from the trigger type — the mapping is a strong prior, not a fact about the individual run.

Re-runs and multi-job runs are a separate case. Each run attempt of each job writes its own cache entry, keyed by run ID, run attempt, _and_ the job (`GITHUB_JOB`, plus a matrix-leg hash), so neither a re-run nor a sibling job in the same run collides with another entry and silently discards its own state. A thrown "already exists" collision is reported as `not-persisted`, not as success. The log artifact is named the same way — `opencode-logs-<run-id>-<attempt>-<job>` (for example `opencode-logs-38026680860-1-fro-bot-observe`) — so `gh run download` returns one job's logs per name.

See [[Session Persistence]] for how memory survives across runs.

## Setup and Install Failures

### OpenCode V2 diagnostics

V2 startup names its failing stage: credentials, plugins, config, held claims, spawn, permission gate, credential gate, or import wait (`src/harness/phases/v2-server.ts`). These fail before any prompt and disable session persistence, so the next run does not restore a half-imported or half-gated database.

An empty plugin list immediately after HTTP readiness is not proof that installation failed. Since OpenCode 2.2.7, `/api/agent` can answer before plugins activate. The startup gate polls `/api/plugin` for up to 60 seconds, fails immediately for an expected plugin explicitly marked failed, and otherwise waits for every required plugin to become active. Permission verification also tolerates transient plugin-activation readiness responses. [[Setup and Configuration]] distinguishes installation, activation, and effective-rule checks.

An unrecorded stock V2 version, missing asset digest, or checksum mismatch prevents installation without a V1 fallback. The recorded version and platform assets are in `packages/runtime/src/shared/opencode-v2-pin.json`.

A V2 import wait can report an import error, a 60-second progress stall, five consecutive unreadable observations, or the 300-second hard bound. Waiting for history import is expected when a V1 database is already on disk; repeated failure is not a missing-session signal. [[Session Persistence]] describes restore precedence and the migration barrier.

`Bundled Systematic skills directory not found` means the resolver could not grant the exact installed skills directory under the outside-checkout deny. A loaded skill may then fail reading its references or scripts. The grant is intentionally version-specific; a different operator-supplied plugin version does not inherit it. [[Setup and Configuration]] explains the resolver and its edit-tool restriction.

If the agent reports that it cannot work in a temp directory or cannot read back a long command's output file, look for one of two startup warnings. `Could not create the agent temp directory; the agent keeps the runner TMPDIR` means the run's private `TMPDIR` under `RUNNER_TEMP` could not be made, so the agent's scratch files land in the runner's `/tmp`, which the outside-checkout deny blocks. `Not allowing the agent to read its spilled output` means the server's data directory (`XDG_DATA_HOME`) is not a plain absolute path, so no exception was added for OpenCode's `shell` and `tool-output` spill directories. Both are deliberate fallbacks that keep the run going rather than failing it. [[Setup and Configuration]] describes the exceptions under its permissions section.

In a V2 workspace, a provider credential failure before readiness often means only legacy `auth.json` was provisioned. Fresh per-spawn databases skip its import; the supervisor instead writes each provider key to a private file the config references and verifies the effective model's provider. The proxy never exposes routes that return keys. An upstream authentication failure is surfaced as `502` with `x-fro-bot-proxy-error: upstream-auth`; a server between spawns remains unavailable instead of forwarding an old password.

The platform and executable-path checks still apply. The former V1 advisory Systematic-install warning is historical: current required-plugin installation failures stop setup rather than continuing without the plugin.

If the run fails during setup rather than during agent execution:

- **`Unsupported platform: <platform>/<arch>`** — the action supports Linux and macOS on x64 or arm64 only. This is rejected by name before any download is attempted. Windows runners and architectures outside that matrix are not supported. The default V2 pin also requires a recorded digest for the selected asset. See [[Setup and Configuration]].
- **`EACCES` when spawning OpenCode** — historically caused by handing a consumer the install _directory_ where an executable path was required. If this recurs, the `OpenCode setup completed` log line records both the directory and the resolved binary path, which is enough to tell which one was exported as `OPENCODE_PATH`.
- **Required plugin preparation failed** — current setup stops rather than caching an incomplete installation. A plugin present on disk can still fail its separate activation gate; the named stage distinguishes these cases.

There is no install fallback. A V1 request (a harness build or a stock V1 version) fails input parsing before a download; so does any version other than the recorded V2 pin. A failed pin install fails the run, and a missing or mismatched asset digest cannot be bypassed by a binary already on the runner. [[Setup and Configuration]] explains the version identity and verification boundaries.

### Isolated runner diagnostics

`isolate-agent` failures identify a runner preflight, path handoff, view launch, provider-proxy, or take-back problem rather than silently reverting to same-user execution. A local `uses: ./` install is refused; a composite action wrapping a real published install is supported because provenance comes from the running bundle, not `GITHUB_ACTION_PATH`.

`Read-only view probe passed`, `Key proxy probe passed`, `Key proxy stopped` with `exitConfirmed: true`, and the namespace stop's empty confirmation are positive lifecycle evidence. They establish different facts: a passing models probe does not prove the upstream requires authentication, and a passing preflight probe does not replace confirmation that the real launch stopped. An unsafe take-back blocks response reads, brokered pushes, and session saves.

`Sandbox PATH left out directories the agent cannot enter` is expected when the runner advertises private home paths. Hosted tool-cache binaries remain usable; Bun and pnpm have narrow read/execute grants. General XDG roots and uv/pip caches belong to the sandbox home. A write failure elsewhere in the runner home is not a reason to grant the whole home.

An isolated run without a confirmed log snapshot publishes no logs and never reads the shared directory as a fallback. A snapshot over 100 MiB or 10,000 entries is discarded whole; this can explain absent artifacts even after the agent completed. [[Session Persistence]] describes snapshot ownership and verified file reads.

### Missing or partial run traces

Tracing is independent of the run result. No `Trace relay started` line can mean tracing was off or that the optional relay was unavailable. A `Trace relay stopped` line with dropped batches or incomplete counts means the collector may have received only part of the trace. Even an acknowledged batch confirms only the collector's HTTP response, not that its backend retained all the spans. See [[Setup and Configuration#Tracing a run]] for the relay's lifecycle, exporter limits, and collector configuration.

A `failed` span on the lifecycle trace means its work failed. A `cache save` span reading `succeeded` with reason `store-only` is a rejected Actions cache write whose object-store copy landed. An `isolation take-back` phase reading `skipped` with reason `never-started` belongs to a run that stopped before the sandbox existed, such as a dedup skip, and does not count toward `failed_phases`. Neither is a fault. Earlier builds marked both as failed. [[Setup and Configuration#Tracing a run]] lists the phases.

A cancelled isolated run can still show its turn, with outcome `unknown` and the `incomplete` and `shutdown` marks (the plugin cannot tell a cancel from a restart): the Action gives a tracing-enabled server up to three seconds to exit through stdin before killing the namespace. A missing turn after cancellation can still reflect a flush that did not finish or reach the collector in time.

### `github-auth-unavailable`

A `schedule` or `workflow_dispatch` run with a prompt delivers its result through the agent's own `gh` (`model-gh` delivery), and a run on an event listed in `credential-events` pushes and opens PRs through the agent's own `gh` and `git`, so the Action must provision the supplied `github-token` for this run. If it cannot (the `gh auth login` step fails, for example because the token expired), the run exits 1 before the agent starts, with `github-auth-unavailable` on the failure annotation and the trace root. The failure means the Action was unable to provision the supplied credential. On a non-isolated runner, an earlier step's `gh` login is no longer a fallback for `model-gh` delivery, even if it still works. Check that the `github-token` input holds a valid token.

The setup warning `gh auth login failed; the supplied GitHub token could not be provisioned for the agent` carries `gh`'s exit code and, since #2657, a `reason` field with `gh`'s own explanation (`src/services/setup/gh-auth.ts`). The reason is `gh`'s stderr collapsed to one line and cut to its last 300 characters, with any occurrence of the token replaced by `[REDACTED]` before it is logged. The field is absent when `gh` printed nothing, or when its stderr passed the 16 KiB collection cap: redaction needs the whole text, since a token split at the cap would no longer match. A timed-out login reports `timed-out` as the exit code.

A run with no effective prompt skips with exit 0 and does not hit this check.

### `fro_bot.delivery.activity_seen`

On a traced `model-gh` run, finalize makes one bounded call (5 seconds) to the repository's events feed and sets `fro_bot.delivery.activity_seen` on the trace root to `true`, `false` or `unknown`. It reports repository activity by the run's login since the run started (comment, issue, pull request, review or push events), not proof that this run delivered. `unknown` means the call failed or timed out, or the login could not be resolved (an App installation token falls back to a placeholder login). GitHub's events API can lag a write, and issue edits never appear in the feed, so an issue edit does not count toward `activity_seen`. The attribute never changes the outcome or exit code.

## Delivery Check Failures

These come from the `expect-delivery` input, which is off unless you set it. The failure annotation reads `Delivery check failed (<reason>: …): <kind>`, and the same reason is on the trace root as `fro_bot.reason`. See [[Setup and Configuration#Checking that a run delivered]] for what each form proves.

### `not-delivered`

The read-back worked and found no matching write. Check, in this order:

- The write was made by the login that `github-token` belongs to, at or after the run's start. A comment from another login, or one made before the run, doesn't count.
- For `update:<n>`, `n` is an issue, not a PR, and the run edited the body or commented. A title edit proves nothing, and neither does a label.
- For `infer`, the receipt exists, holds at most 10 URLs, and lists the items by their own URLs. A bare issue URL needs a creation or a body edit, and a bare PR URL needs a PR created in this run. A comment on an old issue doesn't count unless the receipt lists the comment's own URL.
- The run didn't end on a recoverable agent error. Those fail as `not-delivered` without a read-back.

### `wrong-target`

A receipt item isn't an item of this repository: another repository or host, a query string, a fragment other than `#issuecomment-<id>` or `#discussion_r<id>`, or text that isn't a URL. The Action rejects the whole receipt without calling the API. Fix what the agent lists, usually through the task prompt.

### `unverifiable`

The Action couldn't prove the answer either way. The usual causes:

- The token is an App installation token or `GITHUB_TOKEN`. The first release supports PAT credentials only, and `viewer` can fail or name a different login, so the check can't match the writer even after a successful write.
- A read failed (a server error, a rate limit, a permission error), or the 15 second budget for the identity lookup and all reads ran out. Re-run the job. A receipt with many items on a slow day can run out of time.
- A target has more than 5,000 comments to page through without a match.

## Model Resolution Failures

`model_not_found` means OpenCode could not resolve the configured provider/model identifier, not that a network request to the model timed out. The Action stops immediately and reports structured diagnostics through `src/features/agent/execution-v2.ts` and the shared formatter in `packages/runtime/src/agent/error-format/format.ts`. The two usual causes are an incorrect identifier and a model catalog that did not load; the latter can occur when the job cannot reach `models.opencode.ai` and the model is not defined explicitly in OpenCode config. Repeating the same turn or increasing its timeout does not repair either configuration problem.

## Timeout Errors

`Drain waiting on directory activity` identifies V2's current blockers: active session ids, running shell ids, and queued inbox counts with bounded metadata. Both Action and gateway log it when the blocking set changes and after sixty seconds of unchanged blocking activity; `Drain could not read the directory` names an unreadable stretch. Message and command text are excluded (`packages/runtime/src/agent/drain-progress-v2.ts`). A gateway drain-deadline line retains the latest blocking set. These diagnostics explain waiting without weakening the quiet-window requirement.

On the dashboard, V2 directory confirmation and unreadable directory observations map to `confirming-completion`, rather than disappearing as unknown wait reasons. Known background children or confirmed background shells can show `awaiting-background-task` before the root first succeeds; a foreground shell alone is not that signal. [[Operator Web Control Surface]] describes the status overlay.

`v2 session wait bound elapsed with no answer; asking again` is a renewed 60-second long poll, not a resent prompt or an execution timeout. A real wait failure instead logs `v2 session wait failed; relying on the poll watchdog for completion`. The overall run deadline still applies. [[Prompt Architecture]] explains the observation and submission boundary.

`Execution deadline diagnostics` follows `Execution timeout reached` and says what the root was doing, with no model text: what it was still waiting on, the last twenty event types of the root, its owned children and the server heartbeat (role, id suffix, milliseconds before the deadline; other sessions on the server are left out), outstanding children and shells, and whether a compaction started and never ended (`compaction.state: started-not-ended`). That state means a compaction is open, in the root or a child. On its own it doesn't say why the root stalled; one known cause is a root held by a stalled summary (upstream anomalyco/opencode#66766). A traced run gets a bounded summary of the same fields as one `deadline.diagnostics` event on the `execution` span (`src/features/agent/deadline-diagnostics-v2.ts`). `fro_bot.compaction.role` says whether the open compaction belongs to the root or a child. When both have one open, the trace reports the root's.

`Run release verdict` summarizes the Action's directory-release evidence: drain outcome, stop usage, quiet observations, stopped work, and unresolved ownership. It is emitted before final server shutdown, so `quiet: true` alone does not prove persistence succeeded. The shutdown result and `cache-save-result` complete that diagnosis; see [[Background Subagents and Ownership]].

On V2, a root that appears idle can still be waiting for a background shell, a subagent, an inbox wake, or the five-second directory-stability window. This is verified release work, not necessarily a stuck model. Failed or partial activity reads reset the quiet window. If stopping cannot confirm quiet, the Action declines saving and the gateway quarantines instead of handing the checkout to another run.

`OpenCode V2 prompt acknowledgment was lost` is a distinct failure: the POST may have been accepted, so the Action does not resend it or save uncertain state. Increasing the number of retries would risk repeating side effects. [[Execution Lifecycle]] explains the pre-send versus post-send boundary.

If the agent times out before completing:

- Increase the `timeout` input (default `1800000` ms / 30 minutes; `0` disables the limit).
- Check the run logs for stuck operations or loops.
- Break large tasks into smaller, focused steps.

One timeout shape is worth recognizing on sight, because it produces no error at all: the run simply stops at its wall-clock limit having delivered nothing, with no exception and no classified failure in the logs. That pattern means something was waiting on a reply that never came. It was the signature of a permission ask being dropped by an event filter (see [[Background Subagents and Ownership]]), and it generalizes — when a run dies by clock with no error, look for the last event that expected a response rather than for the slowest step.

## Incomplete Invocations

A run reporting `invocation-outcome: incomplete` is a distinct diagnosis from a failure, and it will show a non-zero exit code despite possibly having produced a perfectly good result. `incomplete` means the harness could not _certify_ that the invocation finished cleanly, for one of four reasons it names in the job summary: the event stream ended without a terminal signal (an observation gap), background subagent work this run owned never resolved, the OpenCode server never confirmed it had stopped writing, or the coordination lease could not be verified.

Two consequences follow directly and are intentional. No dedup marker is written and no success reaction is posted, so a re-run is not dedup-skipped into a silent success — re-running is the correct first response. And the job summary's "Background Work" section names any unfinished subagent work by label rather than by count, so the specific outstanding work is identifiable rather than merely tallied.

A single `incomplete` after a long or heavily parallel run is usually a dropped event rather than a defect. A repeated `incomplete` on the same workload points at background work that consistently outlives the drain budget — the remedy is a longer `timeout`, not a retry, since drain draws from the same wall-clock budget as execution.

## Brokered Push Not Landing

When an authorized `@fro-bot` PR comment produces workspace edits but no commit appears on the PR head branch, the [[Execution Lifecycle|brokered push]] step suppressed itself. It is fail-closed by design, so a missing push almost always means one of its trust gates declined rather than a bug:

- **Missing trust anchor** — the workflow must pass `trusted-head-sha` (from the PR head SHA) for the push to be eligible. Without it the step bypasses silently. See [[Setup and Configuration]].
- **Path outside the allowlist** — brokered pushes are limited to `src/`, package `src/`, `docs/`, and the top-level `README.md`, `ARCHITECTURE.md`, and `STRUCTURE.md`, capped at 100 files. Edits to config, scripts, or CI files are rejected and the run fails loudly. A consumer can widen the set with the `brokered-push-extra-paths` input (comma-separated prefixes), but protected surfaces stay denied no matter what is listed, and a malformed or overlapping entry fails the run at parse time on _every_ trigger rather than waiting until a push is attempted. To see what the run actually resolved, read the `brokered-push-allowlist` output — it reports the effective `defaultPaths`, `rootFiles`, and `extraPrefixes` as JSON (empty when the run exits before finalize).
- **Workspace left the trusted head** — before reconstruction, the step checks `git` state, not how the workspace got there. It refuses when `HEAD` is not the trusted head or a descendant of it, when a merge commit sits between them, or when a merge, rebase, cherry-pick or revert is stopped before its commit (git's `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `rebase-merge` or `rebase-apply` exists). The run fails with `workspace-moved` and pushes nothing. It does not detect a checkout as such: a run that ends with `HEAD` on the trusted head or on a merge-free descendant of it passes, and so do local commits and a cherry-pick or revert committed on top of the trusted head. The log line `Brokered push workspace HEAD check` records the HEAD SHA, the trusted SHA, whether the trusted head is an ancestor, the merge count and any in-progress operation found.
- **Live re-check failed** — the actor's write permission, the PR's open state, and the head branch and SHA are all re-verified immediately before the commit. A moved head, a renamed branch, a closed PR, or a permission lookup error all abort the push.
- **Not a same-repo PR comment** — the step only runs for `issue_comment` events on a pull request in the same repository from an `OWNER`, `MEMBER`, or `COLLABORATOR`. Fork PRs and other event types never broker a push.
- **Not a regular file** — only regular files are brokered. Symlinks (`120000`), submodule gitlinks (`160000`), and a path whose type changes are refused at reconstruction. Executable files are regular files: a tracked file keeps the mode git reports (`100644` or `100755`), and a new untracked file is `100755` when its owner execute bit is set, unless git's effective `core.fileMode` is false, in which case it is `100644` as `git add` would stage it (`src/features/delegated/reconstruct-changes.ts`). Earlier builds refused every executable file, so a push that touched a script failed validation even though the script was in an allowed path (#2565).
- **Timed out** — the push has a 120-second ceiling. If it fires after the commit already landed server-side, the run reports failure but the commit exists; a re-run reconstructs a clean workspace and does nothing rather than double-committing.

Since the failure paths above are hard to tell apart from a reason string alone, the brokered-push outcome now carries a closed `failureClass` discriminant — `validation`, `reconstruction`, `workspace-moved`, `moved-head`, `identity`, `permission`, `commit`, `timeout`, or `unknown` — and validation rejections additionally list the offending paths. That is the field to read in the logs when diagnosing a suppressed push; the human-readable reason strings are unchanged and no caller branches on their text.

## Lock Held After a Run Ended

The coordination lock normally disappears when a run finishes. If a repo stays blocked, look at the lease-renewal log lines for the run (gateway logs or the Action step log):

- **`Coordination lease ETag adopted after a renewal outcome was lost`** (info) means a renewal reached S3 but the response was lost, and the next failed tick or the stop recovered by taking the stored ETag. Nothing is wrong; the release used the adopted ETag.
- **`Coordination lease renewal failed`** / **`threw`** (warning) is logged for every failed renewal, with an adoption line after it when the stored ETag was recovered. No adoption line does not prove the PUT failed to commit: the read may also have failed or exhausted its budget. If ownership cannot be recovered, the lease is left to its TTL (15 minutes by default). `Lock record not adopted` at debug names a record mismatch: another holder or run, a different acquisition token, or no token.
- A record without an `acquisition_token` was written by an older gateway build and is never adopted; it falls back to its TTL. This lasts only while old and new builds overlap during a deploy.
- A tick that was still pending when the 5 s stop budget ran out leaves no budget to look for a committed renewal, so the ETag stop reports may be stale. The gateway's release then retries once by ownership (`run: lock released by ownership after a stale ETag`, info): it reads the lock and deletes it only if the holder, run and `acquisition_token` are this run's. A `lock now belongs to another acquisition` line means a successor holds the lock and it was left alone. The retry is bounded at 5 s: if the store stalls, `ownership release did not finish within 5000ms — lock left to its TTL` is logged (warning), then `releaseLock failed`, and the lock lapses by TTL. Only a failure of the retry logs `releaseLock failed`.

To clear a stuck gateway lock sooner, use `/fro-bot force-release-lock`; it deletes the lock only when the lease has expired and the repo's workspace reports `clear`.

## A Gateway Run Was Refused or Cancelled

The gateway admits a run only when the workspace's reported `opencodeVersion` is major 2 or higher. A missing, older or unreadable value, or a failed readiness lookup, is unavailable: the run is not admitted. This also affects the workspace checks used by lock replacement and recovery.

The periodic stranded-run sweep now covers stale `EXECUTING` and `ACKNOWLEDGED` records, leaving `PENDING` alone. It skips runs owned by this process, including live and maintenance runs, and never deletes a lock. A repaired failed status is therefore not evidence that the workspace was cleared. Startup recovery still requires a clear generation-appropriate workspace observation.

When a gateway run ends before the agent starts, or a cancel does not seem to stop the agent, the logs carry the reason without any repository content. Join the lines on `runId` (gateway) and `sessionId` (workspace).

- **`run: checkout preparation refused`** / **`run: checkout preparation failed`** (gateway, warning) fires once when `/update` refuses or fails the checkout. It carries `repo`, `runId`, and the closed `reason` (`dirty`, `ahead`, `diverged`, `detached`, `maintenance-hold`, `fetch-timeout`, and so on). A `dirty` refusal adds `changedPathCount`, capped at 20 by the workspace sample; a failure adds `mutationStarted` and `permanent`. Path, config-key, submodule and branch names are never logged; the capped names are in the run's persisted `checkoutPreparation` record.
- **`workspace-agent: update refused`** / **`workspace-agent: update failed`** (workspace, warning) is the same decision seen from the workspace, with `owner`, `repo`, `reason`, `durationMs`, and `changedPathCount` for `dirty`. If the gateway line is present and this one is not, the request never completed in the workspace.
- **`GATEWAY_RUN_TIMEOUT_MS (…ms) is below the …ms that automatic checkout recovery needs, so automatic checkout recovery can never run …`** (gateway startup, warning) is logged once at load when the run timeout is below the time one automatic recovery needs (574000 ms with the default time limits). The gateway starts normally and a dirty checkout is refused as before; raise `GATEWAY_RUN_TIMEOUT_MS` to at least the value in the message to enable recovery.
- **`run: installation token mint failed before update`** (gateway, warning) fires once when the GitHub installation token for a run's `/update` cannot be minted: GitHub did not answer within 30 s, the call failed, or it threw. It carries `owner`, `repo`, `cause` (an error class such as `AuthTimeoutError`, `AuthError` or `AppNotInstalledError`, or `timeout`; never a message) and, for a permanent installation failure, `status` `401`. No `/update` request is sent. The run ends as unreachable (retry later), or as workspace-unavailable for the `401`.
- **`run: dirty checkout recovered automatically`** / **`run: automatic checkout recovery declined`** / **`run: automatic checkout recovery ambiguous`** (gateway, warning) fires once when a `dirty` refusal triggers the automatic recovery, which runs only while the run holds the repo lock, has budget for the quiet check, two token mints, preview, recover, backup lookup and update ceilings (574 s by default), and OpenCode reports the workspace quiet. All three carry `repo`, `runId` and `outcome`. `recovered` adds `backupId`: the previous checkout is preserved under that id, and the run continues or replies from a second `update`. `declined` adds `reason` and means nothing moved, so the usual `dirty` refusal follows (`budget-insufficient`, `token-unavailable`, `workspace-busy`, `workspace-unknown`, `preview-unavailable`, `preview-not-ok`, `size-incomplete`, `quota-exceeded`, `insufficient-disk-space`, `checkout-changed`, `inspection-failed`, `maintenance-hold`, `journal-in-progress`, `fetch-failed`, `build-failed`). `token-unavailable` means the GitHub installation token could not be minted within 30 s (or the mint failed), so no `/recover` request was sent and nothing moved; that line also carries `cause`, an error class name such as `AuthTimeoutError` or `timeout`, never a message. A `quota-exceeded` or `insufficient-disk-space` reply names the cause and has no Recover button; free space with `/fro-bot checkout-backup delete <id>`. `ambiguous` adds `reason` (`timeout`, `transport-error`, `unexpected-result`, `rollback-failed`, `quarantine-failed`, `install-failed`, `verification-failed`, `termination-unconfirmed`) and `lookup`, and means something may have moved, so the reply comes from what the second `update` observed. `lookup` is the result of the run's search for its own backup by run id. The search runs after the follow-up `update` has returned (that update waits for any swap in progress), and this line is written once the search is done: `found` (with `backupId`), `not-found` or `failed`. The reply names a found backup, and says a fresh checkout was installed only when the checkout is ready; with `not-found` or `failed` it says a recovery was attempted and points at `/fro-bot checkout-backup list`. `rollback-failed` means a pre-quarantine failure could not clean up after itself: the original checkout is untouched, but the next `/update` refuses `needs-recovery` until the workspace restarts and retries the cleanup, and the reply says so without a Recover button. If the journal is still there after a restart, an admin needs to clear it. `/fro-bot checkout-backup list` shows the `runId` of the run that triggered each backup. Paths are never logged.
- **`workspace-agent: OpenCode instance dispose failed after recovery`** (workspace, warning) means a recovery succeeded but the best-effort `POST /instance/dispose` to OpenCode did not. It carries `owner`, `repo`, `reason` (`timeout`, `network-error`, `http-error`, `threw`) and `status` for `http-error`. The checkout on disk is correct; OpenCode may keep listing the old files until its instance is disposed, which a restart of the workspace does.
- **`opencode-proxy: session abort forwarded`** (workspace, info) is the only workspace-side trace of an operator cancel, since the gateway aborts through the proxy. It carries `sessionId`, the `status` the gateway saw, and `durationMs`. `session delete`, `instance dispose` and `global dispose` requests are logged the same way. Request bodies, headers and the query string are never logged.
- **`run: terminal transition failed — retrying with the stored ETag`** (gateway, warning) fires before each retry of a terminal RunState write that lost its conditional write or hit a store error. It carries `repo`, `runId`, `phase`, `retry`, `attempts` and `err`. Every terminal write makes up to three attempts, 500 ms then 1 s apart, each bounded to 5 s. **`run: terminal transition failed and the stored run is terminal or not this run — skipping retry`** means the record was already finished (or is another run's) and was left alone. **`run: terminal transition failed but the stored run is already terminal — adopting the stored record`** (gateway, info) means a write that timed out had committed: the stored record, with its own phase, is what observers receive. **`run: transitionRun <PHASE> failed`** (gateway, error) means every attempt failed: the failure reply and the operator push still went out, and the record stays in its last phase for the next recovery to repair; search by `runId`.
- **`recovery: recovering stale run`** / **`recovery: run transitioned to FAILED`** (gateway) appear at startup and now also from the periodic stranded-run sweep, which repairs an `EXECUTING` record left behind by a failed terminal write or a dead process. **`recovery: run is owned by this process — skipping`** means the sweep saw a stale-looking record for a run still in the abort registry or an in-flight maintenance run and left it alone. **`stranded-run sweep: pass exceeded its bound — aborting it`** (warning) means a pass ran 4 minutes: its signal is aborted and the pass is abandoned, so the next tick starts a new one. **`stranded-run sweep: pass failed`** (error, with `err`) means a pass threw. **`run: operator cancel landed during the FAILED write — skipping the failure reply`** (info) means a cancel arrived while the terminal write was retrying; the cancel notice is the user's only message.
- **`run-core: event stream did not connect before the prompt`** (gateway, error) means the OpenCode event stream did not announce itself with `server.connected` within 10 s, ended or failed first, or opened with some other frame. It carries `sessionId` and `detail` (`timeout`, `ended`, the transport error's message, or `first frame was <type>`). The prompt was never sent, so the run ends as `unreachable` with the transport error as its cause. A run that owns no other sessions sends no abort and is not quarantined; sessions it already owns from an earlier turn are settled through the termination barrier first, and the run is quarantined if they cannot be confirmed settled.
- **`run-core: event stream closed before the root finished`** (gateway, error) means the OpenCode event stream ended without the root going idle. It carries `sessionId`, `totalEvents`, `activityEvents`, `lastEventType` and, when the transport reported a failure, `streamError` (the transport error's message, for example `fetch failed`). The stream is not reconnected; the run ends as `stream-ended` after the root is aborted and confirmed quiescent.
- **`run-core: event stream silent — failing the run`** (gateway, error) means no event at all, heartbeats included, arrived for `silenceMs` (30000). It carries `sessionId`, the event counters and `lastEventType`. The run ends as `stream-ended` ("Event stream silent for 30s") even while an approval or question is pending, and the pending request is rejected when the termination barrier starts.
- **`run-core: event stream announced itself again — stream was replaced`** (gateway, error) means a second `server.connected` arrived on one stream. Events between the two connections were never delivered, so the run ends as `stream-ended`.
- **`settle-owned-sessions: ...`** and **`run-core: owned work could not be confirmed settled`** (gateway) carry `runId` as well as `rootSessionId`, so an abort that did not confirm, and the quarantine that follows, join to their run. Match the `rootSessionId` to the `sessionId` on the workspace's interrupt line to see whether the abort request reached OpenCode.
- **`settle-owned-sessions: the root is running after the abort`** (gateway, warn) means the root session showed up live after the barrier's first abort, so the abort had been sent before the prompt was running and did nothing. The barrier aborts it again on every poll until its terminal reply exists. When background work is open, no reply can confirm the root (OpenCode can start a notice turn the message list does not show yet), so the run is quarantined without polling and this watch aborts the root on every busy observation for the whole hold. **`root-watch: the root is running during the quarantine hold`** (warn) is the same observation during the quarantine hold, with `aborts` counting the extra aborts; **`root-watch: the root is confirmed stopped`** (info) and **`root-watch: quarantine hold ended without confirming the root stopped`** (warn) end the watch. All carry `runId` and `rootSessionId` and never message content.

## Workspace Stream Disconnects

The workspace OpenCode proxy closes its downstream response when the upstream errors or closes incompletely. A workspace restart during an SSE stream therefore surfaces as a closed or failed stream rather than an indefinitely open connection. Conversely, a disconnected SSE client releases its upstream event request. SSE has no ordinary inactivity timeout, so silence alone still does not prove a failed connection (`apps/workspace-agent/src/opencode-proxy-v2.ts`).

## Known Gateway Test Flake

A lone timeout in `packages/gateway/src/web/operator-route.test.ts` during a full `bun run test` is a known, non-blocking flake, not a regression. The suite only exercises static route-classification guards with no timing-sensitive logic; under peak parallel load its tasks can be starved past the default 5-second budget. Confirm the flake by checking that the failure is a **timeout** (not an assertion), that it is the only failure in an otherwise-green run, and that the file passes in isolation:

```bash
bunx vitest run packages/gateway/src/web/operator-route.test.ts
```

If all three hold, re-run rather than treating it as a signal. An assertion failure, or a timeout that reproduces in isolation, is a different problem and should be investigated normally.

The isolation check is what separates this flake from an ordinary slow test. A test that legitimately costs more than the default budget on _every_ run — for example one that builds several temporary git repositories — fails deterministically when run alone, not just under parallel load. That kind of timeout wants an explicit per-test budget, not a re-run. The rule of thumb: passing in isolation points back to this scheduler-contention flake; failing in isolation points at the test's own cost.

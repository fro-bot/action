---
type: subsystem
last-updated: "2026-12-21"
updated-by: "ses_d6a512d51ffezEWOB6iswf9Lcs"
sources:
  - src/harness/phases/sandbox-lifecycle.ts
  - src/features/agent/usage-v2.ts
  - packages/runtime/src/agent/sandbox-namespace.ts
  - packages/runtime/src/agent/drain-progress-v2.ts
  - packages/runtime/src/agent/ownership-ledger.ts
  - packages/runtime/src/agent/ledger-reconcile.ts
  - packages/runtime/src/agent/ledger-reconcile-v2.ts
  - packages/runtime/src/agent/event-v2.ts
  - packages/runtime/src/agent/shell-jobs-v2.ts
  - packages/runtime/src/agent/subagent-notice.ts
  - packages/runtime/src/agent/shell-notice.ts
  - packages/runtime/src/agent/directory-quiescence-v2.ts
  - packages/runtime/src/agent/server-v2.ts
  - packages/opencode-plugin/src/setup.ts
  - src/features/agent/streaming-v2.ts
  - src/features/agent/subagent-notice-log.ts
  - src/features/agent/drain-v2.ts
  - src/harness/phases/execute.ts
  - src/harness/phases/release-v2.ts
  - src/harness/phases/cleanup.ts
  - src/harness/run.ts
  - src/harness/outcome.ts
  - packages/gateway/src/execute/run-core-v2.ts
  - packages/gateway/src/execute/drain-completion-v2.ts
  - packages/gateway/src/execute/run.ts
  - packages/gateway/src/execute/run-server.ts
  - packages/gateway/src/execute/recovery.ts
  - packages/gateway/src/execute/repo-quiescence.ts
  - packages/opencode-plugin/src/task-reuse-guard.ts
  - src/services/setup/ci-config-v2.ts
  - packages/runtime/src/agent/permission-rules-v2.ts
  - docs/solutions/integration-issues/permission-ask-dropped-by-ownership-filter-2026-09-19.md
summary: "How ownership accounting, V2 directory release, and isolated-process teardown contain background work"
---

# Background Subagents and Ownership

A root session becoming idle does not mean its run has finished. Background subagents can still write the checkout, a shell can remain alive, and completion notices can queue another parent turn. Releasing the repository lock or saving session state at the first idle event would race those writers.

Fro Bot therefore separates **ownership accounting** from **release evidence**. The Action and gateway share an ownership ledger and now both execute OpenCode V2, with directory quietness as an additional release requirement. [[Architecture Overview]] explains the V2-only boundary; [[Execution Lifecycle]] places the release checks in the Action pipeline.

## Ownership accounting

`packages/runtime/src/agent/ownership-ledger.ts` creates a fresh in-memory ledger for each invocation. Entries are `outstanding`, `settled`, or `unknown`. Unknown means the harness cannot confirm whether work stopped; it blocks the ledger's drain and persistence predicates just as outstanding work does. A late event from a settled entry still belongs to the run.

Subagent entries are keyed by child session ID. Reused dispatch identifiers cannot safely identify an execution, and a delayed completion must never settle a newer job. V2 also tracks background shells, using namespaced shell keys so shell IDs cannot be mistaken for session IDs. Those entries support progress, accounting, and reconciliation; they are not independently sufficient evidence that a directory is safe to release.

Ownership is learned from observed dispatch metadata. `event-v2.ts` projects native events into the shared activity vocabulary, including subagent and shell dispatches. Once adopted, descendants contribute tool activity, usage, and human requests to their owning run. Their terminal errors do not automatically fail the root: the root can explain or recover from a child's failure through its follow-up turn.

## Reconciliation and notices

Reconciliation repairs a missed settlement, not a missed adoption. The ledger reconciler checks that a tracked session is a direct child of the expected parent and separately checks directory-scoped liveness. A confirmed child that is no longer live settles; failed reads or mismatched parentage remain unknown. It never adopts every child returned by discovery, because a foreground delegation has the same child-session shape as a background dispatch.

V2's `ledger-reconcile-v2.ts` and `shell-jobs-v2.ts` perform the corresponding session and shell checks. Shared notice parsers (`subagent-notice.ts`, `shell-notice.ts`) recognize upstream completion messages that can wake the parent. Ledger settlement and the parent's response to a notice are separate events: a child can stop before the notice is queued, and the parent's old terminal reply says nothing about the next turn.

Notices reach the event adapter through one channel: the synthetic item a `session.inbox.enqueued` frame carries, or a synthetic message already persisted in the transcript. `event-v2.ts` deliberately leaves `session.synthetic` unmapped. On the pinned 2.5.1 server its only publishers (the runner, a restart, instruction loading) never carry subagent or shell notice metadata, so the event cannot announce a notice (#2662). The test fixtures use the live 2.5.1 notice frame for the same reason. The V1 task-notice parser that once read notices from the old SDK's message shape has been removed (#2605).

The Action also keeps a read-only diagnostic log of subagent notices (`src/features/agent/subagent-notice-log.ts`). It is never an input to settlement. It writes one `Subagent notice observed` line per notice (parent and child ids, the tag's `state`, `metadata.state`, whether the body carries `Background work still running`, and the Action's classification) and one `Subagent notices by child` line when the event stream stops. A 2.3.0 server reports a mid-flight child as `state="running"` in the tag with `metadata.state: "completed"`; the settlement reader trusts the metadata, so these lines are how a premature settlement is told from a terminal one. The body and description are untrusted and never logged.

An unexpected stream end records an observation gap. An empty ledger cannot disprove an unobserved dispatch, so missing observations are retained as uncertainty instead of silently being interpreted as no work.

## V2 release is directory-based

V2 adopts shell jobs at start before knowing whether the call will remain in the background (`src/features/agent/streaming-v2.ts`). A foreground result releases that ledger entry; a result reporting a running shell keeps it for later settlement. The logs distinguish initial shell adoption, background retention, and foreground release, so adoption alone is not evidence of detached work.

V2 uses the shared observer and stability gate in `packages/runtime/src/agent/directory-quiescence-v2.ts`. Every success waits for this gate, including a run that adopted no background work. The observer reads the global active-session list and resolves session placement, lists the directory's shells, and checks relevant session inboxes for queued work.

Inbox reads cover the root, owned sessions, and sessions updated since the run began minus a ten-minute margin. This keeps an old workspace's accumulated history from dominating each poll. Queuing an inbox item updates the session timestamp, so newly admitted work falls inside the recent set. The recent-session scan is bounded; an unreadable, incomplete, or over-limit observation cannot count as quiet.

Release requires eleven consecutive quiet readings at least 500 milliseconds apart and spanning at least five seconds. Any activity or failed reading resets the window. Root activity that invalidates the completion evidence also resets admission, including activity racing the final reading. A partial read can still identify sessions or shells to stop, but cannot authorize release.

This is deliberately stronger than an empty ledger. V2 can wake a session after a shell exits or a child's completion is enqueued. A connected stream can show the notice and wake, but cannot prove there is no later wake still to come. The active-session list can show a running child without showing its idle owner. The ledger describes what the harness observed; the directory gate checks the checkout that is about to be handed back.

The stability window is still bounded evidence, not a proof against an upstream producer paused longer than the window and waking later. Quarantine after an unconfirmed stop and the next run's workspace admission check provide additional protection.

## Action: drain, stop, then shut down

The Action's V2 release is `src/harness/phases/release-v2.ts`, backed by `src/features/agent/drain-v2.ts`. A successful execution drains within the remaining execution budget. A failed execution, expired drain, or exceptional exit takes the stop path: delete running shells first, interrupt active sessions with the root first, then observe again until the same directory-stability gate passes. Killing a shell can itself wake its owner, which explains the ordering and repeated observations.

A background shell does not hold a finished run for the whole budget. Both waits allow ten minutes (`SHELL_GRACE_MS` in `src/features/agent/shell-grace-v2.ts`) but end differently.

While the attempt is still waiting, the clock runs when the root has succeeded, owes no turn, and shells are all that is left; a shell not seen before starts it again. After ten minutes the Action cancels each shell's job rather than deleting the shell. The owning session then gets a `cancelled` notice and runs one more turn, so a root that ended its turn to wait on the shell still gets to do that work. If no notice arrives within 30 seconds and the root is still in that state, the Action deletes the shell and completes on the root's existing result. A new root turn forgets the cancel, so a shell still running afterwards gets the full ten minutes again; after the event stream is lost, nothing is cancelled or deleted. A shell a subagent started notifies the subagent, so the attempt can complete first; the drain covers the turns that follow, and the root's last turn still counts.

The drain cancels nothing. When the directory shows only running shells and the ledger holds nothing else for ten minutes, and a reading started after that still agrees, the drain ends as expired and takes the stop path. An expired drain reports the run incomplete even when the stop confirms the directory quiet, so a shell first left running during the drain fails the run, only sooner than the deadline would.

Successful execution keeps its event observer alive through release. A notice-triggered parent turn can add a PR, a commit, usage, or a terminal failure after the initial attempt returned. Release folds those observations into the result and stops observation before server shutdown. Only then, and only when the directory was confirmed quiet, does it read the run's token usage and cost across the root and its owned sessions, under its own short deadline (`collectRunUsageV2` in `src/features/agent/usage-v2.ts`). The observation is saved first, so a slow or failed usage read costs the usage figures and nothing else; that settled reading replaces the attempt's earlier figures in the run summary and the Action's usage outputs. Pruning then runs in a bounded pre-shutdown phase. V2 writes no run summary into the session: the only route that adds text to one admits it to the session inbox, where it stays queued once the server exits.

Finally, the server is shut down and its exit confirmed. An unconfirmed directory or process exit declines persistence. A lost prompt acknowledgment also declines persistence and endorsement, even if a later stop finds a quiet directory: the harness cannot account for what the accepted prompt may have done.

An isolated Action adds process-level confirmation after this OpenCode-level release. `src/harness/phases/sandbox-lifecycle.ts` stops the recorded mount namespace as root, confirms it is empty even if the launcher already exited, then kills and checks every process of the sandbox uid before restoring files to the runner. This catches processes outside OpenCode's session and shell accounting. The provider-key proxy is stopped after take-back; uncertain teardown blocks response-file reads, pushes, and session saving rather than treating a drained ledger as sufficient.

On cancellation, a traced isolated server gets up to three seconds to exit after stdin closes, giving its plugin a chance to flush the open turn (exported with outcome `unknown`) before the namespace kill. That wait is for trace delivery; the namespace and uid checks still determine whether take-back is safe.

Overflow recovery uses the same V2 backend and server as the original execution. It refuses to archive and restart when stopping the old session's work cannot be confirmed, preventing a replacement session from racing the old writer.

The Action emits one `Run release verdict` line from `src/features/agent/drain-v2.ts` before pre-shutdown work. It records the drain outcome, whether stopping was needed, directory quietness, observation count and passing quiet streak, successful shell deletions and actual session interruptions, unresolved ownership count, and any decline reason. These are bounded counts and states, not model-controlled shell commands. Quietness still needs a separately confirmed server shutdown before persistence is safe.

## Gateway: drain, server stop, and quarantine

Ownership snapshots are persisted serially by `packages/gateway/src/execute/run.ts`. While one conditional write is in flight, newer ledger changes replace a pending full snapshot rather than starting competing writes or unioning already-settled children back in. Identical successful snapshots are skipped, and terminal handling waits for the queue to become idle within a bounded budget before stopping the heartbeat. This reduces ETag conflicts without treating persisted ownership as release authority.

Cancellation cannot release a quarantined run. The live-run registry records the hold independently of the stored terminal transition, so even a failed `FAILED` write cannot let a later cancel relabel uncertain work as safely cancelled. The hold remains in control; see [[Operator Web Control Surface]].

`packages/gateway/src/execute/run-core-v2.ts` owns its drain before returning, so heartbeat stop, terminal run-state writes, and concurrency-slot handoff occur after admission. Its completion gate also checks the root's reply and delivery evidence; directory stability is an additional release requirement, not a replacement for a useful answer.

The gateway runs one OpenCode server per run (`execute/run-server.ts`): it starts after the repository lock is taken and the checkout is ready, and every way out stops it before the lock is released. Failure, cancel, and the deadline therefore interrupt and delete nothing inside the run loop; the server stop ends every session and background shell. A stop that cannot be confirmed marks the run quarantined: it keeps its heartbeat and channel slot for a bounded hold, asking for the stop again, and releases the lock as soon as one is confirmed. After the hold the slot is freed and the lock is left to expire. A server that died mid-run fails the run with a message saying so.

Startup recovery, the stranded-run sweep, and lock-takeover checks stop the server of the run named in the record (`repo-quiescence.ts`). A confirmed stop is clear; an unreachable workspace or an unconfirmed exit blocks; a run the gateway process still owns is never stopped. Recovery never deletes coordination locks, and persisted ownership is diagnostic, not authority to conclude that a writer is gone. [[Troubleshooting]] describes the sweep.

## Requests, reuse, and configuration

The Action rejects interactive requests rather than waiting for an absent human. It rejects permission asks and cancels forms. The gateway instead routes owned requests through its shared approval and question registries; applying CI's unconditional rejection there would cross run boundaries and bypass human interaction.

`@fro.bot/opencode-plugin` guards subagent resumes only in Fro Bot's own launchers, regardless of tracing mode (`packages/opencode-plugin/src/setup.ts`). In the Action, a fresh dispatch carries no `sessionID` and always passes. The guard records a child only after a successful fresh dispatch names it, using the host-supplied caller session. A resume must name a recorded child of that caller. The record is bounded and in memory, so reloading the plugin clears it. The gateway workspace refuses all resumes, while a standalone OpenCode install leaves resume policy to OpenCode.

An admitted resume would otherwise go untracked, because a settled ledger entry ignores a second adoption and the stream remembers which children it already saw settle. So when the stream sees the first progress frame of a `subagent` call whose input carries a `sessionID`, it reopens that child in the ledger once per call and forgets the earlier settlement, and the run waits again. A refused call never produces that frame, so it reopens nothing. The child's next report settles it as usual; on the pinned server a report is delivered once, and the parent has consumed the earlier one before it decides to resume. If the stream misses the frame, the entry stays settled and the directory stability gate still holds completion while the child is active. Overlapping resumes of one child are not tracked apart from each other. Two parallel resumes of the same child can, in a window of a few milliseconds on the pinned server, leave the second prompt queued with nothing to wake the child; the run then holds until its drain deadline, or until the job times out when `timeout: 0` disables that deadline, and is never released early. Real-binary trials have not produced it.

Subagent depth remains pinned to one, expressed under `experimental.subagent_depth`. Session moves and worktree creation are denied because they would weaken directory ownership. `opencode.session.create` and `opencode.session.prompt`, on by default from OpenCode 2.6.6, are denied because they start or drive sessions the run does not own, which it neither waits for nor counts; `create` also takes a directory without the external-directory check, and `prompt` reaches any session in the database, restored ones included. The same config also sets `automations: false` over any operator value: `automation.create` saves a timed prompt that a later server start would run with no caller, a permission deny does not stop it, and the switch also stops rows already saved from firing. The generated config (`buildConfigContentV2` in `packages/runtime/src/agent/permission-rules-v2.ts`) no longer sets `default_agent`, so the host picks the root agent; with Systematic installed that is its orchestrator, which is the agent that dispatches the subagents this page accounts for. An operator's `agent` input still wins.

The permission rules also let the agent read back what OpenCode spills on its behalf: long shell output and truncated tool output are written to `shell` and `tool-output` subdirectories of OpenCode's data directory, and `src/services/setup/ci-config-v2.ts` allows exactly those two directories, never the data directory itself, which holds the session database and `auth.json`. Without that grant the outside-checkout deny refused the agent's reads of its own output, isolated or not. On an isolated run the rules are built before the sandbox account exists, so `sandbox-lifecycle.ts` refuses to start unless the account's home places its temp directory and both spill directories at the fixed paths the rules allow.

[[Setup and Configuration]] explains the effective-rule gate, run-attempt attachment access, and the narrow grant allowing bundled skills to read their own references outside the checkout.

## Persistence and honest outcomes

Cleanup declines a save when ownership remains unresolved, server quiescence is unconfirmed, or lease continuity is unverified. V2 release adds its directory and prompt-acknowledgment facts before publication. A decline maps to `declined-for-safety`, which the post-action hook honors rather than retrying with less evidence; see [[Session Persistence]].

The final invocation outcome distinguishes failure from `incomplete`: a useful artifact may exist while observation, ownership, process exit, or lease continuity could not be certified. Such runs receive no success reaction or dedup certificate. Known defects also veto brokered pushes and formal approvals. This preserves the distinction between observing no problem and proving completion.

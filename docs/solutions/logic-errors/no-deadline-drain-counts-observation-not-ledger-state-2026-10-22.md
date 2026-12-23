---
title: With timeout 0, drain waits on observed running work and exits on consecutive passes that observe nothing
date: 2026-10-22
last_updated: 2026-12-22
category: logic-errors
module: agent-execution
problem_type: logic_error
component: service_object
symptoms:
  - "timeout: 0 cancels owned background work as soon as the main session ends"
  - "Overflow recovery never runs under timeout: 0 because its remaining budget is negative"
  - "With no deadline, an entry that can never be confirmed keeps isDrainComplete() false, so cleanup never runs"
root_cause: logic_error
resolution_type: code_fix
severity: high
related_components:
  - runtime
tags:
  - drain
  - timeout-zero
  - ownership-ledger
  - observation
  - overflow-recovery
---

## Problem

`timeout: 0` means the Action sets no deadline of its own. The workflow's `timeout-minutes` or GitHub's job limit is then the only thing that stops the job. Two consumers of the input did not follow that. The drain budget floored to 0, so owned background work was cancelled the moment the main session returned. Overflow recovery computed a negative remaining budget and never ran. A drain with no deadline has a further hazard: an entry that can never be confirmed would hold the drain open forever, so cleanup (cache save, lock release, reply) would never run.

## Symptoms

- With `timeout: 0`, drain logs `Drain deadline reached — cancelling unsettled owned work; run reports incomplete` immediately after execution ends.
- `recoverFromContextOverflow` returns the original failure under `timeout: 0` without retrying.
- After the deadline fix, two kinds of entry stay `unknown` indefinitely: one whose server is dead, and one whose session is not a direct child of the parent. `drainUntilQuietV2` never returns.

## What Didn't Work

- **Counting passes where every unsettled entry is `unknown`.** One transient failure marks a live child `unknown`, and `reconcileLedgerOnce` never moves it back. The streak then counted a running child as unobservable, and drain cancelled live work after three passes.

## Solution

`reconcileLedgerOnce` returns what the pass observed as well as what it changed, through `ReconcileObservation` in `packages/runtime/src/agent/ledger-reconcile.ts`:

```ts
export interface ReconcileObservation {
  readonly liveTrackedSessionIds: ReadonlySet<string>
}
```

The set holds only unsettled entries whose session the pass saw as a live direct child of the parent. An `unknown` entry seen running stays `unknown` in the ledger, so this set is the only record that it is running.

`computeDrainDeadlineMs` in `src/harness/phases/execute.ts` treats a non-positive total as having no deadline:

```ts
if (totalTimeoutMs <= 0) return Number.POSITIVE_INFINITY
```

`drainUntilQuietV2` (`src/features/agent/drain-v2.ts`) counts only passes that observed nothing running. `reconcileOwnedWorkV2` (`src/features/agent/reconcile-v2.ts`) resolves `true` when the pass saw an unsettled entry still running (a live direct child or a listed shell), and `false` when it saw none of them or the pass failed or timed out:

```ts
const running = await reconcileOwnedWorkV2({client, ledger, directory, parentSessionId: rootSessionId, logger})
if (signal.aborted) break
if (!ledger.isDrainComplete()) {
  unobservablePasses = running ? 0 : unobservablePasses + 1
  if (!hasDeadline && unobservablePasses >= UNOBSERVABLE_PASSES_BEFORE_DRAIN_EXIT) {
    return {kind: 'unobservable', reason: 'owned work is unsettled and no reconcile pass could see it running'}
  }
  if (ledgerHoldsOnlyShells()) lookAtShells(await read(signal))
  else shellsAloneSince = null
  await abortableDelay(pollIntervalMs, signal)
  continue
}
```

When there is no deadline, the wait ends after `UNOBSERVABLE_PASSES_BEFORE_DRAIN_EXIT` (3) consecutive unobserved passes and returns `unobservable`. A directory that cannot be read gives up the same way after `UNREADABLE_READINGS_BEFORE_DRAIN_EXIT` (20) consecutive failed readings. The caller then stops the directory, reports it unconfirmed, and cleanup runs. With a finite deadline the deadline governs and the streak is ignored.

Running shells are the exception to waiting on observed work. When they are all that is left for `SHELL_GRACE_MS` (10 minutes), the drain expires, with or without a deadline. See [A background shell that never exits](background-shell-never-exits-holds-finished-run-to-deadline-2026-12-22.md).

Overflow recovery in `src/harness/phases/execute.ts` treats a non-positive `timeoutMs` as no deadline, and the recovery attempt keeps `timeoutMs: 0`.

## Why This Works

- A pass observes running work when a tracked, unsettled entry is a live direct child of the parent. That is a fact about the server at that moment and does not depend on earlier failures.
- A pass that fails, times out, or sees no tracked live child is the only evidence that the work cannot be waited on. A dead server fails every pass, and an entry that is not a child is never seen as a live child.
- Any pass that observes running work resets the streak, so transient failures never add up to an exit.
- After the exit, the caller stops the directory and reports it unconfirmed. That is accurate: drain does not claim the work finished.

## Prevention

- A rule that gives up waiting must use what the last pass observed, not ledger state: reconcile does not move an entry back, while `resume` can reopen a settled or unknown entry.
- Code that derives a budget from `timeoutMs` handles `0` itself. `computeDrainDeadlineMs` and overflow recovery each check `timeoutMs <= 0`, and `createExecutionDeadline`'s caller maps it to no deadline.
- Tests in `src/features/agent/drain-v2.test.ts`, under `with no Action deadline (timeout: 0)`:
  - `stops waiting on owned work that no pass can see running` pins the exit.
  - `keeps waiting on work that is observed running, and releases when it ends` pins the wait on observed work.
  - `puts no time cap on work that is observed running: it is still waited for past half an hour` pins the absent time cap for a running child session. Shells alone are capped: `ends as expired after ten minutes of a shell that is %s, and cancels nothing`.
- The `observation` group in `packages/runtime/src/agent/ledger-reconcile.test.ts` pins `liveTrackedSessionIds`.

## Related Issues

- #1906
- `docs/solutions/logic-errors/terminal-outcomes-must-survive-deadline-cleanup-2026-07-24.md`
- `docs/solutions/logic-errors/gateway-root-not-aborted-on-early-stop-2026-10-22.md`
- `docs/solutions/logic-errors/bound-and-guard-every-reconcile-pass-2026-10-22.md`

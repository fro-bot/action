---
title: "A background shell that never exits holds a finished run to its execution deadline"
date: 2026-12-22
category: logic-errors
module: agent-execution
problem_type: logic_error
component: background_job
symptoms:
  - "The agent's work is done in minutes, then the run waits for the execution deadline, logs 'Execution timeout reached' and fails with exit 130"
  - "'Execution deadline diagnostics' shows waitingOn: [\"owned-work-outstanding\"], rootTerminal: \"succeeded\", rootRunning: false, turnOwed: false"
  - "The same line shows one outstanding entry of kind \"shell\" and compaction.state: \"none\""
root_cause: logic_error
resolution_type: code_fix
severity: high
related_components:
  - runtime
tags:
  - opencode-v2
  - background-shell
  - execution-deadline
  - ownership-ledger
  - drain
  - job-cancel
  - false-success
  - bounded-wait
---

# A background shell that never exits holds a finished run to its execution deadline

## Problem

The completion poll (`pollForSessionCompletionObservationV2`) and the drain (`drainUntilQuietV2`) both wait for every ownership-ledger entry to settle. A shell that is still running never settles, and nothing bounded that wait. One hung background command therefore held a run whose root had already succeeded.

## Symptoms

- Three fro-bot/.github runs (48894616820, 48920438571, 49163963174) finished their work in minutes, waited about 40 minutes for the 45-minute deadline and failed with exit 130.
- The deadline diagnostics named one outstanding shell, with the root succeeded and not running, no turn owed and no compaction.
- The hung command was a `gh` read of a project board. Why it hung is not known.

## What Didn't Work

- **Settling the shell and accepting the root's earlier result.** This can report a false success. In run 48920438571 the root had ended its turn to wait for the shell, before it wrote anything. The root has to be woken, not only released.
- **Using the stop path from the poll.** `stopAndConfirmQuietV2` interrupts the root, so no later turn can finish the work.
- **Giving the drain the same cancel-and-wait sequence as the poll.** The second set of clocks, notices and requests raced with new turns, new shells and shutdown. The drain already has a stop path to expire into.
- **Acting on facts read before an `await`.** A ledger snapshot, a cached root success or a pending delete can be out of date by the time it is used. A late delete could stop a shell that a newer turn needs.

## Solution

`SHELL_GRACE_MS` (10 minutes, `src/features/agent/shell-grace-v2.ts`) bounds a wait that only background shells hold. It matches OpenCode's cap on foreground commands, which leaves room for a root that stops to wait on a slow build or test.

**In the poll** (`boundShellWait` in `src/features/agent/session-poll-v2.ts`), the clock runs only while all of these hold:

```ts
  const onlyShells =
    !tracker.streamBlind &&
    tracker.rootTerminal?.kind === 'succeeded' &&
    !isNoticeTurnOwed(tracker) &&
    shellIds.length === open.length
```

- When the grace ends, `cancelJob` cancels each shell's job through `POST /api/experimental/job/:id/cancel`. The job id is the shell id. Without `quiet`, OpenCode sends the owning session a `cancelled` notice, which wakes it for one more turn. The run ends on that turn.
- `holdsShell` in `src/features/agent/reconcile-v2.ts` keeps reconciliation from settling a cancelled shell for `SHELL_CANCEL_NOTICE_MS` (30 seconds).
- If no notice arrives in that time and the conditions still hold, the shell is deleted and settled. The run can then complete on the earlier root result. This is the fallback.
- An unseen shell restarts the clock. A new root turn restarts it and clears earlier cancels.

**In the drain** (`src/features/agent/drain-v2.ts`), nothing is cancelled. When readings of the directory and the live ledger show only running shells for the grace, one fresh reading decides, and the drain expires into the existing stop path. The run is then incomplete, as after any expired drain. A new shell does not restart this clock; other work does.

A subagent's shell notifies the subagent, not the root. The attempt can complete before the turns that follow. The drain covers those turns, and `mergeObservedTurn` counts the root's last one.

**Not covered:** after the event stream is lost, the poll cancels nothing, because the root's state can no longer be trusted. The execution deadline then bounds the wait. With `timeout: 0` there is no deadline, so only the job's own limit does.

## Why This Works

A cancel without `quiet` ends the shell and tells its owner, so the model finishes with that knowledge. A queued notice marks a turn as owed, which blocks completion on the old result.

The 30-second hold closes a race. Reconciliation can get a 404 for the cancelled shell before its notice reaches the event stream. Settling at that moment would complete the run on the old result.

A clock is valid only while the facts that started it are still true, so both waits check them again at the point of action.

## Prevention

Check a change to either wait against these rules. The tests are in `src/features/agent/` unless a path is given.

- **A bounded wait wakes the owner before it gives up.** `retry-v2.test.ts`: `is cancelled after ten minutes, and the run completes on the turn its notice starts`.
- **A shell that is gone does not prove its notice arrived.** `retry-v2.test.ts`: `does not complete early when one of two cancelled shells reports first`.
- **Any other outstanding work stops the clock.** `session-poll-v2.test.ts`: `does not start while a subagent entry is outstanding, and starts when it settles`.
- **A new root turn clears the clock and earlier cancels.** `session-poll-v2.test.ts`: `restarts when a whole turn ran between two looks`.
- **A lost stream permits no cancel and no delete.** `session-poll-v2.test.ts`: `cancels nothing once the event stream is lost` and `after a failed cancel, deletes nothing once the event stream is lost`.
- **State is read again after an `await`.** `session-poll-v2.test.ts`: `looks again at the ledger after a delete, so a child adopted meanwhile keeps the other shells`. `drain-v2.test.ts`: `checks the ledger again after the confirming reading answers`.
- **The drain decides on a reading that starts after the grace.** `drain-v2.test.ts`: `decides on a reading that starts after the grace, not on one held open across it`.
- **Every directory reading counts toward the give-up limit,** not only the stability gate's. `drain-v2.test.ts`: `counts an unreadable confirming read toward the same limit`.
- **The cancel behavior is checked against a real server.** `src/harness/phases/execute-v2.integration.test.ts` covers a shell owned by the root, one owned by a subagent and one first seen in the drain. These run only with `FRO_BOT_OPENCODE_V2_BIN` set. The cancel route is experimental, so run them on every OpenCode pin change.

## Related Issues

- #2689 (the hang), #2714 (the fix).
- [With timeout 0, drain waits on observed running work](no-deadline-drain-counts-observation-not-ledger-state-2026-10-22.md): when a drain with no deadline gives up.
- [A run that never ends after the final message](../workflow-issues/run-hang-after-final-message-deadline-diagnostics-2026-11-27.md): the same symptom with the root still running. #2376 tracks that hang.
- [Every reconcile pass needs a bound, a signal and a guarded ledger](bound-and-guard-every-reconcile-pass-2026-10-22.md): the limits on each reconcile request.
- [A failed resume leaves a reopened child with no report](failed-resume-leaves-a-reopened-child-with-no-report-2026-11-27.md): another ledger entry that waits for an event that may never arrive.
- [Promise.race bounds the await, not the subprocess](../best-practices/promise-race-bounds-await-not-subprocess-2026-07-30.md): ending a wait does not stop the work.

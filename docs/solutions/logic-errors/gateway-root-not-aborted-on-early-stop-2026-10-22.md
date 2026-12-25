---
title: An early gateway stop must stop the server-side work and confirm it before releasing the lock and slot
date: 2026-10-22
last_updated: 2026-12-24
category: logic-errors
module: gateway
problem_type: logic_error
component: service_object
symptoms:
  - "After a timeout, inactivity, stream end or operator cancel, the root session keeps running tools in the checkout"
  - "The next run takes the repo lock while the previous root is still writing to the same checkout"
  - "An event-stream rejection releases the lock without stopping the root"
root_cause: logic_error
resolution_type: code_fix
severity: high
related_components:
  - runtime
tags:
  - per-run-server
  - session-abort
  - promptasync
  - quiescence
  - quarantine
  - fail-safe
---

## Problem

A prompt runs in server scope, not in the scope of the request that sent it. Closing the event stream, dropping the client or releasing the run therefore does not stop it. On an early stop with an empty or absent ownership ledger, the gateway released the repo lock and slot without aborting the root. The root went on writing to the checkout while the next run took the lock.

In #1889, an operator cancel was followed by 11 more minutes of writes. Every later launch was then refused with the dashboard error "Checkout refused: uncommitted changes".

## Symptoms

- The wall-clock timeout, inactivity, the stream ending, operator cancel, and an abort during or after `promptAsync` all released while the root could still be running.
- An error from the event loop that was not a `RunCoreError` (a rejected stream, or a throw in the loop body) escaped the run core raw, and the caller released without stopping anything.
- For a cancel, the gateway logged `run-core: stream ended due to timeout signal` and then `run: execution aborted by operator cancel`. No line shows the session being stopped.

## What Didn't Work

- **Trusting absence from the live set.** The first version of this fix confirmed the root stopped once it was absent from `session.status`. A live probe on OpenCode 1.19.0 seemed to support that: aborts sent 0 ms and about 500 ms after the `204` were honoured. Later probes on a cold server showed the static reading was right after all: an abort sent before the prompt's runner exists returns `true` and does nothing (no tombstone, no pending-prompt token), because preparation (agent and skill discovery, provider state, the `chat.message` hook) runs before the runner is registered. The prompt then starts 0.8–2.5 s later. Absence from status held in that window, so the barrier released the lock and slot and the prompt ran in a checkout the next run owned (#1958). The earlier probes had warm servers.
- **Trusting a terminal reply while background work is open.** A completed reply to the latest user message rules out the turns that exist. It says nothing about a turn that is not saved yet. When a background child finishes, or is cancelled by the barrier's own abort, OpenCode injects a notice turn into the root; that turn runs the same preparation as any prompt (agent and skill discovery, provider state, the `chat.message` hook) before its user message is stored and its runner registers. In that window the root is absent, the last message is the completed reply to the earlier turn, and every streamed id is present. A stop with background work open therefore never confirms the root: it is quarantined, and the root watch aborts every busy observation for the whole hold.
- **Treating session idle as terminal.** Idle also means "not started yet", and `session.status` has no "preparing" state, so absence proves nothing. A reply, a ledger entry or an interrupt's `{interrupted: false}` is no proof either, because each can predate a turn the server has not stored yet. No session-level signal proves that nothing will run; ending the server process does.

## Solution

Every run has its own OpenCode server, and every way out of the run stops it before any terminal write (`packages/gateway/src/execute/run.ts`):

```ts
try {
  await runServer.start(effectiveSignal)
  await runOpenCodeCoreV2({client, signal: effectiveSignal, …})
} finally {
  serverStop = await runServer.stop() // returns once the workspace has seen the process exit, or cannot
}
```

That one `finally` covers the wall-clock and operator-cancel timeouts, gateway shutdown, inactivity and drain timeout, a lost stream, an unexpected event-loop error, a failed subscribe or prompt, and a provider failure. There is no fast path: the ledger and the root's last frame are not consulted.

The lock and slot are released only after a confirmed stop. An unconfirmed one (`exit-unconfirmed`, or a workspace that cannot be reached) goes into the quarantine hold, which keeps asking for the stop. A run whose process died with the gateway is stopped by its run id, from the lock or run record, by startup recovery, the sweep, a lease takeover or `force-release-lock`.

A stop is final for its run id: the workspace refuses a later start for it, so a delayed start cannot create a server after the lock is gone.

A successful run is different: it is admitted only once its directory has stayed quiet (`drain-completion-v2.ts`), so background work is waited for rather than killed.

## Why This Works

- A confirmed stop is an observed process exit, not a request. It covers a prompt the server has not stored yet, which an abort cannot reach and no session listing shows.
- A server that had already exited answers `exited`, which counts as stopped, so a dead server does not hold the repository.
- An unconfirmed stop keeps the lock. This is the intended fail-safe direction.

## Prevention

- Do not add a path that releases the lock or writes a terminal record without `runServer.stop()`, and do not treat an abort, an idle session or an absent session as proof that work has stopped.
- `packages/gateway/src/execute/run.server.test.ts` pins the order (the lock stays held while the stop is unanswered) and the unconfirmed-stop hold; `scripts/gateway-workspace-server.e2e.test.ts` runs cancel, server death and gateway restart against the real binary.
- Judge any claim about what an abort does on a COLD server: a warm one can honour an abort that a cold one silently drops.

## Related Issues

- #1906 (fix) and #1889 (an operator cancel kept writing to the checkout)
- `docs/solutions/logic-errors/submission-failure-does-not-prove-the-work-never-started-2026-08-08.md`
- `docs/solutions/logic-errors/abortsignal-any-reason-classification-race-2026-07-03.md`

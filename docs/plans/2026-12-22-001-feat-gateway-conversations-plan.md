---
title: "feat: Make Discord threads and OpenCode sessions one conversation"
type: feat
status: active
date: 2026-12-22
origin: docs/brainstorms/2026-12-22-gateway-conversations-requirements.md
---

# feat: Make Discord threads and OpenCode sessions one conversation

## Overview

A Discord thread and an OpenCode session become the same thing. A mention in a bound channel creates a session and its thread. A mention in the thread resumes the session, also after a restart or a move to a new server. The web follows the same model.

The gateway adopts the Action's storage model. Each bound channel has one `opencode.db` with all of its repository's sessions. The database is restored from S3 when a turn starts and saved when the turn ends.

---

## Problem Frame

The gateway answers one mention at a time and remembers nothing. It ignores every message inside a thread, creates a new session for each mention, and deletes the session database each time OpenCode starts. The Action already keeps one database per repository in S3 (see origin: `docs/brainstorms/2026-12-22-gateway-conversations-requirements.md`).

---

## Requirements Trace

| Requirements | What they ask for | Units |
| --- | --- | --- |
| R1, R2, R3 | One session per thread; typed mentions resume it; permission is checked each time | U6 |
| R4 | A thread without a session becomes one, with its name and earlier messages | U8 |
| R7, R8 | Waiting mentions join, carry sender names, and are reported if they never run | U7 |
| R9, R10, R11, R12, R22 | One database per channel, saved each turn, never overwritten by older data, never silently replaced | U2, U4, U5, U9 |
| R13 | Only the conversation carries over; no provider key is stored | U1, U4 |
| R16, R17, R18 | Interrupted runs don't resume; cancelled sessions stay usable; "always allow" lasts one run | U3, U5, U6 |
| R19, R20, R21 | Say when context was dropped; edit in a separate copy; say when files are gone | U9 |
| R23 | The web lists, starts and resumes the same sessions | U10, U11 |

R14 and R15 (thread names) are built separately on `feat/discord-thread-titles`. R5 and R6 (passing a mention to a running session) get their own plan. Until then a mention during a run becomes the next turn.

---

## Scope Boundaries

- Threads in one channel take turns, because they share one checkout. Nothing here prevents running them side by side later.
- The channel's database is separate from the Action's database for the same repository.
- OpenCode does not keep running between turns.
- No attachments, and no channel messages above a mention that starts a new thread.

### Deferred to Separate Tasks

- Passing a mention to a running session (R5, R6): its own plan after this one. It needs the `DELETE /api/session/:id/inbox/:inboxID` route, because an unread message left behind by a cancelled run would keep the workspace busy.
- The dashboard pages for R23: `fro-bot/dashboard`, after U11 defines the contract.
- The Message Content setting: `marcusrbrown/infra` and the Discord developer portal.

---

## Context & Research

### Measurements

Taken in the workspace image with OpenCode 2.6.6, in a Linux VM on a Mac, without S3 transfer:

|                                                               | New channel | 10 MB  | 100 MB | 300 MB |
| ------------------------------------------------------------- | ----------- | ------ | ------ | ------ |
| Server start to first prompt accepted, with the database copy | 2.1 s       | 1.9 s  | 2.5 s  | 4.8 s  |
| Shutdown with a turn in progress                              | 0.25 s      | 0.12 s | 0.15 s | 0.44 s |

Three servers used about 1.25 GB together. Started at the same moment, each took about 6 s to be ready. The plugin check (0.6 to 0.8 s) is the largest fixed cost.

### What the real binary showed

- A session id chosen by the caller, such as `ses_discord_<thread id>`, behaves like a generated one: turns, tools, subagents, titles, listing, paging, deletion and a restart on a copied database. A missing id returns 404. After a delete, the same id starts clean.
- After a restart, a second session finds and reads the first with the installed `session_*` tools.
- A message left unread by a killed run is delivered on the next prompt, even after `clearHeldClaims`. Deleting its `session_inbox` rows prevents that.
- With a key supplied as a file, the key does not appear in the checkpointed database.
- Deleting sessions does not shrink the file. `VACUUM` on 300 MB took 6 s.

### Relevant Code and Patterns

- Storage: `packages/runtime/src/object-store/content-sync.ts` (`syncSessionsFromStore`, `syncSessionsToStore`, `SessionStoreBase`), `s3-adapter.ts`, `key-builder.ts`.
- Action equivalents: `src/services/cache/checkpoint.ts`, `src/services/cache/integrity.ts`, `src/harness/phases/prune-v2.ts`, `src/services/setup/credential-files-v2.ts`.
- Workspace server: `apps/workspace-agent/src/opencode-server-v2.ts`, `opencode-proxy-v2.ts`, `main.ts`, `server.ts`.
- Gateway runs: `packages/gateway/src/execute/run.ts`, `run-core-v2.ts`, `recovery.ts`, `stranded-run-sweep.ts`, `repo-quiescence-v2.ts`, `queue.ts`.
- Entry points: `packages/gateway/src/discord/mentions.ts`, `packages/gateway/src/web/operator/launch-route.ts`.

### Institutional Learnings

- `docs/solutions/logic-errors/thread-id-persistence-gap-in-run-state-2026-07-03.md`: a thread id was stored empty and never filled in, and test fakes hid it. Test the real write.
- `docs/plans/2026-09-14-001-feat-background-subagent-ownership-plan.md`, recorded active: a resumed session's old children must not be adopted by the new run.
- `docs/solutions/best-practices/gateway-opencode-mention-loop-best-practices-2026-05-30.md`: the proxy allows only listed routes, and a lost lease does not prove that nobody is writing.

---

## Prior-Art Survey

```json
{
  "schema_version": 2,
  "verdict": "extend",
  "scope": "packages/runtime/src, packages/gateway/src, apps/workspace-agent/src, src/harness, src/services",
  "freshness": {"vcs_reference": "ba646c23413b20333fa06ab0471b097a28ef3ce7"},
  "budget": {"max_search_passes": 3, "max_candidate_inspections": 16, "exhausted": false},
  "candidates": [
    {
      "path_or_symbol": "packages/runtime/src/object-store/content-sync.ts",
      "description": "Restores and conditionally uploads sessions-v2 opencode.db per identity and repository",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/runtime/src/object-store/s3-adapter.ts#createS3Adapter",
      "description": "File upload and download with ETag conditions",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/runtime/src/object-store/key-builder.ts#buildObjectStoreKey",
      "description": "Object keys per identity, repository and content type",
      "disposition": "reuse"
    },
    {
      "path_or_symbol": "packages/runtime/src/agent/held-claims-v2.ts#clearHeldClaims",
      "description": "Clears execution claims and background job rows in a stopped database",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/services/cache/checkpoint.ts#checkpointDatabase",
      "description": "Checkpoints a stopped session database before it is stored",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/harness/phases/prune-v2.ts#pruneSessionsV2",
      "description": "Applies session retention through a live server",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/services/setup/credential-files-v2.ts#writeCredentialFilesV2",
      "description": "Writes provider keys to private files that OpenCode config references",
      "disposition": "extend"
    },
    {
      "path_or_symbol": "src/harness/phases/session-v2.ts#resolveSessionForLogicalKeyV2",
      "description": "Finds a session by a title built from a GitHub event",
      "disposition": "insufficient",
      "insufficiency_reason": "Matches titles, which Discord threads need for people"
    }
  ]
}
```

---

## Key Technical Decisions

- **One server per turn, per repository.** The workspace starts OpenCode after the gateway holds the repository lock, on that repository's restored database, and stops it when the turn ends. OpenCode supports one database per process, so this is what keeps channels apart. It also gives every save a stopped database, as in the Action.
- **Requests are routed by run id.** The gateway sends it with every request, and the proxy uses it to pick the server. A request from an earlier run never reaches a newer server.
- **S3 is the only lasting copy.** Each turn starts from S3, and the working copy is deleted afterwards. A crash loses that turn from the conversation and nothing older. This needs no rules for deciding whether a local copy is newer.
- **The database travels with the start and stop calls.** The gateway streams it to the workspace when it starts a server and receives it back when it stops one. The gateway keeps the S3 credentials, and production needs no new volume. If the stop response is lost, that turn is not saved, and the thread is told.
- **Clean once, before saving.** Unread messages, claims and background jobs are removed from the stopped database before upload. Restored copies are therefore always clean.
- **Provider keys come from files.** They never enter the database, so nothing has to be removed from it.
- **A thread and its session share an identity.** The session's id is `ses_discord_<thread id>`. Finding it is one request, no record links the two, and one thread cannot get a second session.
- **One waiting line per channel.** Web runs join the bound channel's existing queue. Today they use their own, so the second run is refused. A repository has exactly one bound channel, so this also makes one line per repository.
- **The web reads the thread.** A list of sessions is the channel's threads that the bot has joined, and a session's history is the thread's messages, starting with the message that opened it. This needs no running server and no second copy. It is the Discord conversation, not everything the model saw.

---

## Open Questions

### Resolved During Planning

- Can a session find other sessions in its repository? Yes, with tools the workspace already installs, once the database is kept and sessions are created in the same checkout directory.
- Does anything have to look up a thread's session? No. The id is made from the thread's id.
- Do three servers fit? Yes, at about 1.25 GB in the measurement. Production memory still has to be checked.

### Deferred to Implementation

- Whether pruned databases are worth compacting with `VACUUM`. Record database size and transfer time first.

---

## High-Level Technical Design

> _This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce._

```mermaid
sequenceDiagram
  participant D as Discord or web
  participant G as Gateway
  participant S as S3
  participant W as Workspace
  D->>G: mention in a channel or thread
  G->>G: wait in the repository's line, take the lock
  G->>S: download opencode.db and its ETag
  G->>W: start(repository, run) with the database
  G->>W: open the thread's session or create it, then prompt
  W-->>G: events
  G-->>D: reply in the thread
  G->>W: wait until quiet, prune, stop
  W-->>G: cleaned and checked opencode.db
  G->>S: upload if the ETag is unchanged
  G->>G: release the lock
```

| Situation | Database | What the thread is told |
| --- | --- | --- |
| Turn finished, failed or cancelled, and everything stopped | Saved | The reply, or the failure |
| Save failed or refused | Older copy stays | The reply, and that this turn was not saved |
| Run could not be confirmed stopped | Not saved | The existing message, and that this turn was not saved |
| Gateway or workspace restarted during the turn | Working copy deleted | The run was interrupted, and the last turn may not have been saved |
| S3 cannot be read | Nothing starts | The conversation cannot be read right now |
| Stored copy is damaged | Nothing starts | The channel's conversations are damaged and the operator has to repair them |

---

## Implementation Units

### Phase 1: Keys from files

- [ ] **U1. Supply provider keys from files in the workspace**

**Goal:** The workspace stops writing provider keys to the session database.

**Requirements:** R13

**Dependencies:** None

**Files:**

- Modify: `apps/workspace-agent/src/opencode-credentials-v2.ts`, `apps/workspace-agent/src/opencode-server-v2.ts`
- Move to `packages/runtime/src/agent/`: the shared parts of `src/services/setup/credential-files-v2.ts` and the key-file merge in `src/services/setup/ci-config-v2.ts`
- Modify: `deploy/README.md`
- Test: `apps/workspace-agent/src/opencode-server-v2.integration.test.ts`, the moved files' tests, the credential smoke in `.github/workflows/ci.yaml`

**Approach:**

- Write one private file per provider for each server start, and reference it from the generated config. Remove it when the server stops.
- An existing integration test already proves this path on the real binary.

**Test scenarios:**

- Happy path: a configured key reaches the provider, and the `credential` table has no rows.
- Edge case: two providers each get their own file and keep their other options.
- Error path: a malformed key blob fails the start with the existing error, without printing the key.
- Integration: after a real turn, the key's bytes appear nowhere in the database files.

**Verification:** Existing deployments keep working with no change to their secrets.

### Phase 2: One server per turn

- [ ] **U2. Start and stop OpenCode per turn in the workspace**

**Goal:** The workspace runs one server per active repository, on request.

**Requirements:** R9, R22

**Dependencies:** U1

**Files:**

- Modify: `apps/workspace-agent/src/main.ts`, `opencode-server-v2.ts`, `opencode-proxy-v2.ts`, `opencode-instance-v2.ts`, `server.ts`
- Test: the matching `*.test.ts` files, `opencode-server-v2.integration.test.ts`

**Approach:**

- Add authenticated start and stop operations that take the repository and run id. Start runs the existing checks. Stop confirms that the process has exited. U4 adds the database to both.
- Replace the start-at-boot supervisor. A crashed server fails its run and is not restarted.
- Each run has its own database directory. Starting one run never touches another's.
- Readiness means that the workspace can accept a start.

**Test scenarios:**

- Happy path: two repositories run at once, and neither lists the other's sessions.
- Edge case: a second start for the same run does not start a second server.
- Error path: a request with an earlier run id is refused after a new server starts for that repository.
- Error path: a server that crashes during a turn is reported, and a new start works.
- Integration: container shutdown stops every server.

**Verification:** No OpenCode process runs when no turn is active.

- [ ] **U3. Use per-turn servers from the gateway, and stop abandoned ones**

**Goal:** Each run starts its server after taking the lock and stops it before releasing the lock.

**Requirements:** R16, R17

**Dependencies:** U2

**Files:**

- Modify: `packages/gateway/src/execute/run.ts`, `repo-quiescence-v2.ts`, `recovery.ts`, `stranded-run-sweep.ts`, `packages/gateway/src/workspace-api/client.ts`
- Test: `run.lifecycle.test.ts`, `recovery*.test.ts`, `stranded-run-sweep*.test.ts`, `run-core-v2.e2e.test.ts`

**Approach:**

- Every request of a run carries its run id, including the event stream, approvals and cancel.
- After a gateway-only restart, recovery stops the old run's server by the run id in its record, confirms the exit, and then posts the interruption notice. Today it waits for the old run to go quiet.
- No server for a repository counts as quiet. An unreachable workspace does not.

**Test scenarios:**

- Happy path: a run starts, answers and leaves no server behind.
- Error path: a start that fails releases the lock and reports a readable reason.
- Integration: the gateway restarts while a run is working; the old server is stopped, the thread is told once, and the next run starts.
- Integration: stopping an old run never stops a newer one for the same repository.

**Verification:** Behavior in Discord is unchanged except for the start delay.

### Phase 3: Keep the database

- [ ] **U4. Prepare a stopped database for saving**

**Goal:** The workspace returns a clean, checked `opencode.db` when it stops a server, and starts a server on one it is given.

**Requirements:** R9, R11, R13

**Dependencies:** U2

**Files:**

- Move to `packages/runtime/src/session/`: `src/harness/phases/prune-v2.ts`
- Modify: `packages/runtime/src/agent/held-claims-v2.ts`, `apps/workspace-agent/src/opencode-server-v2.ts`, `apps/workspace-agent/src/server.ts`, `packages/gateway/src/workspace-api/client.ts`
- Test: the moved test, `held-claims-v2.test.ts`, `server.test.ts`, `opencode-server-v2.integration.test.ts`

**Approach:**

- Prune with the Action's defaults while the server is still up. Then stop it and extend `clearHeldClaims` to also remove unread messages, wake flags and job rows. Closing that connection checkpoints the database; fail the save if a non-empty write-ahead log remains.
- Stream the file in the start request and the stop response, to and from disk, with a size limit and a length check.
- Run SQLite as the agent's user, and open files on its side without following links, using `packages/runtime/src/shared/safe-read.ts`.
- A missing or empty database is fine for a new channel, but not for one that was restored.

**Test scenarios:**

- Happy path: two sessions with tool calls survive stop, save, restore and start, and each can read the other.
- Edge case: a killed turn with an unread message; after cleaning, the next prompt does not deliver it.
- Edge case: 51 old sessions; one is removed with its children.
- Error path: a transfer cut short is refused on either side, and a file that is not a readable database is reported as damaged.
- Error path: a symlink in place of the database is refused.

**Verification:** The saved file opens in a fresh server with nothing running.

- [ ] **U5. Restore from and save to S3 under the repository lock**

**Goal:** Every turn starts from the stored database and ends by saving it.

**Requirements:** R9, R10, R12, R17

**Dependencies:** U3, U4

**Files:**

- Create: `packages/gateway/src/execute/session-store.ts` and its test
- Modify: `packages/gateway/src/execute/run.ts`, `packages/runtime/src/coordination/heartbeat.ts`
- Test: `run.lifecycle.test.ts`, `packages/runtime/src/object-store/content-sync.test.ts`

**Approach:**

- Reuse `syncSessionsFromStore` and `syncSessionsToStore` with the gateway's identity. Always pass what the restore found: its ETag, or "create only" when nothing was stored. An unconditional upload is then impossible.
- Tell apart "nothing stored yet", "cannot read" and "damaged". Only the first starts empty.
- Save only when the lock is still held, the run is confirmed stopped, and the restore succeeded. Keep renewing the lock until the upload ends.
- Post the reply before saving. Report a failed save in the thread.
- Log the database size, restore time and save time.

**Test scenarios:**

- Happy path: a new channel saves its first database; the next turn restores it.
- Error path: S3 is unreachable at the start; nothing runs, and the next mention works once it is back.
- Error path: another writer changed the object; the upload is refused, the newer copy stays, and the thread is told.
- Error path: the lock is lost before the upload starts; nothing is uploaded. If it is lost during the upload, the condition still protects a newer copy.
- Integration: a cancelled run is saved, and its session answers the next prompt.
- Integration: a web run saves to the same database as a Discord run.

**Verification:** A redeploy to an empty server keeps every channel's sessions.

### Phase 4: Threads are sessions

- [ ] **U6. Resume a thread's session**

**Goal:** A typed mention in a thread continues its session.

**Requirements:** R1, R2, R3, R17, R18

**Dependencies:** U5

**Files:**

- Modify: `packages/gateway/src/discord/mentions.ts`, `packages/gateway/src/program.ts`, `packages/gateway/src/execute/run.ts`, `packages/gateway/src/execute/run-core-v2.ts`, `packages/runtime/src/agent/remote-client-v2.ts`
- Test: `mentions.test.ts`, `run.admission.test.ts`, `run-core-v2*.test.ts`, `run-core-v2.e2e.test.ts`

**Approach:**

- In a thread, look up the parent channel's binding, and check permission as for a channel mention.
- In a thread, accept only a mention typed in the message. Reply pings, `@everyone` and role pings do nothing there. Mentions in a channel are recognized as today.
- Read the session by the id made from the thread's id. A 404 means the thread has none (U8). Any other failure is an error, not "no session".
- The run core takes an existing root session or creates one. Its ledger starts empty either way.
- Record the thread id in the run record when the mention is accepted.

**Test scenarios:**

- Happy path: "now add tests" in a thread sends the model the earlier turns.
- Edge case: a reply that only pings the bot starts nothing.
- Edge case: two mentions in a new thread, close together, end up in one session.
- Error path: someone without permission is refused in the thread as in the channel.
- Integration: a resumed session with old child sessions finishes without waiting for them.
- Integration: the stored run record holds the real thread id, read back from the store.
- Integration: "always allow" in one turn is asked again in the next.

**Verification:** A conversation continues after both containers are recreated.

- [ ] **U7. Wait in one line per repository**

**Goal:** Mentions and web runs wait for each other, mentions in a waiting thread join, and the thread hears about a message that never ran.

**Requirements:** R7, R8

**Dependencies:** U6

**Files:**

- Modify: `packages/gateway/src/web/operator/launch-route.ts`, `packages/gateway/src/execute/queue.ts`, `run.ts`, `prompt.ts`, `recovery.ts`, `packages/gateway/src/discord/commands/cancel-target.ts`, `packages/gateway/src/discord/commands/fro-bot.ts`
- Test: `run.queueing.test.ts`, `queue.test.ts`, `prompt.test.ts`, `recovery*.test.ts`

**Approach:**

- Launch web runs with the binding's channel id instead of `web:owner/repo`. The existing queue and limit then cover both surfaces.
- A mention in a thread that is already waiting is added to the waiting turn. Each message is labelled with its sender's name.
- A channel mention gets its thread when it is accepted, so a waiting request has a place for notices.
- Save the run record with its thread id before acknowledging a waiting mention. After a gateway restart, each waiting thread is told that its message was not run.
- When a run is cancelled or the workspace restarts, drop what waits in the same thread and say so. Other threads keep their place.
- Check the thread again before running. Drop the turn if the thread was deleted or locked.

**Test scenarios:**

- Happy path: a mention during a web run waits and then runs.
- Happy path: three mentions from two people in a waiting thread arrive as one labelled turn, in order.
- Edge case: `/fro-bot cancel` and `/fro-bot clear-queue` work inside a thread.
- Error path: the gateway restarts with two threads waiting; both are told, and nothing runs. The test reads the real stored records.
- Error path: a run is cancelled while a mention waits in its thread; the mention does not run, and the thread is told.
- Error path: the thread is deleted while waiting; the turn is dropped and the line moves on.

**Verification:** No request is refused because the repository is busy, unless the line is full.

- [ ] **U8. Turn an existing thread into a session**

**Goal:** A mention in a thread without a session makes that thread the session.

**Requirements:** R4

**Dependencies:** U6

**Files:**

- Create: `packages/gateway/src/discord/thread-history.ts` and its test
- Modify: `packages/gateway/src/execute/run.ts`, `packages/gateway/src/execute/prompt.ts`, `packages/gateway/src/discord/io.ts`, `deploy/README.md`
- Test: `prompt.test.ts`, `run.admission.test.ts`

**Approach:**

- Create the session with the thread's name as its title, so OpenCode does not generate another. Leave the thread's name alone.
- Put the thread's earlier messages before the request, oldest first, each with its sender's name. Include the channel message that opened the thread, which Discord stores outside it. Mark them as context, not instructions.
- If the bot started the thread, say that its session is gone and that the bot is starting again from the thread's messages. This covers retention, a first turn that was never saved, and a conversation that outgrew the model.
- Bound the history by message count and total size, keep the newest, and say in the prompt when older ones were left out.
- Discord returns empty text for messages that don't mention the bot unless Message Content is enabled. When that happens, still start the session, and say which part could not be read.

**Test scenarios:**

- Happy path: people discuss a bug, then "@fro-bot fix this"; the prompt holds the discussion, and the session has the thread's name.
- Edge case: a thread whose session was removed by retention becomes a new session from its messages, and the thread is told.
- Edge case: the gateway restarted during a thread's first turn; the next mention starts from the original request.
- Edge case: a very long thread keeps its newest messages and says that older ones are missing.
- Error path: Message Content is off; the session starts and the thread is told.
- Error path: the history cannot be read; the bot says so and still answers.

**Verification:** The next mention in that thread resumes the same session.

- [ ] **U9. Tell the agent and the thread what they need to know**

**Goal:** The agent finds other sessions, works in its own copy, and the thread hears about dropped context.

**Requirements:** R19, R20, R21, R22

**Dependencies:** U6

**Files:**

- Modify: `packages/gateway/src/execute/prompt.ts`, `packages/gateway/src/execute/run-core-v2.ts`, `packages/runtime/src/agent/event-v2.ts`, `packages/runtime/src/agent/workspace-config-v2.ts`
- Test: `prompt.test.ts`, `run-core-v2.test.ts`, `event-v2.test.ts`, `workspace-config-v2.test.ts`

**Approach:**

- Add short guidance: use the session tools to find earlier work in this repository; edit in a separate copy, not with `git worktree add`; say so if files from earlier in the conversation are gone.
- Give the copies a fixed scratch directory outside the repositories volume, and allow it through the existing `allowedExternalDirectories`. The copies go away with the container.
- Post one line in the thread when OpenCode compacts the conversation. If a session can no longer fit the model at all, delete it, so that the next mention starts again from the thread's messages (U8).

**Test scenarios:**

- Happy path: a second thread answers a question about the first, using the session tools.
- Edge case: a run that left a separate copy behind does not make the next run fail the checkout check.
- Error path: a session that cannot be compacted fails once with a readable message, and the next mention in the thread works.

**Verification:** The guidance stays under ten lines.

### Phase 5: The web

- [ ] **U10. Start and resume sessions from the web**

**Goal:** A web run is a turn in a thread, visible on both sides.

**Requirements:** R23

**Dependencies:** U6, U7

**Files:**

- Modify: `packages/gateway/src/web/operator/launch-route.ts`, `web-sinks.ts`, `packages/gateway/src/program.ts`, `packages/gateway/src/execute/run.ts`
- Test: `launch-route.test.ts`, `run.lifecycle.test.ts`

**Approach:**

- Without a thread id, open a thread in the bound channel. With one, resume it, after checking that it belongs to that channel.
- Post the web prompt in the thread with the operator's GitHub login. The reply goes to the thread and to the web stream.
- Approvals and questions appear on both sides, and the first answer wins, as for Discord runs today.
- Refuse a launch with a clear error while Discord is not connected.

**Test scenarios:**

- Happy path: a web launch creates a thread, and a mention in it resumes the same session.
- Happy path: a web launch with a thread id continues a session that began in Discord.
- Edge case: repeating a launch with the same key opens one thread.
- Error path: a thread id from another channel gets the same answer as an unknown one.
- Integration: an approval raised by a web run can be answered in Discord.

**Verification:** Every web run has a thread.

- [ ] **U11. Show a channel's sessions and their history on the web**

**Goal:** The operator contract covers listing sessions and reading one.

**Requirements:** R23

**Dependencies:** U10

**Files:**

- Modify: `packages/gateway/src/operator-contract/` (routes, types, version), `packages/gateway/src/web/`
- Test: `routes.test.ts`, `server.test.ts`, `operator-route-smoke.ts`

**Approach:**

- Add a route that lists the bound channel's threads that the bot has joined, with name and last activity, and one that returns a page of a thread's messages. Both use the existing repository access check. The second also checks that the thread belongs to that channel.
- Add the thread id to the launch request, its response and the run list.
- This is an additive contract change. The gateway and the dashboard deploy together, because the stream requires equal versions.

**Test scenarios:**

- Happy path: the list shows open and archived threads, newest first, and leaves out a thread where nobody mentioned the bot.
- Edge case: a channel with more threads than one page can be paged.
- Error path: an unbound or denied repository, or a thread from another channel, gives the same 404 as today.
- Error path: Discord is unavailable; the route says so and does not return an empty list.

**Verification:** The dashboard can build its pages from the contract alone.

---

## Phased Delivery

Each phase is one pull request in this repository, and each can be released on its own. Phase 2 adds about two seconds to each mention before phase 4 brings the benefit, so release phases 2 to 4 close together. Update the workspace and the gateway in the same deployment for phases 2 and 3, and the gateway and the dashboard for phase 5.

Phases 1 to 4 should stay under about 1,350 production lines together.

---

## System-Wide Impact

- **Error propagation:** A start, restore or save failure ends as a message in the thread. It never leaves the lock held.
- **State lifecycle risks:** The upload happens after the reply and before the lock is released. A slow upload delays the next turn in that channel.
- **API surface parity:** Both surfaces use one launch path, one line and one database.
- **Unchanged invariants:** The agent cannot read S3 credentials. The proxy forwards only listed routes. The Action's behavior does not change; it only imports code that moves to `packages/runtime`.

---

## Risks & Dependencies

| Risk | Mitigation |
| --- | --- |
| Restoring and saving gets slow as a database grows | Retention matches the Action. Sizes and times are logged. Keeping servers running can be added later without changing stored data. |
| Three servers don't fit in production memory | Check the server before releasing phase 2. The limit of three runs is configurable. |
| A new OpenCode version migrates the database, and a rollback can't open it | The same risk the Action accepts today. |
| Discord's message history lacks text without Message Content | The session still starts, and the thread is told. |
| Earlier thread messages can come from people who may not start runs, and they reach the agent | Accepted. The Action does the same with issue comments, and the server is private. |
| Two OpenCode processes write one database | Declined — covered by the repository lock, per-run directories and the conditional upload. |
| Saved automations fire in a restored database | Declined — covered by `automations: false` in the shared config. |
| Restored work starts by itself | Declined — not established at the current pin: a probe of `serve --stdio` started none. |

---

## Documentation / Operational Notes

- `deploy/README.md`: remove "No session history across spawns", and describe the S3 object and how to restore an earlier copy of a damaged database or start over without it.
- `docs/wiki`: update Session Persistence, Execution Lifecycle and Operator Web Control Surface.
- Before phase 4, enable Message Content in the Discord developer portal and in `discord-privileged-intents`.

---

## Sources & References

- **Origin document:** `docs/brainstorms/2026-12-22-gateway-conversations-requirements.md`
- Related past work: `docs/plans/2026-05-30-001-feat-gateway-unit-6-mention-loop-plan.md`, recorded done. It deferred continuing within a thread, which this plan adds.
- Related pull requests: #2685 (conditional database upload), #2736 (automations off), #2737 (Code Mode subagents)
- [Discord: Message Content intent](https://docs.discord.com/developers/events/gateway#message-content-intent)

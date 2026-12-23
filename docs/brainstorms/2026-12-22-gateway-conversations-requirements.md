---
date: 2026-12-22
topic: gateway-conversations
---

# Discord threads as ongoing conversations

## Summary

A Discord thread and an OpenCode session are one and the same. A mention in a bound channel creates a session, which becomes a thread named after the session's title. A mention in that thread resumes the session, including after a restart, a redeploy or a move to a new server. The web follows the same model.

---

## Problem Frame

The gateway answers one mention at a time and remembers nothing. A mention in a bound channel starts a new thread and a new session. Any message inside that thread is ignored, and a direct mention there gets no reply. A follow-up such as "now add tests" has to go back to the channel, where it starts again from zero.

The Action already works differently. It keeps one session per pull request or issue, restores it on the next run, and stores it in S3. An operator who uses both expects the same from Discord.

Two details make threads harder to use:

- Every thread is named `fro-bot: <repo>`, so a channel with several threads gives no hint of what each one is about.
- The workspace deletes its session database each time OpenCode starts. Nothing survives a restart, even inside the workspace.

The original gateway requirements promised one session per thread. Later plans deferred it.

---

## Actors

- A1. Requester: anyone allowed to start a run in the bound channel.
- A2. Bystander: anyone else who writes in the thread.
- A3. Fro Bot: the agent that works in the repository checkout and replies in the thread.
- A4. Deployer: runs the gateway, the workspace and the object store.

---

## Key Flows

- F1. Start from a channel
  - **Trigger:** A1 mentions the bot in a bound channel.
  - **Actors:** A1, A3
  - **Steps:** The bot starts a thread and a session. It ties the two together, replies in the thread, and names the thread once the session has a title.
  - **Outcome:** The thread can be continued.
  - **Covered by:** R1, R14, R15
- F2. Continue a thread
  - **Trigger:** A1 mentions the bot in a thread that has a session.
  - **Actors:** A1, A3
  - **Steps:** The bot checks permission and the channel's binding again, restores the session if needed, and runs the next turn in it. It replies in the same thread.
  - **Outcome:** The reply builds on the earlier turns.
  - **Escape:** If the thread has no session, R4 applies. If it cannot be read, R12 applies.
  - **Covered by:** R1, R2, R3, R9
- F3. Redirect a run in progress
  - **Trigger:** A1 mentions the bot in a thread while its run is active.
  - **Actors:** A1, A3
  - **Steps:** The bot acknowledges the message and passes it to the running session. The agent reads it at its next step.
  - **Outcome:** One run answers both messages.
  - **Escape:** If the run finishes first, the message starts the next turn. If the run is cancelled or interrupted first, R7 applies.
  - **Covered by:** R5, R6, R7
- F4. Turn an existing thread into a session
  - **Trigger:** A1 mentions the bot in a thread that has no session, under a bound channel.
  - **Actors:** A1, A3
  - **Steps:** The bot reads the thread's earlier messages, creates the session with them as context and with the thread's name as its title, and replies in the thread.
  - **Outcome:** Later mentions in the thread resume that session. The thread keeps its name.
  - **Covered by:** R4, R15

---

## Requirements

**Follow-ups**

- R1. A thread and a session are one and the same. A mention in a bound channel creates a new session and its thread. A mention in a thread resumes its session and never creates a second one.
- R2. In a thread, only a message with a typed mention of the bot is a follow-up. A Discord reply that only pings the bot is ignored, like every other message.
- R3. Anyone allowed to start a run may continue a thread. Permission and the channel's repository binding are checked on every mention.
- R4. A mention in a thread under a bound channel that has no session turns that thread into a session, with the thread's earlier messages included as context. The session takes the thread's name as its title, and the thread keeps its name. If the thread had a session before, the bot says that it is starting again from the messages. This covers threads the bot did not start, threads from before this feature, sessions removed by retention, and channels now bound to a different repository.
- R5. A mention in a thread whose run is active goes to that running session, and the bot acknowledges it. If the run finishes before the agent reads it, it starts the next turn.
- R6. If the running session is waiting on a question or an approval, the mention skips the question or refuses the approval. The agent then reads the mention. A mention never counts as an approval.
- R7. A mention that has not been read when its run is cancelled or interrupted is not run later. The same applies to a mention still waiting for its turn when the gateway restarts. The bot says in the thread that the message was not run.
- R8. A mention that has to wait for another run in the same repository is told so. Another mention in the same waiting thread joins the waiting request. Each message the agent receives is labelled with its sender's Discord name.

**Keeping sessions**

- R9. Each bound channel has one OpenCode database, as the Action has one per repository. It holds every session of that channel's repository and is saved when a turn ends. It survives an OpenCode restart, a container restart, a redeploy and the loss of the server's disk. S3 is the lasting copy.
- R22. A session can find and read the other sessions in its channel's database, as an Action run can today. Databases are not shared between bound channels.
- R10. A save never overwrites newer stored sessions with older ones. A run whose session could not be saved says so in the thread.
- R11. Sessions follow the Action's default retention: the newest 50 per repository are kept, and others are removed after 30 days.
- R12. When a stored session cannot be read, the bot says so and does not start a new one in its place. If the stored copy is damaged for good, the bot says that the operator has to repair it.
- R13. Only the conversation carries over a restart. Interrupted work, unread input and background jobs do not. No provider key is written to the stored copy, and the agent cannot read the object store's credentials.

**Web**

- R23. The web follows the same model. It shows a channel's sessions and their messages, starts new ones and resumes existing ones. A session started on the web opens a thread in the bound channel, and turns sent from the web appear there. The gateway provides what the web needs; the pages themselves are work in `fro-bot/dashboard`.

**Thread names**

- R14. A thread the bot starts takes the session's title once the session has one.
- R15. The bot sets that title only once, and only on a thread it started. A name someone has changed by hand stays.

**Interruptions and limits**

- R16. A run interrupted by a restart of the gateway or the workspace does not resume by itself. The bot says in the thread that the run was interrupted, and the next mention continues the session.
- R17. Cancelling a run leaves its session usable for the next mention.
- R18. An "always allow" answer lasts for the current run only, as it does today.
- R19. A session that outgrows the model's context does not leave the thread stuck. The bot says when earlier context was dropped. If the session can no longer continue at all, the next mention starts again from the thread's messages.

**Shared checkout**

- R20. Threads for the same repository share one checkout, and their runs take turns. The agent's instructions tell it to edit files in its own separate copy of the repository. That copy must not cause a later run to be refused.
- R21. Unfinished file changes are not part of the stored session. When a thread continues on a server that no longer has them, the bot says so.

---

## Acceptance Examples

- AE1. **Covers R1, R2.** Given a thread with a finished run, when a requester writes "@fro-bot now add tests", the reply uses the earlier turns. When someone replies "nice" to the bot without typing a mention, nothing happens.
- AE2. **Covers R3.** Given a thread started by one requester, when another requester mentions the bot, the session continues. When a bystander mentions it, the bot refuses, as it does in the channel today.
- AE3. **Covers R4.** Given a thread where people discussed a bug without the bot, when a requester writes "@fro-bot fix this", the thread becomes a session with the same name, and the answer uses the earlier messages. The next mention resumes that session.
- AE4. **Covers R5.** Given a run in progress, when a requester writes "@fro-bot use the other approach", the bot acknowledges the message and the running agent receives it. No second run starts.
- AE5. **Covers R5.** Given a run that is finishing, when a mention arrives too late to be read, the bot answers it in a new turn in the same session.
- AE6. **Covers R6.** Given a run waiting for approval to run a command, when a requester writes "@fro-bot don't, use the script instead", the command is refused and the agent reads the message.
- AE7. **Covers R7, R16.** Given a run in progress with an unread mention, when the workspace restarts, the thread is told that the run was interrupted and the message was not run. Nothing runs until the next mention.
- AE8. **Covers R9, R21.** Given a thread with unfinished file changes, when the workspace moves to an empty disk and a requester mentions the bot, the session continues and the bot says the file changes are gone.
- AE9. **Covers R12.** Given S3 is unreachable, when a requester mentions the bot, it says the session cannot be read right now. Once S3 is back, the next mention continues the original session.
- AE10. **Covers R14, R15.** Given a thread the bot named, when someone renames it and then mentions the bot, the new name stays.
- AE11. **Covers R18.** Given an "always allow" answer in one run, when the next mention needs the same action, the bot asks again.
- AE12. **Covers R20.** Given a run that edited files in its own copy, when another thread in the repository starts a run, that run is not refused.

---

## Success Criteria

- A multi-step task can be done in one Discord thread over several days and at least one redeploy, without repeating context.
- A channel's thread list shows what each conversation is about.
- Every typed mention by a requester in a thread under a bound channel gets a reply, even if the reply only says that it was not run.
- Planning can start without deciding any of the behavior above.

---

## Scope Boundaries

- Recalling what happened in Action runs, or in another bound channel.
- Giving the agent GitHub access. This is the next piece.
- Reading attachments, or channel messages above a mention that starts a new thread.
- Showing usage or cost in replies.
- Choosing a model or agent per request.
- Running two threads of the same repository at the same time.
- Forking a conversation, or undoing a turn.

---

## Key Decisions

- **Mentions only, although the original requirements said follow-ups need none.** People can talk in a thread without starting runs. Only R4 needs to read messages that don't mention the bot, which takes Discord's Message Content permission. Without it, the bot still starts the session and says which messages it could not read.
- **S3 as the lasting copy, as in the Action.** A Docker volume alone would be simpler, but sessions would be lost with the server.
- **Pass a mention to the running session instead of queueing it.** Correcting the agent while it works is worth more than strict turn order. Kimaki, a personal OpenCode bot for Discord, stops the current step at once instead. On a shared server that would let one person's mention kill another's build, and cancel already exists for a hard stop.
- **One shared checkout with guidance, not a working copy managed per thread.** Managed copies would add disk use, cleanup and update handling. The agent can make its own copy.
- **Wait after a restart instead of resuming.** A resumed run could repeat a step that already had an effect, with nobody watching.
- **One database per bound channel, not one per thread and not one for the whole server.** This matches the Action and a local OpenCode, where every session in a repository can see the others.
- **Everything is in scope, delivered in steps.** Thread names (R14, R15) come first. Until mentions can be passed to a running session (R5, R6), a mention during a run becomes the next turn. Planning decides the other steps.

This reopens work that earlier documents deferred:

- `docs/plans/2026-05-30-001-feat-gateway-unit-6-mention-loop-plan.md` (done) deferred continuing within a thread.
- `docs/brainstorms/2026-10-18-action-gateway-consolidation-requirements.md` deferred gateway session persistence until concurrent session publication was safe (#1712, now closed).

---

## Dependencies / Assumptions

- The gateway already requires an object store. Only the gateway holds its credentials, while the sessions live in the workspace.
- The workspace writes provider keys into the session database on every start.
- The database is wiped on every start partly because OpenCode can resume interrupted work. In the mode the workspace uses (`serve --stdio`), a probe of 2.6.6 started no restored work by itself. Leftovers in a session may still take effect when that session is prompted again.
- The workspace refuses a checkout that has linked git worktrees, so R20 cannot be met with `git worktree add` in the shared checkout.
- Discord lets a bot rename a thread it created without the Manage Threads permission.
- Discord limits how often a thread can be renamed. Setting the title once stays within any known limit.

---

## Outstanding Questions

### Deferred to Planning

- [Affects R9, R22][Technical] How one workspace keeps a separate database per bound channel, since it runs one OpenCode server with one database today.
- [Affects R9, R13][Technical] How the copy moves between the workspace and S3, given which side holds the credentials.
- [Affects R13][Technical] How to keep provider keys out of the stored copy, including deleted database pages.
- [Affects R7, R13, R16][Technical] What to clear from a kept session before it is prompted again, so that unread input and interrupted work do not run.
- [Affects R14][Needs research] Whether the gateway receives OpenCode's title event, when it arrives relative to the first reply, and how to shorten a title over Discord's 100-character limit.
- [Affects R20][Technical] How the agent makes its own copy, and what cleans up copies it leaves behind.

---

## Sources / Research

- Follow-ups are dropped in `handleMention` (`packages/gateway/src/discord/mentions.ts`).
- The thread name is set in `threadFactory` (`packages/gateway/src/execute/run.ts`).
- The database wipe is `prepareFreshDatabase` (`apps/workspace-agent/src/opencode-server-v2.ts`).
- "Always allow" is kept per run in `packages/gateway/src/approvals/run-grants.ts`.
- Linked worktrees are refused in `apps/workspace-agent/src/checkout-layout-child.ts`.
- The Action's continuity is `resolveSessionForLogicalKeyV2` (`src/harness/phases/session-v2.ts`), and its retention is `pruneSessionsV2` (`src/harness/phases/prune-v2.ts`).
- `docs/solutions/logic-errors/repair-before-capture-sqlite-session-cache-loop-2026-09-02.md` and `docs/solutions/integration-issues/read-only-actions-cache-token-broke-session-continuity-2026-08-11.md` cover failures the Action already hit when storing sessions.
- `docs/solutions/best-practices/overflow-recovery-architecture-2026-08-03.md` covers R19 on the Action side.
- [Kimaki](https://github.com/remorses/kimaki) (MIT, read at 3f40641) ties one thread to one session and needs no mention, because it is a personal bot. It started overwriting names people had set by hand and had to stop (remorses/kimaki#115), which supports R15. Its queue lives in OpenCode's own inbox, so waiting messages survive a restart.

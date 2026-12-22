---
title: Session archive is a V2 PATCH through the runtime remote client, not an SDK write
date: 2026-08-03
last_updated: 2026-12-21
category: logic-errors
module: agent-execution
problem_type: logic_error
component: service_object
symptoms:
  - "Archiving by sending a `time: {archived}` object does nothing: the V2 route takes a boolean `archived` flag"
  - "A session read back from the server carries `time.archived`, a different shape from the write field"
  - "An archive request that needs an `as unknown as` cast to compile has the wrong request shape"
  - "An unbounded archive request holds the run past its deadline when the server never answers"
root_cause: wrong_api
resolution_type: code_fix
severity: medium
tags:
  - session-archive
  - opencode-v2
  - remote-client
  - patch-request
  - time-archived
  - type-safety
---

# Session archive is a V2 PATCH through the runtime remote client, not an SDK write

## Problem

Overflow recovery archives a session so the next run does not continue it. The archive is a write on one field, and the write shape differs from the read shape:

- **Write:** `PATCH /api/session/{id}` with body `{archived: true}`. The server handler calls `session.archive` (or `session.unarchive` for `false`).
- **Read:** the session carries `time.archived`, a timestamp. `listSessionsV2` and the storage mappers (`search-v2.ts`, `storage-mappers-v2.ts` under `packages/runtime/src/session/`) read it and skip archived sessions.

Treating the write as the mirror of the read (`time: {archived: Date.now()}`) sends a body the route does not accept.

## Symptoms

- A write that sets `time.archived` has no effect: the V2 body is `{title?, archived?}`, with no `time` field.
- Reads keep working through `session.time.archived`, so the read side gives no hint that the write field has a different name and type.
- A cast that makes a mismatched request body compile hides whether the request shape is even correct.

## What Didn't Work

```ts
// Bad: a double cast to silence the type system. It violates the no-type-suppression
// rule and hides a genuinely wrong request shape.
const update = client.updateSession as unknown as (options: {
  sessionId: string
  time: {archived: number}
}) => Promise<unknown>
```

## Solution

Archive through the runtime's own remote V2 client. `updateSession` in `packages/runtime/src/agent/remote-client-action-v2.ts` sends the `PATCH` and returns a `Result`:

```ts
updateSession: async ({sessionId, title, archived, signal}) =>
  sendNoContent({
    method: 'PATCH',
    path: sessionPath(sessionId), // `/api/session/${encodeURIComponent(sessionId)}`
    body: {...(title === undefined ? {} : {title}), ...(archived === undefined ? {} : {archived})},
    ...(signal === undefined ? {} : {signal}),
  }),
```

The caller is the `archive` method of `createExecutionBackendV2` in `src/harness/phases/execute-v2.ts`. The backend builds its client with `createActionClientV2(serverHandle)` and calls:

```ts
client.updateSession({sessionId, archived: true, signal: controller.signal})
```

The archive is best-effort and bounded:

- `ARCHIVE_TIMEOUT_MS` (10 s) races the request, and an `AbortController` aborts a client that honors the signal.
- A timeout, an error `Result` or a thrown error logs a warning and returns `false`. `archive` never throws.
- A session left unarchived is re-continued next run, so a failed archive degrades recovery and does not fail the run.

## Why This Works

The request body is typed by `updateSession`'s input (`{sessionId, title?, archived?, signal?}`), so a wrong shape fails type checking instead of needing a cast. The `PATCH` carries only the fields the caller set, and the server turns `archived: true` into an archive event that the read side later reports as `time.archived`. The write flag and the read timestamp describe one fact in two shapes.

## Prevention

- When a typed write appears to need a cast, check the actual request shape first. A cast that hides a wrong request body is worse than a compile error.
- Do not mirror a read shape into a write. Read the route's handler or the client's input type for the write field.
- Bound every best-effort side request that runs after the execution deadline: a request that never answers must not hold the run.
- Never reach for `as unknown as` to satisfy a request-body type. It is type suppression by another name and is forbidden project-wide.

## Related Issues

- fro-bot/agent#1311 / PR #1313: the overflow-recovery work that needed a session-archive primitive.
- See also: [Overflow-recovery architecture](../best-practices/overflow-recovery-architecture-2026-08-03.md), where the archive step runs.
- `docs/wiki/Session Persistence.md`, "Archiving and Overflow Recovery": the same path described for readers.

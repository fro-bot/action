# SESSION PERSISTENCE

OpenCode session layer — reads, search, pruning and logical-key continuity over the V2 server's HTTP routes. The code lives in `packages/runtime/src/session/` (published as the `@fro-bot/runtime/session-v2` subpath) and the Action phases `src/harness/phases/{session-v2,prune-v2}.ts`.

## WHERE TO LOOK

| Component | File | Responsibility |
| --- | --- | --- |
| **Client** | `packages/runtime/src/session/backend-v2.ts` | `SessionClientV2`: the structural client surface reads adapt to |
| **Storage** | `packages/runtime/src/session/storage-v2.ts` | List, get, messages and todos reads, each returning a `Result` |
| **Mappers** | `packages/runtime/src/session/storage-mappers-v2.ts`, `storage-message-mappers-v2.ts` | Parse raw V2 payloads; take `unknown`, never throw |
| **Search** | `packages/runtime/src/session/search-v2.ts` | `listSessionsV2()`, `searchSessionsV2()`, `getSessionInfoV2()` |
| **Logical key** | `packages/runtime/src/session/logical-key.ts` | `buildLogicalKey()`, `buildSessionTitle()` |
| **Resolution** | `src/harness/phases/session-v2.ts` | Logical-key continuity over `handle.fetch` |
| **Pruning** | `src/harness/phases/prune-v2.ts` | Dual-condition retention (Age OR Count) |
| **Types** | `packages/runtime/src/session/types.ts`, `types-v2.ts` | Search and summary shapes; V2 session, message and part shapes |
| **Version** | `packages/runtime/src/session/version.ts` | Database basenames and generation helpers |

## KEY EXPORTS

- `listSessionsForDirectoryV2(client, directory, ...)` — Root, unarchived sessions created in a directory, newest first, bounded by `SESSION_LIST_MAX_PAGES`.
- `listSessionsForPruningV2(client, directory, ...)` — Root sessions for retention, archived ones included.
- `getSessionV2` / `getSessionMessagesV2` / `getSessionTodosV2` — One session, its messages in the active window, and the todos of the last completed `todowrite`.
- `searchSessionsV2(query, client, directory, options, logger)` — Cross-session full-text search with context excerpts.
- `pruneSessionsV2(options)` — Dual-condition retention; one `DELETE /api/session/:id` per root.

## PATTERNS

- **Result Returns**: Reads return a `Result`, so an outage is never read as "no sessions".
- **Parse, Don't Trust**: Mappers take `unknown` and never throw.
- **Active Window**: Messages cover the window since the latest compaction, not an unlimited transcript.
- **Dual-Condition Pruning**: Keep if `(age < cutoff OR index < maxSessions)` to prevent bloat.
- **Child Tracking**: Sessions with `parentID` represent branches; filtered from main lists.
- **Title Continuity**: A V2 session is titled `fro-bot: <logical key>`, and the title is re-asserted after each prompt because V2 may regenerate it.

## ANTI-PATTERNS

| Forbidden                     | Reason                                             |
| ----------------------------- | -------------------------------------------------- |
| Treating a failed list as []  | A listing failure differs from no matching session |
| Reading database rows         | Ordinary reads go through the server's HTTP routes |
| Time-only OR count-only prune | Dual-condition needed for balanced retention       |

/**
 * Remote-attach client for an OpenCode V2 workspace.
 *
 * Injects the workspace bearer token as an `Authorization` header and the run id as `x-fro-bot-run-id` on every
 * request, including the SSE `/event` subscription. The proxy picks that run's server by the id and swaps the bearer
 * for the server's own credentials.
 *
 * Security invariant: the token is NEVER logged.
 */

import type {RemoteOpenCodeV2Client} from '@fro-bot/runtime'

import {createRemoteOpenCodeV2Client} from '@fro-bot/runtime'
import {workspaceAuthHeaders} from './workspace-auth.js'

/** Mirrors `RUN_ID_HEADER` in the workspace's `opencode-proxy-v2.ts` (a separate container, so not imported). */
const RUN_ID_HEADER = 'x-fro-bot-run-id'

/**
 * @param baseURL  Full base URL of the workspace proxy (e.g. `http://workspace:9200`).
 * @param token    Bearer secret for the workspace proxy. Never logged.
 * @param runId    The run whose server the requests are for.
 */
export function attachOpencodeV2(baseURL: string, token: string, runId: string): RemoteOpenCodeV2Client {
  return createRemoteOpenCodeV2Client({
    baseUrl: baseURL,
    headers: {...workspaceAuthHeaders(token), [RUN_ID_HEADER]: runId},
  })
}

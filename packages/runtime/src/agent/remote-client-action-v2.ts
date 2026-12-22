import type {Result} from '@bfra.me/es/result'
import type {
  RemoteOpenCodeV2Client,
  RemoteOpenCodeV2ClientOptions,
  V2CallError,
  V2ModelRef,
} from './remote-client-v2.js'

import {err, ok} from '@bfra.me/es/result'
import {createRemoteOpenCodeV2Client} from './remote-client-v2.js'

/**
 * The routes only the Action's V2 loop calls, on top of the shared client.
 *
 * They are a separate factory on purpose: the gateway's workspace proxy allowlists exactly what
 * `createRemoteOpenCodeV2Client` sends (`gateway-routes-v2.ts`, with a drift guard), so a route added to that client
 * widens the privileged bearer proxy. These routes are the Action's own, against a server it owns, and are never
 * allowlisted for the gateway.
 *
 * - `PUT`/`DELETE /api/experimental/session/:id/instructions/entries/:key` write and remove a session instruction entry
 *   (204 on success, 404 for an unknown session, 413 above 256 KiB serialized). A PUT before the session's first model
 *   step lands in its frozen system baseline; a byte-identical PUT and a DELETE of a missing key are no-ops. Subagent
 *   sessions get no entries.
 * - `POST /api/session/:id/agent` and `/model` set the agent and model of a continued session. A new session takes
 *   them at creation (`createSession`).
 * - `POST /api/experimental/session/:id/wait` answers 204 once no execution of the session is active. It also answers
 *   at once for a prompt that is not admitted yet (probe P1) and says nothing about how an execution ended, so it is a
 *   hint and never a completion by itself.
 * - `PATCH /api/session/:id` re-asserts the title (V2 may regenerate it after the first prompt) and archives a session.
 * - `POST /api/experimental/job/:id/cancel` cancels a background job (a shell's job id is its shell id). Sent without
 *   `quiet`, so the owning session gets a `cancelled` notice that wakes it.
 *
 * There is deliberately no route for adding text to a session: `POST /api/session/:id/synthetic` only admits the text to the
 * session inbox, to be delivered at the next step boundary. With `resume: false` and the server about to shut down
 * nothing delivers it, so it stays a queued inbox item in the saved database (#2029).
 *
 * Failures are a `V2CallError` that never carries a body, a header or the URL.
 */

export interface ActionOpenCodeV2Client extends RemoteOpenCodeV2Client {
  readonly switchAgent: (input: {
    readonly sessionId: string
    readonly agent: string
    readonly signal?: AbortSignal
  }) => Promise<Result<undefined, V2CallError>>
  readonly switchModel: (input: {
    readonly sessionId: string
    readonly model: V2ModelRef
    readonly signal?: AbortSignal
  }) => Promise<Result<undefined, V2CallError>>
  readonly waitSession: (input: {
    readonly sessionId: string
    readonly signal?: AbortSignal
  }) => Promise<Result<undefined, V2CallError>>
  readonly updateSession: (input: {
    readonly sessionId: string
    readonly title?: string
    readonly archived?: boolean
    readonly signal?: AbortSignal
  }) => Promise<Result<undefined, V2CallError>>
  readonly putInstructionEntry: (
    sessionId: string,
    key: string,
    value: string,
    signal?: AbortSignal,
  ) => Promise<Result<undefined, V2CallError>>
  readonly deleteInstructionEntry: (
    sessionId: string,
    key: string,
    signal?: AbortSignal,
  ) => Promise<Result<undefined, V2CallError>>
  readonly cancelJob: (input: {
    readonly jobId: string
    readonly signal?: AbortSignal
  }) => Promise<Result<undefined, V2CallError>>
}

function trimTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f) end--
  return value.slice(0, end)
}

export function createActionOpenCodeV2Client(options: RemoteOpenCodeV2ClientOptions): ActionOpenCodeV2Client {
  const base = createRemoteOpenCodeV2Client(options)
  const baseUrl = trimTrailingSlashes(options.baseUrl)
  const doFetch = options.fetch ?? fetch

  async function sendNoContent(input: {
    readonly method: 'DELETE' | 'PATCH' | 'POST' | 'PUT'
    readonly path: string
    readonly body?: unknown
    readonly signal?: AbortSignal
  }): Promise<Result<undefined, V2CallError>> {
    const headers = new Headers(options.headers ?? {})
    if (input.body !== undefined) headers.set('content-type', 'application/json')
    try {
      const response = await doFetch(`${baseUrl}${input.path}`, {
        method: input.method,
        headers,
        ...(input.body === undefined ? {} : {body: JSON.stringify(input.body)}),
        ...(input.signal === undefined ? {} : {signal: input.signal}),
      })
      await response.body?.cancel().catch(() => undefined)
      if (response.status === 401 || response.status === 403) return err({kind: 'auth', status: response.status})
      if (!response.ok) return err({kind: 'http', status: response.status})
      return ok(undefined)
    } catch (error) {
      if (input.signal?.aborted === true) return err({kind: 'aborted'})
      return err({kind: 'network', message: error instanceof Error ? error.message : 'request failed'})
    }
  }

  const toWireModel = (model: V2ModelRef): {readonly id: string; readonly providerID: string} => ({
    id: model.modelID,
    providerID: model.providerID,
  })
  const sessionPath = (sessionId: string): string => `/api/session/${encodeURIComponent(sessionId)}`
  const entryPath = (sessionId: string, key: string): string =>
    `/api/experimental/session/${encodeURIComponent(sessionId)}/instructions/entries/${encodeURIComponent(key)}`

  return {
    ...base,

    switchAgent: async ({sessionId, agent, signal}) =>
      sendNoContent({
        method: 'POST',
        path: `${sessionPath(sessionId)}/agent`,
        body: {agent},
        ...(signal === undefined ? {} : {signal}),
      }),

    switchModel: async ({sessionId, model, signal}) =>
      sendNoContent({
        method: 'POST',
        path: `${sessionPath(sessionId)}/model`,
        body: {model: toWireModel(model)},
        ...(signal === undefined ? {} : {signal}),
      }),

    waitSession: async ({sessionId, signal}) =>
      sendNoContent({
        method: 'POST',
        path: `/api/experimental/session/${encodeURIComponent(sessionId)}/wait`,
        ...(signal === undefined ? {} : {signal}),
      }),

    putInstructionEntry: async (sessionId, key, value, signal) =>
      sendNoContent({
        method: 'PUT',
        path: entryPath(sessionId, key),
        body: {value},
        ...(signal === undefined ? {} : {signal}),
      }),

    deleteInstructionEntry: async (sessionId, key, signal) =>
      sendNoContent({
        method: 'DELETE',
        path: entryPath(sessionId, key),
        ...(signal === undefined ? {} : {signal}),
      }),

    cancelJob: async ({jobId, signal}) =>
      sendNoContent({
        method: 'POST',
        path: `/api/experimental/job/${encodeURIComponent(jobId)}/cancel`,
        ...(signal === undefined ? {} : {signal}),
      }),

    updateSession: async ({sessionId, title, archived, signal}) =>
      sendNoContent({
        method: 'PATCH',
        path: sessionPath(sessionId),
        body: {...(title === undefined ? {} : {title}), ...(archived === undefined ? {} : {archived})},
        ...(signal === undefined ? {} : {signal}),
      }),
  }
}

/** `POST /opencode/start` and `/opencode/stop`: the workspace's per-run server calls. */

import {err, ok} from '@fro-bot/runtime'
import {afterEach, describe, expect, it, vi} from 'vitest'

import {createWorkspaceClient} from './client.js'

const TOKEN = 'workspace-token'
const REQUEST = {owner: 'acme', repo: 'widget', runId: 'run-1'}

function client() {
  return createWorkspaceClient({baseUrl: 'http://workspace:9100', token: TOKEN})
}

function answer(status: number, body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue({ok: status < 300, status, json: async () => body})
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** A request that never answers until its signal aborts. */
function hang() {
  const fetchMock = vi.fn(
    async (_url: string, init: RequestInit) =>
      new Promise<never>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), {name: 'AbortError'})))
      }),
  )
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('WorkspaceClient.startOpencode', () => {
  it('posts the repository and run with the bearer, and succeeds on 200', async () => {
    // #given
    const fetchMock = answer(200, {ok: true})

    // #when
    const result = await client().startOpencode(REQUEST)

    // #then
    expect(result).toEqual(ok(undefined))
    expect(fetchMock).toHaveBeenCalledWith(
      'http://workspace:9100/opencode/start',
      expect.objectContaining({
        method: 'POST',
        headers: {'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}`},
        body: JSON.stringify(REQUEST),
      }),
    )
  })

  it('names the holder of a busy repository', async () => {
    // #given
    answer(409, {ok: false, error: 'repository-busy', runId: 'run-0'})

    // #when
    const result = await client().startOpencode(REQUEST)

    // #then
    expect(result).toEqual(err({kind: 'repository-busy', runId: 'run-0'}))
  })

  it.each([
    [404, 'no-checkout'],
    [409, 'run-mismatch'],
    [409, 'stopped'],
    [502, 'server-exited'],
    [503, 'not-ready'],
    [503, 'shutting-down'],
    [500, 'server-start-failed'],
    [500, 'prepare-failed'],
    [500, 'permission-gate'],
    [500, 'credential-missing'],
    [500, 'model-config-invalid'],
    [500, 'exit-unconfirmed'],
  ])('reports a %i refusal as %s', async (status, error) => {
    // #given
    answer(status, {ok: false, error, reason: 'not-ready'})

    // #when
    const result = await client().startOpencode(REQUEST)

    // #then
    expect(result).toEqual(err({kind: 'start-refused', code: error}))
  })

  it.each([
    [200, {ok: false, error: 'no-checkout'}],
    [500, {ok: true}],
    [500, {ok: false, error: 'something-else'}],
    [409, {ok: false, error: 'repository-busy'}],
  ])('refuses an incoherent %i body %j', async (status, body) => {
    // #given
    answer(status, body)

    // #when
    const result = await client().startOpencode(REQUEST)

    // #then
    expect(result).toEqual(err({kind: 'parse-error'}))
  })

  it.each([400, 401, 413])('reports %i as an HTTP error', async status => {
    // #given
    answer(status, {ok: false, error: 'unauthorized'})

    // #when
    const result = await client().startOpencode(REQUEST)

    // #then
    expect(result).toEqual(err({kind: 'http-error', status}))
  })

  it('waits at least 5 minutes before giving up', async () => {
    // #given
    vi.useFakeTimers()
    hang()
    let settled: unknown
    const pending = client()
      .startOpencode(REQUEST)
      .then(result => {
        settled = result
      })

    // #when / #then
    await vi.advanceTimersByTimeAsync(299_999)
    expect(settled).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(settled).toEqual(err({kind: 'timeout'}))
  })
})

describe('WorkspaceClient.stopOpencode', () => {
  it.each(['stopped', 'exited', 'none'])('reports a confirmed stop (%s)', async server => {
    // #given
    const fetchMock = answer(200, {ok: true, server})

    // #when
    const result = await client().stopOpencode('run-1')

    // #then
    expect(result).toEqual(ok(server))
    expect(fetchMock).toHaveBeenCalledWith(
      'http://workspace:9100/opencode/stop',
      expect.objectContaining({method: 'POST', body: JSON.stringify({runId: 'run-1'})}),
    )
  })

  it('reports an unconfirmed exit', async () => {
    // #given
    answer(500, {ok: false, error: 'exit-unconfirmed'})

    // #when
    const result = await client().stopOpencode('run-1')

    // #then
    expect(result).toEqual(err({kind: 'exit-unconfirmed'}))
  })

  it.each([
    [200, {ok: true, server: 'maybe'}],
    [200, {ok: false, error: 'exit-unconfirmed'}],
    [500, {ok: true, server: 'stopped'}],
  ])('never confirms an incoherent %i body %j', async (status, body) => {
    // #given
    answer(status, body)

    // #when
    const result = await client().stopOpencode('run-1')

    // #then
    expect(result).toEqual(err({kind: 'parse-error'}))
  })

  it.each(['stopped', 'exited', 'none'])(
    'reports a stop answered by a workspace that is shutting down (%s)',
    async server => {
      // #given
      answer(200, {ok: true, server, shuttingDown: true})

      // #when
      const result = await client().stopOpencode('run-1')

      // #then
      expect(result).toEqual(ok('shutting-down'))
    },
  )

  it('keeps an unconfirmed exit unconfirmed when the workspace is shutting down', async () => {
    // #given
    answer(500, {ok: false, error: 'exit-unconfirmed', shuttingDown: true})

    // #when
    const result = await client().stopOpencode('run-1')

    // #then
    expect(result).toEqual(err({kind: 'exit-unconfirmed', shuttingDown: true}))
  })

  it('reports an unknown route as an HTTP error, not a stop', async () => {
    // #given
    answer(404, {ok: false, error: 'not-found'})

    // #when
    const result = await client().stopOpencode('run-1')

    // #then
    expect(result).toEqual(err({kind: 'http-error', status: 404}))
  })

  it('waits 30 seconds before giving up', async () => {
    // #given
    vi.useFakeTimers()
    hang()
    let settled: unknown
    const pending = client()
      .stopOpencode('run-1')
      .then(result => {
        settled = result
      })

    // #when / #then
    await vi.advanceTimersByTimeAsync(29_999)
    expect(settled).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    await pending
    expect(settled).toEqual(err({kind: 'timeout'}))
  })
})

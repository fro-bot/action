import {describe, expect, it} from 'vitest'

import {createActionOpenCodeV2Client} from './remote-client-action-v2.js'

interface Recorded {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: unknown
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}})
}

function makeFetch(respond: (request: Recorded) => Response): {fetch: typeof fetch; requests: Recorded[]} {
  const requests: Recorded[] = []
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value
    })
    const request: Recorded = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    requests.push(request)
    return respond(request)
  }
  return {fetch: impl, requests}
}

describe('createActionOpenCodeV2Client', () => {
  it('keeps the shared client methods', async () => {
    // #given
    const {fetch, requests} = makeFetch(() => json(200, {data: {id: 'ses_1'}}))
    const client = createActionOpenCodeV2Client({baseUrl: 'http://w/', headers: {authorization: 'x'}, fetch})

    // #when
    const result = await client.createSession({directory: '/d'})

    // #then
    expect(result).toEqual({success: true, data: {id: 'ses_1'}})
    expect(requests[0]?.url).toBe('http://w/api/session')
  })

  it('switches the agent and the model of a session', async () => {
    // #given
    const {fetch, requests} = makeFetch(() => new Response(null, {status: 204}))
    const client = createActionOpenCodeV2Client({baseUrl: 'http://w', fetch})

    // #when
    const agent = await client.switchAgent({sessionId: 'ses/1', agent: 'plan'})
    const model = await client.switchModel({sessionId: 'ses/1', model: {providerID: 'anthropic', modelID: 'm'}})

    // #then
    expect(agent.success && model.success).toBe(true)
    expect(requests.map(request => [request.method, request.url, request.body])).toEqual([
      ['POST', 'http://w/api/session/ses%2F1/agent', {agent: 'plan'}],
      ['POST', 'http://w/api/session/ses%2F1/model', {model: {id: 'm', providerID: 'anthropic'}}],
    ])
  })

  it('waits on the experimental wait route and reads 204 as idle', async () => {
    // #given
    const {fetch, requests} = makeFetch(() => new Response(null, {status: 204}))
    const client = createActionOpenCodeV2Client({baseUrl: 'http://w', fetch})

    // #when
    const result = await client.waitSession({sessionId: 'ses_1'})

    // #then
    expect(result).toEqual({success: true, data: undefined})
    expect(requests[0]).toMatchObject({method: 'POST', url: 'http://w/api/experimental/session/ses_1/wait'})
  })

  it('reports a wait that failed without a body, and an unknown session as 404', async () => {
    // #given
    const unavailable = createActionOpenCodeV2Client({
      baseUrl: 'http://w',
      fetch: makeFetch(() => json(503, {message: 'secret body'})).fetch,
    })
    const missing = createActionOpenCodeV2Client({baseUrl: 'http://w', fetch: makeFetch(() => json(404, {})).fetch})

    // #when / #then
    expect(await unavailable.waitSession({sessionId: 's'})).toEqual({
      success: false,
      error: {kind: 'http', status: 503},
    })
    expect(await missing.waitSession({sessionId: 's'})).toEqual({success: false, error: {kind: 'http', status: 404}})
  })

  it('writes an instruction entry with a PUT of {value} to the encoded entry path', async () => {
    // #given
    const {fetch, requests} = makeFetch(() => new Response(null, {status: 204}))
    const client = createActionOpenCodeV2Client({baseUrl: 'http://w', headers: {authorization: 'x'}, fetch})

    // #when
    const result = await client.putInstructionEntry('ses/1', 'frobot-0-policy', 'policy text')

    // #then
    expect(result).toEqual({success: true, data: undefined})
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      method: 'PUT',
      url: 'http://w/api/experimental/session/ses%2F1/instructions/entries/frobot-0-policy',
      body: {value: 'policy text'},
    })
    expect(requests[0]?.headers['content-type']).toBe('application/json')
  })

  it('deletes an instruction entry with a bodyless DELETE, including one that was never written', async () => {
    // #given
    const {fetch, requests} = makeFetch(() => new Response(null, {status: 204}))
    const client = createActionOpenCodeV2Client({baseUrl: 'http://w', fetch})

    // #when
    const result = await client.deleteInstructionEntry('ses_1', 'frobot-1-caller')

    // #then
    expect(result).toEqual({success: true, data: undefined})
    expect(requests[0]).toMatchObject({
      method: 'DELETE',
      url: 'http://w/api/experimental/session/ses_1/instructions/entries/frobot-1-caller',
    })
    expect(requests[0]?.body).toBeUndefined()
  })

  it('maps 413, 404 and 401 on an entry write to their status, without the value or the body', async () => {
    // #given
    const secret = 'ENTRY-VALUE-SECRET'
    const clientFor = (status: number) =>
      createActionOpenCodeV2Client({
        baseUrl: 'http://w',
        fetch: makeFetch(() => json(status, {message: 'secret body'})).fetch,
      })

    // #when
    const tooLarge = await clientFor(413).putInstructionEntry('s', 'k', secret)
    const missing = await clientFor(404).putInstructionEntry('s', 'k', secret)
    const unauthorized = await clientFor(401).putInstructionEntry('s', 'k', secret)
    const deleteMissing = await clientFor(404).deleteInstructionEntry('s', 'k')

    // #then
    expect(tooLarge).toEqual({success: false, error: {kind: 'http', status: 413}})
    expect(missing).toEqual({success: false, error: {kind: 'http', status: 404}})
    expect(unauthorized).toEqual({success: false, error: {kind: 'auth', status: 401}})
    expect(deleteMissing).toEqual({success: false, error: {kind: 'http', status: 404}})
    expect(JSON.stringify([tooLarge, missing, unauthorized])).not.toContain(secret)
    expect(JSON.stringify([tooLarge, missing, unauthorized])).not.toContain('secret body')
  })

  it('maps a network failure on an entry write to the network kind', async () => {
    // #given
    const client = createActionOpenCodeV2Client({
      baseUrl: 'http://w',
      fetch: async () => {
        throw new Error('connection reset')
      },
    })

    // #when
    const put = await client.putInstructionEntry('s', 'k', 'v')
    const del = await client.deleteInstructionEntry('s', 'k')

    // #then
    expect(put).toEqual({success: false, error: {kind: 'network', message: 'connection reset'}})
    expect(del).toEqual({success: false, error: {kind: 'network', message: 'connection reset'}})
  })

  it('cancels a job by id without `quiet`, so its owner is told', async () => {
    // #given
    const requests: string[] = []
    const client = createActionOpenCodeV2Client({
      baseUrl: 'http://w',
      fetch: async (input, init) => {
        requests.push(`${init?.method} ${String(input)}`)
        return new Response(null, {status: 204})
      },
    })

    // #when
    const result = await client.cancelJob({jobId: 'sh_a/b?c'})

    // #then
    expect(result).toEqual({success: true, data: undefined})
    expect(requests).toEqual(['POST http://w/api/experimental/job/sh_a%2Fb%3Fc/cancel'])
  })

  it('updates the title or archives a session with a PATCH', async () => {
    // #given
    const {fetch, requests} = makeFetch(() => new Response(null, {status: 204}))
    const client = createActionOpenCodeV2Client({baseUrl: 'http://w', fetch})

    // #when
    await client.updateSession({sessionId: 'ses_1', title: 'T'})
    await client.updateSession({sessionId: 'ses_1', archived: true})

    // #then
    expect(requests.map(request => [request.method, request.url, request.body])).toEqual([
      ['PATCH', 'http://w/api/session/ses_1', {title: 'T'}],
      ['PATCH', 'http://w/api/session/ses_1', {archived: true}],
    ])
  })
})

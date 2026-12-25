/** Every request of a run's client, the event stream included, names the run: the proxy routes on it. */

import {afterEach, describe, expect, it, vi} from 'vitest'

import {attachOpencodeV2} from './opencode-attach-v2.js'

const DIRECTORY = '/workspace/repos/acme/widget'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('attachOpencodeV2', () => {
  it('sends the bearer and the run id on the prompt, event stream, approval, question and cancel routes', async () => {
    // #given
    const seen: {url: string; runId: string | null; authorization: string | null}[] = []
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init)
      seen.push({
        url: request.url,
        runId: request.headers.get('x-fro-bot-run-id'),
        authorization: request.headers.get('authorization'),
      })
      return new Response('{}', {status: 500})
    })
    const client = attachOpencodeV2('http://workspace:9200', 'secret', 'run-1')

    // #when
    await client.createSession({directory: DIRECTORY})
    await client.prompt({sessionId: 'ses_1', text: 'hi', directory: DIRECTORY})
    const events = await client.subscribeEvents({directory: DIRECTORY})
    if (events.success)
      await events.data[Symbol.asyncIterator]()
        .next()
        .catch(() => undefined)
    await client.replyPermission({sessionId: 'ses_1', requestId: 'per_1', decision: 'once'})
    await client.replyForm({sessionId: 'ses_1', formId: 'frm_1', answer: {}})
    await client.cancelForm({sessionId: 'ses_1', formId: 'frm_1'})
    await client.interrupt({sessionId: 'ses_1'})

    // #then
    expect(seen.length).toBeGreaterThanOrEqual(7)
    expect(seen.filter(request => request.runId !== 'run-1' || request.authorization !== 'Bearer secret')).toEqual([])
    expect(seen.some(request => request.url.includes('/event'))).toBe(true)
  })
})

/**
 * The V2 run loop over the real remote client: a data frame the transport cannot parse is a lost frame of unknown type
 * (a truncated `permission.asked` is a request nobody can answer), so it ends the stream through the barrier instead of
 * being skipped and found five minutes later by the inactivity watchdog. A frame that grows past the reader's cap without
 * a delimiter ends the run the same way, once, and is never retried.
 */

import {createRemoteOpenCodeV2Client, V2_EVENT_FRAME_MAX_CHARS} from '@fro-bot/runtime'
import {afterEach, describe, expect, it, vi} from 'vitest'

import {DIRECTORY, failure, ROOT, startRun} from './run-core-v2.fixture.js'

const INACTIVITY_MS = 300_000
const ENCODER = new TextEncoder()

/** A live event stream: it delivers `chunks`, then stays open until the caller aborts. */
function liveStreamFetch(chunks: readonly string[]): typeof fetch {
  return vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        for (const chunk of chunks) stream.enqueue(ENCODER.encode(chunk))
        init?.signal?.addEventListener('abort', () => stream.error(new DOMException('aborted', 'AbortError')))
      },
    })
    return new Response(body, {status: 200, headers: {'content-type': 'text/event-stream'}})
  })
}

function startOverTransport(chunks: readonly string[]) {
  const transport = createRemoteOpenCodeV2Client({baseUrl: 'http://workspace', fetch: liveStreamFetch(chunks)})
  return startRun({
    inactivityTimeoutMs: INACTIVITY_MS,
    subscribeResult: async () => transport.subscribeEvents({directory: DIRECTORY}),
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('runOpenCodeCoreV2 over the remote client: an unreadable data frame', () => {
  it('ends a run whose permission.asked frame was truncated as stream-ended', async () => {
    // #given — the stream connects, then delivers a permission ask cut off mid-payload
    const run = startOverTransport([
      'data: {"type":"server.connected","data":{}}\n\n',
      `data: {"type":"permission.asked","data":{"sessionID":"${ROOT}","id":"per_1","action":"ext\n\n`,
    ])

    // #when — far short of the inactivity window
    await vi.advanceTimersByTimeAsync(1_000)

    // #then — the run fails now; the server stop ends the root that may be waiting on the lost ask
    expect(failure(run).kind).toBe('stream-ended')
  })

  it('does not carry any of the unreadable payload into the error', async () => {
    // #given
    const run = startOverTransport([
      'data: {"type":"server.connected","data":{}}\n\n',
      'data: {"type":"permission.asked","data":{"secret":"hunter2\n\n',
    ])

    // #when
    await vi.advanceTimersByTimeAsync(1_000)

    // #then
    expect(failure(run).message).not.toContain('hunter2')
  })
})

describe('runOpenCodeCoreV2 over the remote client: a frame that never ends', () => {
  // A chunk with no frame delimiter that is already past the reader's cap: the same as a server that never sends one.
  const oversizedChunk = `data: oversize-marker-${'x'.repeat(V2_EVENT_FRAME_MAX_CHARS)}`

  it('ends the run as stream-ended, without reconnecting', async () => {
    // #given — the stream connects, then delivers a frame that grows past the cap without a delimiter
    const run = startOverTransport(['data: {"type":"server.connected","data":{}}\n\n', oversizedChunk])

    // #when — far short of the inactivity window
    await vi.advanceTimersByTimeAsync(1_000)

    // #then — the run fails now and for good: the stream is never opened a second time
    expect(failure(run).kind).toBe('stream-ended')
    expect(run.subscribe).toHaveBeenCalledTimes(1)
  })

  it('does not carry any of the oversized payload into the error', async () => {
    // #given
    const run = startOverTransport(['data: {"type":"server.connected","data":{}}\n\n', oversizedChunk])

    // #when
    await vi.advanceTimersByTimeAsync(1_000)

    // #then
    expect(failure(run).message).toContain('larger than the size limit')
    expect(failure(run).message).not.toContain('oversize-marker')
  })
})
